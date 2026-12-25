/**
 * Strict outbound URL construction for the Open Brain REST API.
 *
 * Untrusted path segments (route params, JSON ids) must never be concatenated
 * into a fetch URL. Every request is resolved against NEXT_PUBLIC_API_URL and
 * rejected unless the final origin and path stay on that allowlisted base.
 */

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export class ApiUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApiUrlError";
  }
}

function isLocalHostname(hostname: string): boolean {
  return LOCAL_HOSTS.has(hostname.toLowerCase());
}

export function getAllowedApiBase(
  raw: string | undefined = process.env.NEXT_PUBLIC_API_URL
): URL {
  if (!raw || !raw.trim()) {
    throw new ApiUrlError("NEXT_PUBLIC_API_URL is required");
  }

  let base: URL;
  try {
    base = new URL(raw);
  } catch {
    throw new ApiUrlError("NEXT_PUBLIC_API_URL is not a valid URL");
  }

  if (base.protocol !== "https:" && base.protocol !== "http:") {
    throw new ApiUrlError("NEXT_PUBLIC_API_URL must use http or https");
  }
  if (base.username || base.password) {
    throw new ApiUrlError("NEXT_PUBLIC_API_URL must not include credentials");
  }
  if (base.protocol === "http:" && !isLocalHostname(base.hostname)) {
    throw new ApiUrlError(
      "NEXT_PUBLIC_API_URL must use https except for localhost"
    );
  }

  return base;
}

export function parsePositiveIntId(value: unknown, label = "id"): number {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new ApiUrlError(`Invalid ${label}`);
    }
    return value;
  }

  if (typeof value === "string" && /^[1-9]\d*$/.test(value)) {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      throw new ApiUrlError(`Invalid ${label}`);
    }
    return parsed;
  }

  throw new ApiUrlError(`Invalid ${label}`);
}

/** Encode a validated numeric ID for use in an outbound URL path segment. */
export function encodePositiveIntId(value: unknown, label = "id"): string {
  return encodeURIComponent(String(parsePositiveIntId(value, label)));
}

function assertSafeRelativePath(path: string): void {
  if (typeof path !== "string" || path.length === 0) {
    throw new ApiUrlError("Invalid API path");
  }
  if (!path.startsWith("/") || path.startsWith("//")) {
    throw new ApiUrlError("Invalid API path");
  }

  const queryIndex = path.indexOf("?");
  const pathname = queryIndex === -1 ? path : path.slice(0, queryIndex);
  const search = queryIndex === -1 ? "" : path.slice(queryIndex);

  if (
    pathname.includes("\\") ||
    pathname.includes("://") ||
    pathname.includes("..") ||
    /[\u0000-\u001F\u007F]/.test(path) ||
    /%(?:2e|2f|5c)/i.test(pathname)
  ) {
    throw new ApiUrlError("Invalid API path");
  }
  if (search.includes("\\") || search.includes("://") || /[\u0000-\u001F\u007F]/.test(search)) {
    throw new ApiUrlError("Invalid API path");
  }
}

function normalizedBasePath(base: URL): string {
  const trimmed = base.pathname.replace(/\/+$/, "");
  return trimmed === "" ? "" : trimmed;
}

/**
 * Build an allowlisted API URL from a relative path (query string optional).
 * Throws if the result would leave the configured API origin or base path.
 */
export function buildApiUrl(
  path: string,
  rawBase: string | undefined = process.env.NEXT_PUBLIC_API_URL
): string {
  assertSafeRelativePath(path);

  const base = getAllowedApiBase(rawBase);
  const basePath = normalizedBasePath(base);
  const relative = path.slice(1);
  const resolverBase = `${base.origin}${basePath}/`;
  const resolved = new URL(relative, resolverBase);

  if (resolved.origin !== base.origin) {
    throw new ApiUrlError("Refusing request to non-allowlisted origin");
  }
  if (resolved.protocol !== base.protocol || resolved.host !== base.host) {
    throw new ApiUrlError("Refusing request to non-allowlisted origin");
  }
  if (resolved.username || resolved.password) {
    throw new ApiUrlError("Refusing request with URL credentials");
  }

  if (basePath) {
    const allowed =
      resolved.pathname === basePath ||
      resolved.pathname.startsWith(`${basePath}/`);
    if (!allowed) {
      throw new ApiUrlError("Refusing request outside the configured API path");
    }
  }

  return resolved.toString();
}
