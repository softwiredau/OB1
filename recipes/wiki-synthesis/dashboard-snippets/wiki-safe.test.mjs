import assert from "node:assert/strict";
import test from "node:test";
import {
  isSafeWikiSlug,
  plainTextFromStored,
  wikiArticleHref,
} from "./wiki-safe.ts";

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

test("strips raw HTML from stored titles and excerpts", () => {
  assert.equal(
    plainTextFromStored('Hello <img src=x onerror=alert(1)> world'),
    "Hello  world",
  );
  assert.equal(plainTextFromStored("plain title"), "plain title");
});
