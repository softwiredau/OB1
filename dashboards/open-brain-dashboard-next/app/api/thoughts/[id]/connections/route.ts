import { NextRequest, NextResponse } from "next/server";
import { requireSession, AuthError } from "@/lib/auth";
import { ApiUrlError, buildApiUrl, encodePositiveIntId } from "@/lib/api-url";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  let apiKey: string;
  try {
    ({ apiKey } = await requireSession());
  } catch (err) {
    if (err instanceof AuthError)
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    throw err;
  }

  const { id } = await params;
  const excludeRestricted =
    request.nextUrl.searchParams.get("exclude_restricted") !== "false";

  try {
    const thoughtId = encodePositiveIntId(id, "thought id");
    const url = buildApiUrl(
      `/thought/${thoughtId}/connections?exclude_restricted=${excludeRestricted}&limit=20`
    );
    const res = await fetch(url, {
      headers: {
        "x-brain-key": apiKey,
        "Content-Type": "application/json",
      },
    });
    const data = await res.json();
    if (!res.ok) return NextResponse.json(data, { status: res.status });
    return NextResponse.json(data);
  } catch (err) {
    if (err instanceof ApiUrlError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to fetch connections" },
      { status: 500 }
    );
  }
}
