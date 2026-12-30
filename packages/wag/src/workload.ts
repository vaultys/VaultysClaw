/**
 * Tokens that Kubernetes, GitHub Actions and other OpenID Connect issuers give a workload
 * (docs/WAG_TOKENS.md §7.3). One of these says who the workload is there. It is never a grant here: the
 * control plane trades it for a WAG when an administrator mapped its exact issuer and subject to an Actor.
 */
import { decodeJwt } from "jose";
import { checkAudience, checkTimes, requireString } from "./claims";
import { CLOCK_SKEW, MAX_WORKLOAD_TOKEN_LIFETIME } from "./constants";
import { WagError } from "./errors";
import { PLAIN_JWT, readHeader, verifyJws, type KeySet } from "./keys";

export interface WorkloadIdentityClaims {
  issuer: string;
  subject: string;
}

/** Who the token claims to be from, before any check. Only good for finding the mapping to verify with. */
export function claimedWorkload(token: string): WorkloadIdentityClaims {
  readHeader(token, PLAIN_JWT);
  let claims: Record<string, unknown>;
  try {
    claims = decodeJwt(token);
  } catch {
    throw new WagError("malformed", "Payload is not a JSON object");
  }
  return {
    issuer: requireString(claims, "iss"),
    subject: requireString(claims, "sub"),
  };
}

/**
 * Verify a workload token against the one identity it may stand for.
 *
 * `audience` must be ours alone: a token made for another service, which that service holds, must not work
 * here. Unlike a WAG it may be presented several times, since platforms hand the same one out until it nears
 * its expiry.
 */
export async function verifyWorkloadToken(
  token: string,
  options: {
    expected: WorkloadIdentityClaims;
    keys: KeySet;
    audience: string;
    now?: number;
  }
): Promise<{ expiresAt: number }> {
  // OpenID Connect makes RS256 the algorithm of an RSA key that names none, as Microsoft's do.
  const keys = options.keys.keys.map((k) =>
    k.kty === "RSA" && !k.alg ? { ...k, alg: "RS256" } : k
  );
  const claims = await verifyJws(token, PLAIN_JWT, { keys });
  if (
    requireString(claims, "iss") !== options.expected.issuer ||
    requireString(claims, "sub") !== options.expected.subject
  ) {
    throw new WagError("untrusted_issuer", "The token is for another identity");
  }
  checkAudience(claims, [options.audience]);
  const { exp } = checkTimes(claims, options.now ?? Date.now(), {
    expSkew: CLOCK_SKEW,
    maxLifetime: MAX_WORKLOAD_TOKEN_LIFETIME,
  });
  return { expiresAt: exp };
}
