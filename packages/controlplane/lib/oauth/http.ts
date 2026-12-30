/** What the route handlers under `app/oauth` and `app/.well-known` share. */
import { toOAuthError, OAuthError } from "./errors";
import { logger } from "./refusals";

/** Room for a hybrid post-quantum exchange, whose keys and signatures take several kilobytes each. */
const MAX_BODY_BYTES = 128 * 1024;

/** Answers with a token or about one are never cached (RFC 6749 §5.1). */
const NO_STORE = { "cache-control": "no-store", pragma: "no-cache" };

export async function answer(run: () => Promise<unknown>): Promise<Response> {
  try {
    return Response.json(await run(), { headers: NO_STORE });
  } catch (err) {
    const error = toOAuthError(err);
    if (error.code === "server_error")
      logger.error({ err }, "OAuth request failed");
    return Response.json(
      { error: error.code, error_description: error.message },
      {
        status: error.status,
        headers: {
          ...NO_STORE,
          ...(error.status === 401 ? { "www-authenticate": "Basic" } : {}),
        },
      }
    );
  }
}

/** A public document, readable from a browser too. */
export async function publicDocument(
  maxAgeSeconds: number,
  build: () => unknown
): Promise<Response> {
  try {
    return Response.json(await build(), {
      headers: {
        "cache-control": `public, max-age=${maxAgeSeconds}`,
        "access-control-allow-origin": "*",
      },
    });
  } catch (err) {
    logger.warn(
      { reason: toOAuthError(err).reason },
      "Issuer document unavailable"
    );
    // As if it did not exist: a server without an issuer URL is not an issuer.
    return Response.json(
      { error: "not_found" },
      { status: 404, headers: NO_STORE }
    );
  }
}

async function readBody(req: Request, contentType: string): Promise<string> {
  const actual = (req.headers.get("content-type") ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (actual !== contentType)
    throw new OAuthError("invalid_request", `The body must be ${contentType}`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Counted while reading: a declared length is only a claim.
  for await (const chunk of (req.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES)
      throw new OAuthError("invalid_request", "The request is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Form parameters. One sent twice is an error (RFC 6749 §3.2), one sent empty counts as absent. */
export async function readForm(req: Request): Promise<Map<string, string>> {
  const form = new Map<string, string>();
  for (const [name, value] of new URLSearchParams(
    await readBody(req, "application/x-www-form-urlencoded")
  )) {
    if (form.has(name))
      throw new OAuthError("invalid_request", `Repeated parameter: ${name}`);
    form.set(name, value);
  }
  for (const [name, value] of form) if (value === "") form.delete(name);
  return form;
}

/**
 * A JSON object. Requiring the JSON content type also means a page of another site cannot send one with the
 * visitor's cookies: the browser would ask us first, and we would not agree.
 */
export async function readJsonObject(
  req: Request
): Promise<Record<string, unknown>> {
  const text = await readBody(req, "application/json");
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === "object" && value !== null && !Array.isArray(value))
      return value as Record<string, unknown>;
  } catch {
    // Falls through.
  }
  throw new OAuthError("invalid_request", "The body must be a JSON object");
}

export function optionalText(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string")
    throw new OAuthError("invalid_request", `${name} must be a string`);
  return value;
}

/** base64url, or plain base64: both are decoded alike. */
export function readBytes(value: string | undefined, name: string): Uint8Array {
  const bytes = Buffer.from(value ?? "", "base64url");
  if (bytes.length === 0)
    throw new OAuthError("invalid_request", `${name} is missing or unreadable`);
  return new Uint8Array(bytes);
}
