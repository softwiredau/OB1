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
- "type": one of "design principle", "operating principle", "decision", "lesson",
  "pattern", "anti-pattern", "observation", "task", "idea", "reference", "person_note".
  Use "design principle" or "operating principle" ONLY for a standing rule stated as
  always applying — one that should shape later decisions rather than record a single
  one. These two rank above every other type in retrieval, so a one-off decision, a
  lesson from one incident, or an observation must NOT be typed as a principle.
  If the thought says which type it is, use that.
- "domain": "softwired" | "personal" | "both" — which life this belongs to.
- "language": one of the Four Languages, REQUIRED when domain is softwired or both:
    "boardroom" (strategy, ROI, investment), "delivery" (governance, decision rights,
    escalation), "process" (business analysis, operating models, requirements),
    "code" (engineering, platform, execution).
- "line": "above" | "below" | "both" — above or below the line.
- "entities": array of people, projects, clients or systems referenced (empty if none).
- "importance": integer 1-5, how much this should outrank a near-equal semantic match later.
  5 = a hard rule, a decision, or a trap that will bite again (a named failure signature,
      "never do X", a convention someone must follow)
  4 = a durable fact or preference that changes what you do
  3 = ordinary observation worth keeping (DEFAULT — use this when unsure)
  2 = narrow or situational; true but rarely load-bearing
  1 = ephemeral status, routine noise, or a platitude that would be true of anyone on any day
