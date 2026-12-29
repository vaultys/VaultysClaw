/** Claim readers shared by the token types. Internal to the package. */
import { CLOCK_SKEW } from "./constants";
import { WagError } from "./errors";

type Claims = Record<string, unknown>;

export function requireString(claims: Claims, name: string): string {
  const value = claims[name];
  if (typeof value !== "string" || value === "") throw new WagError("missing_claim", `Missing claim: ${name}`);
  return value;
}

export function optionalString(claims: Claims, name: string): string | undefined {
  const value = claims[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new WagError("malformed", `Claim ${name} must be a string`);
  return value;
}

export function requireTime(claims: Claims, name: string): number {
  const value = claims[name];
  if (value === undefined) throw new WagError("missing_claim", `Missing claim: ${name}`);
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new WagError("malformed", `Claim ${name} must be a number`);
  }
  return value;
}

/** `aud` names exactly one recipient, as a string or, as Anthropic sends it, a one-element array. */
export function checkAudience(claims: Claims, accepted: readonly string[]): string {
  const raw = claims.aud;
  if (raw === undefined) throw new WagError("missing_claim", "Missing claim: aud");
  const aud = Array.isArray(raw) && raw.length === 1 ? raw[0] : raw;
  if (typeof aud !== "string" || !accepted.includes(aud)) {
    throw new WagError("wrong_audience", "The token is for another recipient");
  }
  return aud;
}

/**
 * Check `iat`, `exp` and an optional `nbf`. `expSkew` is separate because extending an access token
 * past its expiry extends how long a revoked agent is believed.
 */
export function checkTimes(
  claims: Claims,
  nowMs: number,
  options: { expSkew: number; maxLifetime?: number }
): { iat: number; exp: number } {
  const now = nowMs / 1000;
  const iat = requireTime(claims, "iat");
  const exp = requireTime(claims, "exp");
  if (exp + options.expSkew <= now) throw new WagError("expired", "The token has expired");
  if (iat - CLOCK_SKEW > now) throw new WagError("not_yet_valid", "The token was issued in the future");
  if (claims.nbf !== undefined && requireTime(claims, "nbf") - CLOCK_SKEW > now) {
    throw new WagError("not_yet_valid", "The token is not valid yet");
  }
  if (options.maxLifetime !== undefined && exp - iat > options.maxLifetime) {
    throw new WagError("lifetime_too_long", "The token is valid for longer than accepted");
  }
  return { iat, exp };
}

export interface Confirmation {
  vid?: string;
  jkt?: string;
}

/** Read `cnf`. Members we do not know are ignored, as RFC 7800 §3.1 requires. */
export function readConfirmation(claims: Claims): Confirmation | undefined {
  if (claims.cnf === undefined) return undefined;
  if (typeof claims.cnf !== "object" || claims.cnf === null || Array.isArray(claims.cnf)) {
    throw new WagError("malformed", "Claim cnf must be an object");
  }
  const cnf = claims.cnf as Claims;
  const vid = optionalString(cnf, "vid");
  const jkt = optionalString(cnf, "jkt");
  if (vid !== undefined && jkt !== undefined) {
    throw new WagError("malformed", "cnf must represent a single key");
  }
  // An empty thumbprint must not read as "no key bound".
  if (vid === "" || jkt === "") throw new WagError("malformed", "Empty cnf member");
  if (vid !== undefined) return { vid };
  if (jkt !== undefined) return { jkt };
  return undefined;
}
