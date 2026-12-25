/**
 * Shared sanitizers for wiki dashboard snippets.
 *
 * Wiki article filenames and markdown land on disk from a synthesizer
 * (or any later copy step). Treat those stored values as untrusted:
 * reject slugs that are not URL-safe identifiers, and encode the slug
 * before it is interpolated into an href.
 */

export const WIKI_SLUG_RE = /^[a-zA-Z0-9_-]+$/;

export function isSafeWikiSlug(slug: string): boolean {
  return WIKI_SLUG_RE.test(slug);
}

/** Build a same-origin wiki href, or null when the slug is not safe. */
export function wikiArticleHref(slug: string): string | null {
  if (!isSafeWikiSlug(slug)) return null;
  // encodeURIComponent is a recognized XSS sanitizer for URL contexts.
  return `/wiki/${encodeURIComponent(slug)}`;
}

/** Strip HTML tags from stored titles/excerpts before rendering as text. */
export function plainTextFromStored(value: string): string {
  return value.replace(/<[^>]*>/g, "").replace(/[<>]/g, "");
}
