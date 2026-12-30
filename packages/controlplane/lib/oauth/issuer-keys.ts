/** The key set of a trusted issuer: entered by an admin, or fetched from the issuer and cached. */
import type { TrustedIssuer } from "@prisma/client";
import type { KeySet } from "@vaultysclaw/wag";
import { fetchPublicJson, type JsonFetcher } from "./safe-fetch";

const FRESH_MS = 10 * 60_000;
/** An issuer that is down keeps working this long; a key it withdrew is trusted no longer than that. */
const STALE_MS = 60 * 60_000;
/** Between two fetches for one issuer, whatever is asked: its traffic must not be ours to multiply. */
const RETRY_MS = 30_000;

const KEY_TYPES = new Set(["EC", "OKP", "RSA"]);

/** Check a JWK Set and keep its usable public keys. */
export function parseKeySet(value: unknown): KeySet {
  const keys = (value as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(keys)) throw new Error("Not a JWK Set: no `keys` list");
  const usable = keys.filter(
    (k) =>
      typeof k === "object" &&
      k !== null &&
      KEY_TYPES.has(k.kty) &&
      (k.use === undefined || k.use === "sig")
  );
  if (usable.length === 0)
    throw new Error("The JWK Set holds no public signing key");
  if (usable.some((k) => "d" in k))
    throw new Error(
      "The JWK Set holds a private key: remove it, and replace that key"
    );
  const kids = usable.map((k) => k.kid);
  if (new Set(kids).size !== kids.length)
    throw new Error("Two keys of the JWK Set share a kid");
  return { keys: usable };
}

/** The issuer's published keys. Metadata counts only if it names the very issuer we registered. */
export async function discoverKeys(
  issuer: string,
  fetchJson: JsonFetcher = fetchPublicJson
): Promise<KeySet> {
  const { origin, pathname } = new URL(issuer);
  const path = pathname.replace(/\/$/, "");
  const locations = [
    // The form Anthropic publishes, then RFC 8414's, which puts the path last.
    `${origin}${path}/.well-known/openid-configuration`,
    `${origin}/.well-known/oauth-authorization-server${path}`,
  ];
  let failure: unknown;
  for (const location of locations) {
    let metadata: { issuer?: unknown; jwks_uri?: unknown };
    try {
      metadata = (await fetchJson(location)) as typeof metadata;
    } catch (err) {
      failure ??= err;
      continue;
    }
    if (metadata?.issuer !== issuer)
      throw new Error(`${location} describes another issuer`);
    if (typeof metadata.jwks_uri !== "string")
      throw new Error(`${location} has no jwks_uri`);
    return parseKeySet(await fetchJson(metadata.jwks_uri));
  }
  throw failure;
}

interface Entry {
  keys: KeySet | null;
  fetchedAt: number;
  triedAt: number;
  inFlight: Promise<void> | null;
}
/** On `globalThis` for the reason given in `lib/shared-cache.ts`. */
const store = globalThis as unknown as { __issuerKeys?: Map<string, Entry> };
const cache = (store.__issuerKeys ??= new Map<string, Entry>());

/**
 * @param unknownKey the cached set lacks the key a token names, so look again early
 */
export async function getIssuerKeys(
  row: Pick<TrustedIssuer, "issuer" | "staticJwks">,
  options: { unknownKey?: boolean; fetchJson?: JsonFetcher; now?: number } = {}
): Promise<KeySet> {
  if (row.staticJwks) return parseKeySet(row.staticJwks);

  const now = options.now ?? Date.now();
  let entry = cache.get(row.issuer);
  if (!entry)
    cache.set(
      row.issuer,
      (entry = { keys: null, fetchedAt: 0, triedAt: 0, inFlight: null })
    );
  const e = entry;

  const wanted = !e.keys || options.unknownKey || now - e.fetchedAt >= FRESH_MS;
  if (wanted && !e.inFlight && now - e.triedAt >= RETRY_MS) {
    e.triedAt = now;
    e.inFlight = discoverKeys(row.issuer, options.fetchJson)
      .then((keys) => {
        e.keys = keys;
        e.fetchedAt = now;
      })
      .finally(() => {
        e.inFlight = null;
      });
  }
  let failure: unknown;
  if (wanted && e.inFlight) await e.inFlight.catch((err) => (failure = err));
  if (e.keys && now - e.fetchedAt < STALE_MS) return e.keys;
  throw new Error(
    `Keys of ${row.issuer} are unavailable: ${failure instanceof Error ? failure.message : "retry later"}`
  );
}

/** Called when an admin changes or removes an issuer. */
export function forgetIssuerKeys(issuer: string): void {
  cache.delete(issuer);
}
