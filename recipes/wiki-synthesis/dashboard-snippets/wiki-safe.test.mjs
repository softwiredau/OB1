import assert from "node:assert/strict";
import test from "node:test";
import { isSafeWikiSlug, wikiArticleHref } from "./wiki-safe.ts";

test("accepts ordinary wiki slugs", () => {
  assert.equal(isSafeWikiSlug("autobiography-2024"), true);
  assert.equal(wikiArticleHref("autobiography-2024"), "/wiki/autobiography-2024");
});

test("rejects stored filenames that could break out of an href or HTML context", () => {
  for (const slug of [
    '"><script>alert(1)</script>',
    "javascript:alert(1)",
    "../etc/passwd",
    "foo/bar",
    "foo bar",
    "",
  ]) {
    assert.equal(isSafeWikiSlug(slug), false, slug);
    assert.equal(wikiArticleHref(slug), null, slug);
  }
});
