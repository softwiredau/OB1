import { NextRequest, NextResponse } from "next/server";
import { deleteThought } from "@/lib/api";
import { requireSession, AuthError } from "@/lib/auth";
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
    const { action, thought_id_a, thought_id_b } = (await request.json()) as {
      action: "keep_a" | "keep_b" | "keep_both";
      thought_id_a: unknown;
      thought_id_b: unknown;
    };

    let thoughtIdA: number;
    let thoughtIdB: number;
    try {
      thoughtIdA = parsePositiveIntId(thought_id_a, "thought_id_a");
      thoughtIdB = parsePositiveIntId(thought_id_b, "thought_id_b");
    } catch (err) {
      if (err instanceof ApiUrlError) {
        return NextResponse.json(
          { error: "Both thought_id_a and thought_id_b are required" },
          { status: 400 }
        );
      }
      throw err;
    }

    if (action === "keep_a") {
      await deleteThought(apiKey, thoughtIdB);
      return NextResponse.json({ deleted: thoughtIdB, kept: thoughtIdA });
    }

    if (action === "keep_b") {
      await deleteThought(apiKey, thoughtIdA);
      return NextResponse.json({ deleted: thoughtIdA, kept: thoughtIdB });
    }

    if (action === "keep_both") {
      return NextResponse.json({ kept: [thoughtIdA, thoughtIdB] });
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Resolve failed" },
      { status: 500 }
    );
  }
}
