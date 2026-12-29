/** The Workload Authorization Grant itself: signing ours, verifying anyone's. */
import { decodeJwt } from "jose";
import { checkAudience, checkTimes, optionalString, readConfirmation, requireString } from "./claims";
import { CLOCK_SKEW, MAX_ACCEPTED_WAG_LIFETIME, MAX_WAG_LIFETIME, WAG_TYP } from "./constants";
import { WagError } from "./errors";
import { assertIssuerUrl } from "./issuer";
import { readHeader, signJwt, verifyJws, type KeySet, type SigningKey } from "./keys";

const MAX_NICKNAME = 64;

export interface WagInput {
  issuer: string;
  /** The agent's identifier: opaque, never reassigned. */
  subject: string;
  /** The issuer identifier of the authorization server this grant is for. */
  audience: string;
  key: SigningKey;
  /** `vidThumbprint` of the agent. Omit only for an agent that has no VaultysID. */
  vid?: string;
  scope?: string[];
  nickname?: string;
  lifetimeSeconds?: number;
  allowLoopbackHttp?: boolean;
  now?: number;
  jti?: string;
}

export async function signWag(input: WagInput): Promise<string> {
  assertIssuerUrl(input.issuer, { allowLoopbackHttp: input.allowLoopbackHttp });
  const lifetime = input.lifetimeSeconds ?? MAX_WAG_LIFETIME;
  if (!(lifetime >= 1 && lifetime <= MAX_WAG_LIFETIME)) {
    throw new WagError("lifetime_too_long", `A WAG lives between 1 and ${MAX_WAG_LIFETIME} seconds`);
  }
  if (!input.subject || !input.audience) throw new WagError("missing_claim", "A WAG needs a subject and an audience");
  const iat = Math.floor((input.now ?? Date.now()) / 1000);
  return signJwt(
    {
      iss: input.issuer,
      sub: input.subject,
      aud: input.audience,
      iat,
      exp: iat + Math.floor(lifetime),
      jti: input.jti ?? globalThis.crypto.randomUUID(),
      ...(input.scope?.length ? { scope: input.scope.join(" ") } : {}),
      ...(input.nickname ? { nickname: [...input.nickname].slice(0, MAX_NICKNAME).join("") } : {}),
      ...(input.vid ? { cnf: { vid: input.vid } } : {}),
    },
    WAG_TYP,
    input.key
  );
}

/**
 * What the holder of a grant needs to know to use it: which server it is for, and whether that server will
 * ask for a VaultysID proof. Checks nothing, since only the server it is for can.
 */
export function readOwnGrant(assertion: string): { audience: string; vid?: string } {
  readHeader(assertion, WAG_TYP);
  let claims: Record<string, unknown>;
  try {
    claims = decodeJwt(assertion);
  } catch {
    throw new WagError("malformed", "Payload is not a JSON object");
  }
  const audience = Array.isArray(claims.aud) && claims.aud.length === 1 ? claims.aud[0] : claims.aud;
  if (typeof audience !== "string") throw new WagError("missing_claim", "Missing claim: aud");
  return { audience, vid: readConfirmation(claims)?.vid };
}

/** An issuer an administrator trusts. */
export interface IssuerRegistration {
  id: string;
  issuer: string;
  keys: KeySet;
  /** Tells apart several customers behind one shared issuer URL (draft §6.3). */
  tenantClaim?: { name: string; value: string };
}

export interface WagClaims {
  issuer: string;
  subject: string;
  audience: string;
  /** Unique within the registration. The caller must refuse one it has already accepted. */
  jti: string;
  issuedAt: number;
  expiresAt: number;
  scope: string[];
  /** Platform-provided display text. Never an input to a decision. */
  nickname?: string;
  /** The VaultysID thumbprint the grant is bound to, if it is bound. */
  vid?: string;
  /** Every claim, for issuer-specific policy. */
  raw: Record<string, unknown>;
}

export interface VerifyWagOptions {
  registrations: readonly IssuerRegistration[];
  /** Our issuer identifier, and our token endpoint URL if we accept that too. */
  audiences: readonly string[];
  now?: number;
  maxLifetimeSeconds?: number;
}

/** The single registration an assertion belongs to, read before its signature is checked. */
function matchRegistration(assertion: string, registrations: readonly IssuerRegistration[]): IssuerRegistration {
  let unverified: Record<string, unknown>;
  try {
    unverified = decodeJwt(assertion);
  } catch {
    throw new WagError("malformed", "Payload is not a JSON object");
  }
  const matches = registrations.filter(
    (r) =>
      r.issuer === unverified.iss &&
      (!r.tenantClaim || unverified[r.tenantClaim.name] === r.tenantClaim.value)
  );
  if (matches.length === 0) throw new WagError("untrusted_issuer", "No trusted issuer matches this grant");
  if (matches.length > 1) throw new WagError("ambiguous_issuer", "Several trusted issuers match this grant");
  return matches[0];
}

/**
 * Verify a WAG from any trusted issuer.
 *
 * Two duties stay with the caller because they need state: refusing a `jti` already accepted for this
 * registration, and calling `resolveAssurance`, without which a stolen grant is as good as a real one.
 */
export async function verifyWag(
  assertion: string,
  options: VerifyWagOptions
): Promise<{ registration: IssuerRegistration; claims: WagClaims }> {
  readHeader(assertion, WAG_TYP);
  const registration = matchRegistration(assertion, options.registrations);
  const raw = await verifyJws(assertion, WAG_TYP, registration.keys);
  const audience = checkAudience(raw, options.audiences);
  const { iat, exp } = checkTimes(raw, options.now ?? Date.now(), {
    expSkew: CLOCK_SKEW,
    maxLifetime: options.maxLifetimeSeconds ?? MAX_ACCEPTED_WAG_LIFETIME,
  });
  const nickname = optionalString(raw, "nickname");
  return {
    registration,
    claims: {
      issuer: registration.issuer,
      subject: requireString(raw, "sub"),
      audience,
      jti: requireString(raw, "jti"),
      issuedAt: iat,
      expiresAt: exp,
      scope: (optionalString(raw, "scope") ?? "").split(" ").filter(Boolean),
      ...(nickname ? { nickname: [...nickname].slice(0, MAX_NICKNAME).join("") } : {}),
      vid: readConfirmation(raw)?.vid,
      raw,
    },
  };
}
