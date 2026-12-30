/** DPoP proofs (RFC 9449) for HTTP, where a VaultysID cannot sign a JWS itself. */
import { calculateJwkThumbprint, exportJWK, generateKeyPair, SignJWT } from "jose";
import type { CryptoKey, JWK } from "jose";
import { requireString, requireTime } from "./claims";
import { CLOCK_SKEW, DPOP_TYP, TOKEN_ALG } from "./constants";
import { WagError } from "./errors";
import { readHeader, verifyWithKey } from "./keys";
import { sha256Base64url } from "./vid";

/** How old a DPoP proof may be, in seconds. */
export const DPOP_LIFETIME = 30;

export interface DpopKey {
  privateKey: CryptoKey;
  publicJwk: JWK;
  /** The thumbprint to certify in `signVaultysIdProof`. */
  jkt: string;
}

/** A temporary key. Not extractable: it should die with the process. */
export async function generateDpopKey(): Promise<DpopKey> {
  const { privateKey, publicKey } = await generateKeyPair(TOKEN_ALG);
  const publicJwk = await exportJWK(publicKey);
  return { privateKey, publicJwk, jkt: await calculateJwkThumbprint(publicJwk) };
}

/** The request URL as DPoP compares it: no query or fragment, scheme, host and port normalised. */
function normaliseUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    throw new WagError("proof_invalid", "Not an absolute URL");
  }
}

export interface DpopRequest {
  method: string;
  url: string;
  accessToken: string;
}

export function signDpopProof(key: DpopKey, request: DpopRequest & { now?: number; jti?: string }): Promise<string> {
  return new SignJWT({
    htm: request.method,
    htu: normaliseUrl(request.url),
    ath: sha256Base64url(request.accessToken),
    iat: Math.floor((request.now ?? Date.now()) / 1000),
    jti: request.jti ?? globalThis.crypto.randomUUID(),
  })
    .setProtectedHeader({ typ: DPOP_TYP, alg: TOKEN_ALG, jwk: key.publicJwk })
    .sign(key.privateKey);
}

/**
 * Check a DPoP proof for one request. `expectedJkt` comes from the verified access token.
 *
 * Returns the proof's `jti`; a caller that wants strict single use must refuse one it has seen within
 * `DPOP_LIFETIME`.
 */
export async function verifyDpopProof(
  proof: string,
  request: DpopRequest & { expectedJkt: string; now?: number }
): Promise<{ jti: string }> {
  const { alg, jwk } = readHeader(proof, DPOP_TYP);
  // The one token allowed to carry its own key: what matters is that the key is the expected one.
  if (!jwk || typeof jwk !== "object" || "d" in jwk || jwk.kty === "oct") {
    throw new WagError("proof_invalid", "A DPoP proof must carry a public key");
  }
  let jkt: string;
  try {
    jkt = await calculateJwkThumbprint(jwk);
  } catch {
    throw new WagError("proof_invalid", "Unreadable key in the DPoP proof");
  }
  if (jkt !== request.expectedJkt) throw new WagError("wrong_holder", "The proof was made with another key");

  // `alg` in the header key is optional and the presenter's own; the thumbprint already fixed the key.
  const { alg: _ignored, ...key } = jwk;
  const claims = await verifyWithKey(proof, jwk.kty === "RSA" ? { ...key, alg } : key, alg);
  const jti = requireString(claims, "jti");
  const now = (request.now ?? Date.now()) / 1000;
  const iat = requireTime(claims, "iat");
  if (iat - CLOCK_SKEW > now || now - iat > DPOP_LIFETIME + CLOCK_SKEW) {
    throw new WagError("proof_expired", "The proof is outside its time window");
  }
  if (requireString(claims, "htm") !== request.method) throw new WagError("proof_mismatch", "Wrong HTTP method");
  if (normaliseUrl(requireString(claims, "htu")) !== normaliseUrl(request.url)) {
    throw new WagError("proof_mismatch", "Wrong URL");
  }
  if (requireString(claims, "ath") !== sha256Base64url(request.accessToken)) {
    throw new WagError("proof_mismatch", "The proof is for another access token");
  }
  return { jti };
}
