import { WagError } from "./errors";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Throw unless `url` is usable as an issuer identifier: `https`, with no query, fragment or
 * credentials (RFC 8414 §2).
 *
 * `allowLoopbackHttp` exists for local stacks. It is an explicit option and limited to a loopback
 * host, so a production deployment cannot end up on plain HTTP by omission.
 */
export function assertIssuerUrl(url: string, options: { allowLoopbackHttp?: boolean } = {}): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new WagError("malformed", `Issuer is not a URL: ${url}`);
  }
  if (url.includes("?") || url.includes("#") || parsed.username || parsed.password) {
    throw new WagError("malformed", "Issuer must have no query, fragment or credentials");
  }
  if (parsed.protocol === "https:") return;
  if (parsed.protocol === "http:" && options.allowLoopbackHttp && LOOPBACK.has(parsed.hostname)) return;
  throw new WagError("malformed", "Issuer must use https");
}
