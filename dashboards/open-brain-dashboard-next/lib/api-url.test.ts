import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ApiUrlError,
  buildApiUrl,
  encodePositiveIntId,
  getAllowedApiBase,
  parsePositiveIntId,
} from "./api-url.ts";

const BASE = "https://example.supabase.co/functions/v1/open-brain-rest";

describe("parsePositiveIntId", () => {
  it("accepts positive integers and digit strings", () => {
    assert.equal(parsePositiveIntId(42), 42);
    assert.equal(parsePositiveIntId("7"), 7);
  });

  it("rejects values that could alter the request URL", () => {
    for (const value of [
      0,
      -1,
      1.5,
      "01",
      "1/../../",
      "https://evil.example",
      "@evil.example",
      "1?x=1",
      "",
      null,
      undefined,
      { id: 1 },
    ]) {
      assert.throws(() => parsePositiveIntId(value), ApiUrlError);
    }
  });
});

describe("encodePositiveIntId", () => {
  it("returns a URI-encoded decimal ID", () => {
    assert.equal(encodePositiveIntId(42), "42");
    assert.equal(encodePositiveIntId("7"), "7");
  });

  it("rejects values that could alter the request URL", () => {
    assert.throws(() => encodePositiveIntId("1/../../"), ApiUrlError);
    assert.throws(() => encodePositiveIntId("https://evil.example"), ApiUrlError);
  });
});

describe("getAllowedApiBase", () => {
  it("accepts the configured https API URL", () => {
    const base = getAllowedApiBase(BASE);
    assert.equal(base.origin, "https://example.supabase.co");
  });

  it("allows http only for localhost", () => {
    const base = getAllowedApiBase("http://localhost:54321/functions/v1/open-brain-rest");
    assert.equal(base.hostname, "localhost");
    assert.throws(
      () => getAllowedApiBase("http://example.supabase.co/functions/v1/open-brain-rest"),
      ApiUrlError
    );
  });

  it("rejects credentialed or non-http URLs", () => {
    assert.throws(
      () => getAllowedApiBase("https://user:pass@example.supabase.co/api"),
      ApiUrlError
    );
    assert.throws(() => getAllowedApiBase("file:///etc/passwd"), ApiUrlError);
  });
});

describe("buildApiUrl", () => {
  it("keeps requests on the allowlisted origin and base path", () => {
    assert.equal(
      buildApiUrl("/thought/42", BASE),
      "https://example.supabase.co/functions/v1/open-brain-rest/thought/42"
    );
    assert.equal(
      buildApiUrl("/thoughts?page=1", BASE),
      "https://example.supabase.co/functions/v1/open-brain-rest/thoughts?page=1"
    );
  });

  it("rejects SSRF payloads that try to change origin or escape the base path", () => {
    const payloads = [
      "https://evil.example/steal",
      "//evil.example/steal",
      "/\\evil.example",
      "/thought/1/../../../admin",
      "/thought/%2e%2e/secret",
      "/thought/1%2f..%2f",
      "thought/1",
    ];
    for (const payload of payloads) {
      assert.throws(() => buildApiUrl(payload, BASE), ApiUrlError);
    }
  });
});
