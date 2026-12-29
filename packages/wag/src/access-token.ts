/** RFC 9068 access tokens whose rights come from the ledger (docs/WAG_TOKENS.md §6). */
import type { VaultysId } from "@vaultys/id";
import type { CapabilityCertificateLite } from "@vaultysclaw/trust";
import { checkAudience, checkTimes, optionalString, readConfirmation, requireString, type Confirmation } from "./claims";
import { ACCESS_TOKEN_TYP, MAX_ACCESS_TOKEN_LIFETIME } from "./constants";
import { WagError } from "./errors";
import { signJwt, verifyJws, type KeySet, type SigningKey } from "./keys";
import { certificatesFromDetails, plainScope, selectGrants, type GrantDetail } from "./ledger";
import type { Assurance } from "./proof";
import { vidThumbprint } from "./vid";

export type { Confirmation } from "./claims";

export interface AccessTokenInput {
  issuer: string;
  subject: string;
  /** The one resource this token is for. */
  audience: string;
  key: SigningKey;
  assurance: Assurance;
  /** The key the holder must prove on use. Omit only for a resource that can check neither. */
  confirmation?: { vid: string } | { jkt: string };
  /** With their effective status and capabilities; see `selectGrants`. */
  certificates: readonly CapabilityCertificateLite[];
  requiresVerified?: ReadonlySet<string>;
  requested?: readonly string[];
  workspace?: string;
  lifetimeSeconds: number;
  now?: number;
  jti?: string;
}

export interface IssuedAccessToken {
  token: string;
  jti: string;
  scope: string;
  grants: GrantDetail[];
  /** For the token response's `expires_in`. */
  expiresIn: number;
}

/**
 * Issue an access token, or throw `no_rights` if nothing is left to put in it.
 *
 * It never outlives a certificate it was made from. Token times are whole seconds and ledger times are
 * not, so a certificate in its last partial second is left out: early by under a second, never late.
 */
export async function issueAccessToken(input: AccessTokenInput): Promise<IssuedAccessToken> {
  const now = input.now ?? Date.now();
  const iat = Math.floor(now / 1000);
  const lifetime = Math.floor(input.lifetimeSeconds);
  if (!(lifetime >= 1)) throw new WagError("no_rights", "An access token must live for at least a second");
  const lastSecond = (g: GrantDetail) => (g.expires_at_ms === null ? Infinity : Math.floor(g.expires_at_ms / 1000));

  const grants = selectGrants(input.certificates, {
    assurance: input.assurance,
    requiresVerified: input.requiresVerified,
    requested: input.requested,
    now,
  }).filter((g) => lastSecond(g) * 1000 > now);
  if (grants.length === 0) throw new WagError("no_rights", "No active certificate grants anything here");
  // Read our own output back: a ledger row holding a field verifiers refuse must fail here, where the
  // cause is visible, and not at every recipient.
  certificatesFromDetails(JSON.parse(JSON.stringify(grants)), input.subject);

  const exp = Math.min(iat + Math.min(lifetime, MAX_ACCESS_TOKEN_LIFETIME), ...grants.map(lastSecond));
  const scope = plainScope(grants);
  const jti = input.jti ?? globalThis.crypto.randomUUID();
  const token = await signJwt(
    {
      iss: input.issuer,
      sub: input.subject,
      client_id: input.subject, // Required by RFC 9068; WAG gives it no meaning.
      aud: input.audience,
      iat,
      exp,
      jti,
      ...(scope ? { scope } : {}),
      authorization_details: grants,
      ...(input.confirmation ? { cnf: input.confirmation } : {}),
      vaultys: { assurance: input.assurance, ...(input.workspace ? { workspace: input.workspace } : {}) },
    },
    ACCESS_TOKEN_TYP,
    input.key
  );
  return { token, jti, scope, grants, expiresIn: exp - iat };
}

export interface AccessToken {
  issuer: string;
  subject: string;
  audience: string;
  jti: string;
  issuedAt: number;
  expiresAt: number;
  assurance: Assurance;
  workspace?: string;
  /** What the presenter must prove. Undefined means a plain bearer token. */
  confirmation?: Confirmation;
  /** For `resolvePermission`. */
  certificates: CapabilityCertificateLite[];
}

/**
 * Verify an access token offline, against a pinned key set.
 *
 * This says the token is genuine, not that its presenter owns it. Follow it with `assertVidHolder` or
 * `verifyDpopProof`, according to `confirmation`.
 */
export async function verifyAccessToken(
  token: string,
  options: { keys: KeySet; issuer: string; audience: string; now?: number }
): Promise<AccessToken> {
  const claims = await verifyJws(token, ACCESS_TOKEN_TYP, options.keys);
  const issuer = requireString(claims, "iss");
  if (issuer !== options.issuer) throw new WagError("untrusted_issuer", "The token comes from another issuer");
  const audience = checkAudience(claims, [options.audience]);
  const { iat, exp } = checkTimes(claims, options.now ?? Date.now(), { expSkew: 0 });
  const subject = requireString(claims, "sub");

  const extra = claims.vaultys;
  if (typeof extra !== "object" || extra === null || Array.isArray(extra)) {
    throw new WagError("missing_claim", "Missing claim: vaultys");
  }
  const { assurance } = extra as Record<string, unknown>;
  if (assurance !== "vouched" && assurance !== "verified") {
    throw new WagError("malformed", "Unknown assurance level");
  }
  return {
    issuer,
    subject,
    audience,
    jti: requireString(claims, "jti"),
    issuedAt: iat,
    expiresAt: exp,
    assurance,
    workspace: optionalString(extra as Record<string, unknown>, "workspace"),
    confirmation: readConfirmation(claims),
    certificates: certificatesFromDetails(claims.authorization_details, subject),
  };
}

/**
 * Throw unless `presenter` is the VaultysID this token is bound to. `presenter` must be an identity whose
 * signature over the current message has just been checked.
 */
export function assertVidHolder(token: AccessToken, presenter: VaultysId): void {
  if (!token.confirmation?.vid || token.confirmation.vid !== vidThumbprint(presenter)) {
    throw new WagError("wrong_holder", "The token is not bound to this VaultysID");
  }
}