If the thought states any of these fields inline (e.g. a trailing "domain: softwired,
language: code" line), use the stated value over your own inference.
Only extract what's explicitly there. Do not inflate importance: most thoughts are 3.
A statement that would be true of anyone, on any day, is a 1 regardless of how wise it sounds.`;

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
    return { topics: ["uncategorized"], type: "observation", domain: "softwired" };
  }
  const d = await r.json();
  try {
    const raw = d.candidates?.[0]?.content?.parts?.[0]?.text ?? "{}";
    return JSON.parse(raw);
  } catch {
    return { topics: ["uncategorized"], type: "observation", domain: "softwired" };
  }
}

// --- MCP Server ---

// Shape returned by the thought queries. `pg` gives back `any` rows, so this is the
// one place the columns are named — keep it in step with the selects below.
interface ThoughtRow {
  id: string;
  content: string;
  metadata: Record<string, unknown> | null;
  created_at: string | Date;
  similarity?: number;
  importance?: number;
  rank?: number;
  quality_score?: number;
  type?: string | null;
  is_principle?: boolean;
  status?: string | null;
}

// The top retrieval tier. Kept lowercase — the comparison lowercases `type`, so a
// capture that writes "Design Principle" still lands in the tier.
const FOUR_LANGUAGES = ["boardroom", "delivery", "process", "code"];
const DOMAINS = ["softwired", "personal", "both"];
// CAPTURE-CONVENTIONS source vocabulary. "mcp" is the fallback for a client
// that does not say who it is.
const LINES = ["above", "below", "both"];

/**
 * Force a capture into the shape CAPTURE-CONVENTIONS requires, and report what
 * had to be filled. `filled` is the honesty channel: a defaulted field is a
 * guess, and a guess nobody sees is how 272 thoughts ended up untagged.
 */
function normaliseMetadata(
  raw: Record<string, unknown>,
): { metadata: Record<string, unknown>; filled: string[] } {
  const m = { ...raw };
  const filled: string[] = [];

  const pick = (key: string, allowed: string[], fallback: string) => {
    const v = typeof m[key] === "string" ? (m[key] as string).toLowerCase().trim() : "";
    if (allowed.includes(v)) { m[key] = v; return; }
    m[key] = fallback;
    filled.push(`${key}=${fallback}`);
  };

  // Softwired is the working default: this store exists for that work, and a
  // mis-tagged domain is recoverable where a missing one is not filterable.
  pick("domain", DOMAINS, "softwired");

  if (m.domain === "softwired" || m.domain === "both") {
    pick("language", FOUR_LANGUAGES, "code");
    pick("line", LINES, "below");
    if (!Array.isArray(m.entities)) { m.entities = []; filled.push("entities=[]"); }
  }

  // The server owns the clock; a client-supplied timestamp is not worth trusting.
  m.captured_at = new Date().toISOString();

  return { metadata: m, filled };
}

const SOURCES = ["ray", "claude-code", "claude-desktop", "claude-web", "gemini", "copilot", "manual", "mcp"] as const;
const PRINCIPLE_TYPES = ["design principle", "operating principle"];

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
      source: z.enum(SOURCES).optional().describe(
        "Which tool is searching. Recorded against the retrieval so ratings can be attributed per client. Defaults to 'unknown'."
      ),
    },
  },
  async ({ query, limit, threshold, source }) => {
    try {
      const qEmb = await getEmbedding(query);
      // Two-tier sort.
      //
      // Tier 1 — principles first. Design and operating principles are the standing
      // rules that should shape every downstream decision, so they outrank other
      // types outright rather than by a weight (James, 2026-07-29). A ranker leaning
      // on similarity and recency systematically under-surfaces exactly the memories
      // that should surface first. The threshold still applies, so only principles
      // relevant to the query jump the queue.
      //
      // Tier 2 — similarity, nudged by importance. The nudge is deliberately small
      // (importance 1..5 maps to -0.02..+0.04) so a genuinely better semantic match
      // always beats a merely important one — importance only breaks near-ties.
      //
      // Superseded thoughts drop out entirely; that is what makes supersede_thought
      // worth using instead of delete.
      const sql = `
        select id, content, metadata, created_at,
               1 - (embedding <=> $1::vector) as similarity,
               importance,
               type,
               -- coalesce is load-bearing: 107 of 271 rows have a null type, and
               -- lower(null) = any(...) is NULL rather than false. Postgres sorts NULLs
               -- FIRST on DESC, so without this every untyped thought leapfrogs
               -- the whole corpus. Shipped without it once; it made retrieval worse.
               coalesce(lower(type) = any($4::text[]), false) as is_principle,
               quality_score,
               -- rank = similarity, nudged by importance, then by earned evidence.
               -- quality_score moves +1 per Applied and -2 per Wrong rating, so
               -- (score-50)*0.002 is at most +-0.1 after many ratings: a thought
               -- has to be repeatedly useful to win a tie, and can never beat a
               -- genuinely better semantic match. Before this, the column was
               -- written by nobody and read by nobody.
               (1 - (embedding <=> $1::vector))
                 + ((coalesce(importance, 3) - 3) * 0.02)
                 + ((coalesce(quality_score, 50) - 50) * 0.002) as rank
        from thoughts
        where embedding is not null
          and status is distinct from 'superseded'
          and 1 - (embedding <=> $1::vector) > $2
        order by is_principle desc, rank desc
        limit $3
      `;
      const { rows } = await pool.query(sql, [
        `[${qEmb.join(",")}]`,
        threshold,
        limit,
        PRINCIPLE_TYPES,
      ]);

      // Record what SURFACED, for the rating queue. Server-side because the
      // client-side capture hook only exists in Claude Code on one machine —
      // Desktop, Ray, Gemini and the web client have no hook and no transcript,
      // and they all come through here. Fire-and-forget: a logging failure must
      // never fail a search.
      pool.query(
        `insert into retrievals (source, query, returned_ids, returned_n)
         values ($1, $2, $3::uuid[], $4)`,
        [source ?? "unknown", query.slice(0, 2000),
         rows.map((r: ThoughtRow) => r.id), rows.length],
      ).catch(() => {});

      if (!rows.length) {
        return {
          content: [{ type: "text" as const, text: `No thoughts found matching "${query}".` }],
        };
      }

      const results = rows.map((t: ThoughtRow, i: number) => {
        const m = (t.metadata || {}) as Record<string, unknown>;
        const parts = [
          `--- Result ${i + 1} (${((t.similarity ?? 0) * 100).toFixed(1)}% match) ---`,
          // id is required by delete_thought / supersede_thought. Without it here
          // those tools are unusable: nothing else hands an agent a UUID.
          `id: ${t.id}`,
          `Captured: ${new Date(t.created_at).toLocaleDateString()}`,
          // The PRINCIPLE marker makes the tier visible. Without it a reader can't
          // tell whether a top hit won on merit or on precedence.
          // The column is what the tier sorts on; the blob is what the extractor
          // wrote. Showing the blob made a promoted thought print its old type
          // beside the PRINCIPLE marker. Column wins, blob is the fallback for
          // rows predating the column.
          `Type: ${t.type || m.type || "unknown"}${t.is_principle ? " | PRINCIPLE (ranked first)" : ""}${t.importance != null ? ` | importance: ${t.importance}` : ""}`,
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
        select id, content, metadata, created_at, importance, status
        from thoughts
        ${wheres.length ? `where ${wheres.join(" and ")}` : ""}
        order by created_at desc
        limit $${params.length}
      `;
      const { rows } = await pool.query(sql, params);

      if (!rows.length) {
        return { content: [{ type: "text" as const, text: "No thoughts found." }] };
      }

      const results = rows.map((t: ThoughtRow, i: number) => {
        const m = (t.metadata || {}) as Record<string, unknown>;
        const tags = Array.isArray(m.topics) ? (m.topics as string[]).join(", ") : "";
        // id first: delete_thought / supersede_thought take a UUID and this is
        // one of only two places an agent can get one.
        const flags = [t.importance != null ? `imp ${t.importance}` : "", t.status ?? ""].filter(Boolean).join(" ");
        return `${i + 1}. [${new Date(t.created_at).toLocaleDateString()}] (${m.type || "??"}${tags ? " - " + tags : ""}${flags ? " | " + flags : ""})\n   id: ${t.id}\n   ${t.content}`;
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
      source: z.enum(SOURCES).optional().describe(
        "Which tool is capturing this. The server cannot infer it — pass it so retrieval can filter by origin. Defaults to 'mcp'."
      ),
    },
  },
  async ({ content, source }) => {
    try {
      const [embedding, metadata] = await Promise.all([
        getEmbedding(content),
        extractMetadata(content),
      ]);

      // CAPTURE-CONVENTIONS v2. Every thought must carry domain, source and
      // captured_at, and softwired thoughts must also carry language, line and
      // entities. v1 left this to the client and 0 of 272 thoughts ended up with
      // a domain or a language, so the Four Languages taxonomy was never
      // populated at all.
      //
      // The conventions doc says v2 would REJECT captures missing required
      // fields. Rejecting is wrong here: extraction happens server-side, so a
      // rejection would be the server refusing its own miss, and the thought
      // would be lost. Instead the server guarantees the shape — derive what it
      // knows, default the rest, and name every field it had to fill in the
      // response so a bad default is visible rather than silent.
      const { metadata: normalised, filled } = normaliseMetadata(metadata);
      const enriched = { ...normalised, source: (source ?? "mcp") };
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

      // upsert_thought only writes content + the metadata jsonb, so type/importance
      // would stay buried in the blob where the ranking can't see them. Promote them
      // to real columns here. Clamp importance: the model is asked for 1-5 and a bad
      // parse must not silently skew ranking.
      const rawImp = Number((metadata as Record<string, unknown>).importance);
      const importance = Number.isFinite(rawImp) ? Math.min(5, Math.max(1, Math.round(rawImp))) : 3;
      const thoughtType = typeof (metadata as Record<string, unknown>).type === "string"
        ? (metadata as Record<string, unknown>).type
        : null;

      await pool.query(
        `update thoughts
            set embedding = $1::vector,
                importance = $2,
                type = coalesce($3, type),
                source_type = coalesce(source_type, 'mcp')
          where id = $4`,
        [`[${embedding.join(",")}]`, importance, thoughtType, thoughtId]
      );

      // Report the normalised metadata, not the raw extraction — otherwise the
      // confirmation describes a thought that was never stored.
      const meta = normalised as Record<string, unknown>;
      let confirmation = `Captured as ${meta.type || "thought"}`;
      confirmation += ` [${meta.domain}/${meta.language ?? "n-a"}]`;
      if (Array.isArray(meta.topics) && meta.topics.length)
        confirmation += ` — ${(meta.topics as string[]).join(", ")}`;
      if (Array.isArray(meta.people) && meta.people.length)
        confirmation += ` | People: ${(meta.people as string[]).join(", ")}`;
      if (Array.isArray(meta.action_items) && meta.action_items.length)
        confirmation += ` | Actions: ${(meta.action_items as string[]).join("; ")}`;
      // A defaulted field is a guess. Say so, or the guess becomes the record.
      if (filled.length)
        confirmation += `\n⚠ defaulted (extraction did not supply): ${filled.join(", ")}`;

      return { content: [{ type: "text" as const, text: confirmation }] };
    } catch (err: unknown) {
      return {
        content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }
);

server.registerTool(
  "delete_thought",
  {
    title: "Delete Thought",
    description:
      "Permanently delete a thought by its UUID. Use when a thought is a duplicate, a test entry, factually wrong, or was captured in error. Get the id from search_thoughts or list_thoughts first. This cannot be undone — prefer supersede_thought when the thought is merely out of date, because that keeps the history.",
    inputSchema: {
      id: z.string().describe("The thought's UUID, as returned by search_thoughts or list_thoughts"),
      reason: z.string().optional().describe("Why it is being deleted — logged, not stored"),
    },
  },
  async ({ id, reason }) => {
    try {
      // Pre-flight fetch so the confirmation says what was actually removed. A bare
      // "deleted" on a wrong id is indistinguishable from a no-op.
      const { rows: found } = await pool.query(
        `select content, created_at from thoughts where id = $1`,
        [id]
      );
      if (!found.length) {
        return {
          content: [{ type: "text" as const, text: `No thought with id ${id} — nothing deleted.` }],
          isError: true,
        };
      }
      const preview = String(found[0].content).slice(0, 120);

      const { rowCount } = await pool.query(`delete from thoughts where id = $1`, [id]);
      if (!rowCount) {
        return {
          content: [{ type: "text" as const, text: `Delete affected 0 rows for ${id}.` }],
          isError: true,
        };
      }
      console.error(`[delete_thought] ${id} — ${reason ?? "no reason given"}`);
      return {
        content: [{
          type: "text" as const,
          text: `Deleted ${id} (captured ${new Date(found[0].created_at).toISOString().slice(0, 10)}): "${preview}${preview.length === 120 ? "…" : ""}"`,
        }],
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
  "supersede_thought",
  {
    title: "Supersede Thought",
    description:
      "Mark a thought as superseded by a newer one, without deleting it. Use when a fact changed rather than was wrong — the old thought stops appearing in search but the history survives. Superseded thoughts are excluded from search_thoughts by default.",
    inputSchema: {
      id: z.string().describe("UUID of the thought that is now out of date"),
      superseded_by: z.string().optional().describe("UUID of the thought that replaces it, if there is one"),
      reason: z.string().optional().describe("What changed"),
    },
  },
  async ({ id, superseded_by, reason }) => {
    try {
      const { rows } = await pool.query(
        `update thoughts
            set status = 'superseded',
                status_updated_at = now(),
                metadata = metadata || $2::jsonb
          where id = $1
          returning content`,
        [id, JSON.stringify({ superseded_by: superseded_by ?? null, superseded_reason: reason ?? null })]
      );
      if (!rows.length) {
        return {
          content: [{ type: "text" as const, text: `No thought with id ${id}.` }],
          isError: true,
        };
      }
      return {
        content: [{
          type: "text" as const,
          text: `Superseded ${id}: "${String(rows[0].content).slice(0, 100)}…"${superseded_by ? ` → ${superseded_by}` : ""}. It stays in the store but drops out of search.`,
        }],
      };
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
