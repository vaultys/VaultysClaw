/**
 * The rights of an Actor that enforces them on its own host, with no service in between
 * (docs/WAG_TOKENS.md §6.4): the interception proxy, and the supervisor and hooks of a coding harness.
 *
 * It is an ordinary access token the Actor holds for itself, plus a seal by the control plane's
 * VaultysID, joined by `~`. The seal replaces the key set such a host has no way to fetch: its only
 * trust anchor is the pinned VaultysID. It covers the exact token, so a leaked token-signing key cannot
 * give a host any right.
 */
import type { VaultysId } from "@vaultys/id";
import type { CapabilityCertificateLite } from "@vaultysclaw/trust";
import { openCert, signCert } from "@vaultysclaw/policy";
import { verifyAccessToken, type AccessToken } from "./access-token";
import { ACCESS_TOKEN_TYP, HOST_CLOCK_TOLERANCE, HOST_GRANT_LIFETIME } from "./constants";
import { WagError } from "./errors";
import { signJwt, type KeySet, type SigningKey } from "./keys";
import { certificatesFromDetails, selectGrants, type GrantDetail } from "./ledger";
import { sha256Base64url } from "./vid";

interface SealBody {
  type: "host_grant";
  v: 1;
  /** The Actor's DID, which is the token's subject and its audience. */
  sub: string;
  /** base64url SHA-256 of the token, exactly as sent. */
  tokenHash: string;
  /** The JWK Set the token verifies against, as JSON text. */
  keys: string;
  /** Milliseconds: orders two grants, and is how fresh the rights are. */
  issuedAt: number;
}

export interface HostGrantInput {
  controlPlane: VaultysId;
  subject: string;
  key: SigningKey;
  /** Public keys including `key`'s. */
  keys: KeySet;
  vid?: string;
  /** With their effective status and capabilities; see `selectGrants`. */
  certificates: readonly CapabilityCertificateLite[];
  /** When the certificates were **about to be** read, so that the latest grant is also the best informed. */
  now: number;
  jti?: string;
}

/**
 * Issue a host's grant. Unlike an access token it may be empty: that is how a host learns that it has
 * lost its rights.
 *
 * It lives long because an offline host decides for itself, by its own staleness setting, how old
 * `issuedAt` may be. Each certificate still carries its own expiry.
 */
export async function issueHostGrant(input: HostGrantInput): Promise<{ token: string; grants: GrantDetail[] }> {
  const { controlPlane, subject, key, now } = input;
  const grants = selectGrants(input.certificates, { assurance: "verified", now });
  certificatesFromDetails(JSON.parse(JSON.stringify(grants)), subject); // see issueAccessToken
  const iat = Math.floor(now / 1000);
  const token = await signJwt(
    {
      iss: controlPlane.did,
      sub: subject,
      client_id: subject,
      aud: subject,
      iat,
      exp: iat + HOST_GRANT_LIFETIME,
      jti: input.jti ?? globalThis.crypto.randomUUID(),
      authorization_details: grants,
      ...(input.vid ? { cnf: { vid: input.vid } } : {}),
      vaultys: { assurance: "verified" },
    },
    ACCESS_TOKEN_TYP,
    key
  );
  const seal: SealBody = {
    type: "host_grant",
    v: 1,
    sub: subject,
    tokenHash: sha256Base64url(token),
    keys: JSON.stringify({ keys: input.keys.keys.filter((k) => k.kid === key.kid) }),
    issuedAt: now,
  };
  return { token: `${token}~${await signCert(controlPlane, seal)}`, grants };
}

export interface HostGrant extends AccessToken {
  /** Milliseconds, from the seal. */
  sealedAt: number;
}

/** Verify a host's grant offline, against the pinned control plane and nothing else. */
export async function verifyHostGrant(
  grant: string,
  options: { controlPlane: VaultysId; now?: number }
): Promise<HostGrant> {
  const parts = grant.split("~");
  // Before this format, a host held a signed certificate, which has no `~`.
  if (parts.length === 1) throw new WagError("wrong_type", "Not a host grant");
  if (parts.length !== 2) throw new WagError("malformed", "A host grant has two parts");
  const [token, sealed] = parts;

  const seal = openCert(options.controlPlane, sealed) as SealBody | null;
  if (!seal) throw new WagError("bad_signature", "The seal is not the control plane's");
  if (seal.type !== "host_grant" || seal.v !== 1) throw new WagError("wrong_type", "Not the seal of a host grant");
  if (seal.tokenHash !== sha256Base64url(token)) throw new WagError("proof_mismatch", "The seal is for another token");
  let keys: KeySet;
  try {
    keys = JSON.parse(seal.keys) as KeySet;
    if (!Array.isArray(keys.keys) || !Number.isSafeInteger(seal.issuedAt)) throw new Error();
  } catch {
    throw new WagError("malformed", "Unreadable seal");
  }

  const verified = await verifyAccessToken(token, {
    keys,
    issuer: options.controlPlane.did,
    audience: seal.sub,
    // A laptop's clock may be minutes slow. This also ends the grant that much early, out of a year.
    now: (options.now ?? Date.now()) + HOST_CLOCK_TOLERANCE * 1000,
  });
  if (verified.subject !== seal.sub) throw new WagError("wrong_audience", "The grant is for another host");
  return { ...verified, sealedAt: seal.issuedAt };
}
