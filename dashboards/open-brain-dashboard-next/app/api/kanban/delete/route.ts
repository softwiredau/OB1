import { NextRequest, NextResponse } from "next/server";
import { requireSession, AuthError } from "@/lib/auth";
import { deleteThought } from "@/lib/api";
import { ApiUrlError, parsePositiveIntId } from "@/lib/api-url";

export async function POST(request: NextRequest) {
  let apiKey: string;
  try {
    ({ apiKey } = await requireSession());
  } catch (err) {
    if (err instanceof AuthError)
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    throw err;
  }

  try {
    const body = await request.json();
    const { thoughtId } = body;

    let id: number;
    try {
      id = parsePositiveIntId(thoughtId, "thought id");
    } catch (err) {
      if (err instanceof ApiUrlError) {
        return NextResponse.json(
          { error: "thoughtId (number) is required" },
          { status: 400 }
        );
      }
      throw err;
    }

    await deleteThought(apiKey, id);
    return NextResponse.json({ success: true });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Delete failed" },
      { status: 500 }
    );
  }
}
