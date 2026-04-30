// Open Brain — Cloud Run / Cloud SQL fork
//
// Adapted from upstream OB1 Supabase Edge Function (server/index.ts).
// Changes:
//   - Supabase client + RLS replaced with direct Cloud SQL Postgres via `pg`
//   - OpenRouter embeddings + metadata replaced with Gemini API
//   - x-brain-key auth retained verbatim (MCP_ACCESS_KEY env var)
//   - Cloud Run health endpoint added (/healthz)
//
// Environment variables (provided by Cloud Run via Secret Manager + plain env):
//   DB_HOST            — Cloud SQL Auth Proxy unix socket dir, e.g. /cloudsql/<conn>
//                          OR a TCP host for local Docker testing
//   DB_NAME            — database name (e.g. "openbrain")
//   DB_USER            — db user (e.g. "openbrain_app")
//   DB_PASSWORD        — secret-mounted from Secret Manager
//   DB_PORT            — optional, default 5432 (only for TCP host; ignored for socket)
//   GEMINI_API_KEY     — Google AI Studio API key (secret)
//   MCP_ACCESS_KEY     — shared secret for x-brain-key header (secret)
//
// Optional:
//   GEMINI_EMBED_MODEL    — default "text-embedding-004"
//   GEMINI_METADATA_MODEL — default "gemini-2.5-flash"
//   EMBED_DIMENSIONS      — default 1536 (matches thoughts.embedding column)
//   PORT                  — default 8080 (Cloud Run convention)

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPTransport } from "@hono/mcp";
import { Hono } from "hono";
import { z } from "zod";
import pg from "pg";

const DB_HOST = Deno.env.get("DB_HOST")!;
const DB_NAME = Deno.env.get("DB_NAME")!;
const DB_USER = Deno.env.get("DB_USER")!;
const DB_PASSWORD = Deno.env.get("DB_PASSWORD")!;
const DB_PORT = Number(Deno.env.get("DB_PORT") || "5432");
const GEMINI_API_KEY = Deno.env.get("GEMINI_API_KEY")!;
const MCP_ACCESS_KEY = Deno.env.get("MCP_ACCESS_KEY")!;

const GEMINI_EMBED_MODEL = Deno.env.get("GEMINI_EMBED_MODEL") || "gemini-embedding-001";
const GEMINI_METADATA_MODEL = Deno.env.get("GEMINI_METADATA_MODEL") || "gemini-2.5-flash";
const EMBED_DIMENSIONS = Number(Deno.env.get("EMBED_DIMENSIONS") || "1536");

const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";

// pg accepts a unix socket dir via the `host` field — Cloud Run mounts the
// Cloud SQL Auth Proxy at /cloudsql/<connection-name>/.
const pool = new pg.Pool({
  host: DB_HOST,
  port: DB_HOST.startsWith("/") ? undefined : DB_PORT,
  database: DB_NAME,
  user: DB_USER,
  password: DB_PASSWORD,
  max: 5,
  idleTimeoutMillis: 30_000,
});

async function getEmbedding(text: string): Promise<number[]> {
  const url = `${GEMINI_BASE}/models/${GEMINI_EMBED_MODEL}:embedContent?key=${GEMINI_API_KEY}`;
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      content: { parts: [{ text }] },
      outputDimensionality: EMBED_DIMENSIONS,
    }),
  });
  if (!r.ok) {
    const msg = await r.text().catch(() => "");
    throw new Error(`Gemini embeddings failed: ${r.status} ${msg}`);
  }
  const d = await r.json();
  return d.embedding.values;
}

async function extractMetadata(text: string): Promise<Record<string, unknown>> {
  const url = `${GEMINI_BASE}/models/${GEMINI_METADATA_MODEL}:generateContent?key=${GEMINI_API_KEY}`;
  const systemInstruction = `Extract metadata from the user's captured thought. Return JSON with:
- "people": array of people mentioned (empty if none)
- "action_items": array of implied to-dos (empty if none)
- "dates_mentioned": array of dates YYYY-MM-DD (empty if none)
- "topics": array of 1-3 short topic tags (always at least one)
- "type": one of "observation", "task", "idea", "reference", "person_note"
Only extract what's explicitly there.`;

  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemInstruction }] },
      contents: [{ role: "user", parts: [{ text }] }],
      generationConfig: { responseMimeType: "application/json" },
    }),
  });
  if (!r.ok) {
    return { topics: ["uncategorized"], type: "observation" };
  }
  const d = await r.json();
  try {
    const raw = d.candidates?.[0]?.content?.parts?.[0]?.text ?? "{}";
    return JSON.parse(raw);
  } catch {
    return { topics: ["uncategorized"], type: "observation" };
  }
}

// --- MCP Server ---

const server = new McpServer({ name: "open-brain", version: "1.0.0" });

