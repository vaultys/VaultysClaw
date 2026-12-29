/**
 * Keys and the one place a JWS is verified.
 *
 * The key always comes from the caller's key set, chosen by `kid`. Nothing in the token's header can
 * supply or locate a key (RFC 8725 §3.8, §3.10), and the algorithm is the key's, not the token's.
 */
import { compactVerify, decodeProtectedHeader, exportJWK, generateKeyPair, importJWK, SignJWT } from "jose";
import type { CryptoKey, JWK, JWTPayload } from "jose";
import { TOKEN_ALG } from "./constants";
import { WagError } from "./errors";

/** A JWK Set, public keys only. */
export interface KeySet {
  keys: JWK[];
}

export interface SigningKey {
  kid: string;
  privateKey: CryptoKey | Uint8Array;
}

/** Asymmetric only. `none` and every HMAC are absent, which is what refuses them. */
const ALGORITHMS = new Set(["ES256", "ES384", "ES512", "EdDSA", "Ed25519", "PS256", "PS384", "PS512", "RS256", "RS384", "RS512"]);

export async function generateSigningKey(
  kid: string
): Promise<{ signing: SigningKey; privateJwk: JWK; publicJwk: JWK }> {
  const { privateKey, publicKey } = await generateKeyPair(TOKEN_ALG, { extractable: true });
  const meta = { kid, alg: TOKEN_ALG, use: "sig" };
  return {
    signing: { kid, privateKey },
    privateJwk: { ...(await exportJWK(privateKey)), ...meta },
    publicJwk: { ...(await exportJWK(publicKey)), ...meta },
  };
}

export async function importSigningKey(jwk: JWK): Promise<SigningKey> {
  if (!jwk.kid || !jwk.d) throw new Error("A signing key needs a kid and its private part");
  return { kid: jwk.kid, privateKey: await importJWK(jwk, TOKEN_ALG) };
}

/** Internal: sign claims as they are. Typed wrappers decide what goes in. */
export function signJwt(claims: Record<string, unknown>, typ: string, key: SigningKey): Promise<string> {
  return new SignJWT(claims as JWTPayload)
    .setProtectedHeader({ typ, alg: TOKEN_ALG, kid: key.kid })
    .sign(key.privateKey);
}

/** Compare a `typ` as RFC 7515 §4.1.9 asks: case-insensitive, `application/` optional. */
function sameTyp(actual: unknown, expected: string): boolean {
  if (typeof actual !== "string") return false;
  const normalised = actual.toLowerCase();
  return normalised === expected || normalised === `application/${expected}`;
}

/** For `readHeader`: a JWT that states no particular kind. Kubernetes omits `typ`, others send "JWT". */
export const PLAIN_JWT = "jwt";

/** Internal: read the header, refusing the wrong kind of token before any cryptography. */
export function readHeader(token: string, typ: string): { alg: string; kid?: string; jwk?: JWK } {
  let header: ReturnType<typeof decodeProtectedHeader>;
  try {
    header = decodeProtectedHeader(token);
  } catch {
    throw new WagError("malformed", "Not a compact JWS");
  }
  if (!sameTyp(header.typ, typ) && !(typ === PLAIN_JWT && header.typ === undefined)) throw new WagError("wrong_type", `Expected a ${typ} token`);
  if (typeof header.alg !== "string" || !ALGORITHMS.has(header.alg)) {
    throw new WagError("unsupported_algorithm", `Algorithm not accepted: ${String(header.alg)}`);
  }
  if (header.crit !== undefined) throw new WagError("malformed", "Critical header extensions are not supported");
  return { alg: header.alg, kid: header.kid, jwk: header.jwk as JWK | undefined };
}

/** The algorithm a JWK is for, when neither party stated one. */
function algorithmOf(jwk: JWK): string | undefined {
  if (jwk.alg) return jwk.alg;
  if (jwk.kty === "EC") return { "P-256": "ES256", "P-384": "ES384", "P-521": "ES512" }[jwk.crv ?? ""];
  if (jwk.kty === "OKP" && jwk.crv === "Ed25519") return "EdDSA";
  return undefined; // RSA serves several algorithms: such a key must name its own
}

/** RFC 9864 renamed EdDSA-with-Ed25519 to `Ed25519`; both spellings are the same algorithm. */
const canonicalAlg = (alg: string) => (alg === "Ed25519" ? "EdDSA" : alg);

/** Internal: check a signature with one given key and return the claims. */
export async function verifyWithKey(token: string, jwk: JWK, alg: string): Promise<Record<string, unknown>> {
  const expected = algorithmOf(jwk);
  if (!expected || canonicalAlg(expected) !== canonicalAlg(alg)) {
    throw new WagError("unsupported_algorithm", "The token's algorithm is not the key's");
  }
  let payload: Uint8Array;
  try {
    const key = await importJWK(jwk, alg);
    ({ payload } = await compactVerify(token, key, { algorithms: [alg] }));
  } catch {
    throw new WagError("bad_signature", "Signature verification failed");
  }
  try {
    const claims: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload));
    if (typeof claims === "object" && claims !== null && !Array.isArray(claims)) {
      return claims as Record<string, unknown>;
    }
  } catch {
    // Falls through: signed, but not a JSON object.
  }
  throw new WagError("malformed", "Payload is not a JSON object");
}

/** Internal: check type and signature against a key set and return the claims. */
export async function verifyJws(token: string, typ: string, keySet: KeySet): Promise<Record<string, unknown>> {
  const header = readHeader(token, typ);
  const candidates = keySet.keys.filter((k) => k.kid === header.kid);
  // Exactly one: a missing `kid` is only acceptable against a set of one key without a `kid`.
  if (candidates.length !== 1) throw new WagError("unknown_key", "No key in the set matches this token");
  return verifyWithKey(token, candidates[0], header.alg);
}