server.registerTool(
  "search_thoughts",
  {
    title: "Search Thoughts",
    description:
      "Search captured thoughts by meaning. Use this when the user asks about a topic, person, or idea they've previously captured.",
    inputSchema: {
      query: z.string().describe("What to search for"),
      limit: z.number().optional().default(10),
      threshold: z.number().optional().default(0.5),
    },
  },
  async ({ query, limit, threshold }) => {
    try {
      const qEmb = await getEmbedding(query);
      const sql = `
        select id, content, metadata, created_at,
               1 - (embedding <=> $1::vector) as similarity
        from thoughts
        where embedding is not null
          and 1 - (embedding <=> $1::vector) > $2
        order by embedding <=> $1::vector
        limit $3
      `;
      const { rows } = await pool.query(sql, [
        `[${qEmb.join(",")}]`,
        threshold,
        limit,
      ]);

      if (!rows.length) {
        return {
          content: [{ type: "text" as const, text: `No thoughts found matching "${query}".` }],
        };
      }

      const results = rows.map((t, i: number) => {
        const m = (t.metadata || {}) as Record<string, unknown>;
        const parts = [
          `--- Result ${i + 1} (${(t.similarity * 100).toFixed(1)}% match) ---`,
          `Captured: ${new Date(t.created_at).toLocaleDateString()}`,
          `Type: ${m.type || "unknown"}`,
        ];
        if (Array.isArray(m.topics) && m.topics.length)
          parts.push(`Topics: ${(m.topics as string[]).join(", ")}`);
        if (Array.isArray(m.people) && m.people.length)
          parts.push(`People: ${(m.people as string[]).join(", ")}`);
        if (Array.isArray(m.action_items) && m.action_items.length)
          parts.push(`Actions: ${(m.action_items as string[]).join("; ")}`);
        parts.push(`\n${t.content}`);
        return parts.join("\n");
      });

      return {
        content: [
          {
            type: "text" as const,
            text: `Found ${rows.length} thought(s):\n\n${results.join("\n\n")}`,
          },
        ],
      };
    } catch (err: unknown) {
      return {
        content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }
);

server.registerTool(
  "list_thoughts",
  {
    title: "List Recent Thoughts",
    description:
      "List recently captured thoughts with optional filters by type, topic, person, or time range.",
    inputSchema: {
      limit: z.number().optional().default(10),
      type: z.string().optional().describe("Filter by type: observation, task, idea, reference, person_note"),
      topic: z.string().optional().describe("Filter by topic tag"),
      person: z.string().optional().describe("Filter by person mentioned"),
      days: z.number().optional().describe("Only thoughts from the last N days"),
    },
  },
  async ({ limit, type, topic, person, days }) => {
    try {
      const wheres: string[] = [];
      const params: unknown[] = [];
      if (type) {
        params.push(JSON.stringify({ type }));
        wheres.push(`metadata @> $${params.length}::jsonb`);
      }
      if (topic) {
        params.push(JSON.stringify({ topics: [topic] }));
        wheres.push(`metadata @> $${params.length}::jsonb`);
      }
      if (person) {
        params.push(JSON.stringify({ people: [person] }));
        wheres.push(`metadata @> $${params.length}::jsonb`);
      }
      if (days) {
        const since = new Date();
        since.setDate(since.getDate() - days);
        params.push(since.toISOString());
        wheres.push(`created_at >= $${params.length}`);
      }
      params.push(limit);
      const sql = `
        select content, metadata, created_at
        from thoughts
        ${wheres.length ? `where ${wheres.join(" and ")}` : ""}
        order by created_at desc
        limit $${params.length}
      `;
      const { rows } = await pool.query(sql, params);

      if (!rows.length) {
        return { content: [{ type: "text" as const, text: "No thoughts found." }] };
      }

      const results = rows.map((t, i: number) => {
        const m = (t.metadata || {}) as Record<string, unknown>;
        const tags = Array.isArray(m.topics) ? (m.topics as string[]).join(", ") : "";
        return `${i + 1}. [${new Date(t.created_at).toLocaleDateString()}] (${m.type || "??"}${tags ? " - " + tags : ""})\n   ${t.content}`;
      });

      return {
        content: [
          {
            type: "text" as const,
            text: `${rows.length} recent thought(s):\n\n${results.join("\n\n")}`,
          },
        ],
      };
    } catch (err: unknown) {
      return {
        content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }
);

server.registerTool(
  "thought_stats",
  {
    title: "Thought Statistics",
    description: "Get a summary of all captured thoughts: totals, types, top topics, and people.",
    inputSchema: {},
  },
  async () => {
    try {
      const { rows: countRows } = await pool.query(
        `select count(*)::int as count from thoughts`
      );
      const total = countRows[0]?.count ?? 0;

      const { rows } = await pool.query(
        `select metadata, created_at from thoughts order by created_at desc`
      );

      const types: Record<string, number> = {};
      const topics: Record<string, number> = {};
      const people: Record<string, number> = {};

      for (const r of rows) {
        const m = (r.metadata || {}) as Record<string, unknown>;
        if (m.type) types[m.type as string] = (types[m.type as string] || 0) + 1;
        if (Array.isArray(m.topics))
          for (const t of m.topics) topics[t as string] = (topics[t as string] || 0) + 1;
        if (Array.isArray(m.people))
          for (const p of m.people) people[p as string] = (people[p as string] || 0) + 1;
      }

      const sort = (o: Record<string, number>): [string, number][] =>
        Object.entries(o)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 10);

      const lines: string[] = [
        `Total thoughts: ${total}`,
        `Date range: ${
          rows.length
            ? new Date(rows[rows.length - 1].created_at).toLocaleDateString() +
              " → " +
              new Date(rows[0].created_at).toLocaleDateString()
            : "N/A"
        }`,
        "",
        "Types:",
        ...sort(types).map(([k, v]) => `  ${k}: ${v}`),
      ];

      if (Object.keys(topics).length) {
        lines.push("", "Top topics:");
        for (const [k, v] of sort(topics)) lines.push(`  ${k}: ${v}`);
      }

      if (Object.keys(people).length) {
        lines.push("", "People mentioned:");
        for (const [k, v] of sort(people)) lines.push(`  ${k}: ${v}`);
      }

      return { content: [{ type: "text" as const, text: lines.join("\n") }] };
    } catch (err: unknown) {
      return {
        content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }
);

server.registerTool(
  "capture_thought",
  {
    title: "Capture Thought",
    description:
      "Save a new thought to the Open Brain. Generates an embedding and extracts metadata automatically. Use this when the user wants to save something to their brain directly from any AI client — notes, insights, decisions, or migrated content from other systems.",
    inputSchema: {
      content: z.string().describe(
        "The thought to capture — a clear, standalone statement that will make sense when retrieved later by any AI"
      ),
    },
  },
  async ({ content }) => {
    try {
      const [embedding, metadata] = await Promise.all([
        getEmbedding(content),
        extractMetadata(content),
      ]);

      const enriched = { ...metadata, source: "mcp" };
      const upsertSql = `select * from upsert_thought($1, $2)`;
      const { rows } = await pool.query(upsertSql, [
        content,
        JSON.stringify({ metadata: enriched }),
      ]);
      const thoughtId = rows[0]?.upsert_thought?.id || rows[0]?.id;

      if (!thoughtId) {
        return {
          content: [{ type: "text" as const, text: `Failed to capture: no id returned` }],
          isError: true,
        };
      }

      await pool.query(
        `update thoughts set embedding = $1::vector where id = $2`,
        [`[${embedding.join(",")}]`, thoughtId]
      );

      const meta = metadata as Record<string, unknown>;
      let confirmation = `Captured as ${meta.type || "thought"}`;
      if (Array.isArray(meta.topics) && meta.topics.length)
        confirmation += ` — ${(meta.topics as string[]).join(", ")}`;
      if (Array.isArray(meta.people) && meta.people.length)
        confirmation += ` | People: ${(meta.people as string[]).join(", ")}`;
      if (Array.isArray(meta.action_items) && meta.action_items.length)
        confirmation += ` | Actions: ${(meta.action_items as string[]).join("; ")}`;

      return { content: [{ type: "text" as const, text: confirmation }] };
    } catch (err: unknown) {
      return {
        content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }
);

// --- Hono App with Auth + CORS ---

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-brain-key, accept, mcp-session-id",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS, DELETE",
};

const app = new Hono();

// Note: /healthz is intercepted by Cloud Run's frontend before reaching the
// container. Use /health instead.
app.get("/health", async (c) => {
  try {
    await pool.query("select 1");
    return c.json({ ok: true }, 200);
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message }, 503);
  }
});

app.options("*", (c) => c.text("ok", 200, corsHeaders));

app.all("*", async (c) => {
  const provided =
    c.req.header("x-brain-key") || new URL(c.req.url).searchParams.get("key");
  if (!provided || provided !== MCP_ACCESS_KEY) {
    return c.json({ error: "Invalid or missing access key" }, 401, corsHeaders);
  }

  // Claude Desktop connectors omit the SSE Accept header that StreamableHTTPTransport requires.
  if (!c.req.header("accept")?.includes("text/event-stream")) {
    const headers = new Headers(c.req.raw.headers);
    headers.set("Accept", "application/json, text/event-stream");
    const patched = new Request(c.req.raw.url, {
      method: c.req.raw.method,
      headers,
      body: c.req.raw.body,
      // @ts-ignore — duplex required for streaming body in Deno
      duplex: "half",
    });
    Object.defineProperty(c.req, "raw", { value: patched, writable: true });
  }

  const transport = new StreamableHTTPTransport();
  await server.connect(transport);
  return transport.handleRequest(c);
});

const port = Number(Deno.env.get("PORT") || "8080");
Deno.serve({ port }, app.fetch);
