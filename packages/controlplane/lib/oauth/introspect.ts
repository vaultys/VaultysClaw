/** Token introspection (RFC 7662): the live answer an offline token cannot give. */
import { createHash, randomBytes, timingSafeEqual } from "crypto";
import type { TokenAudience } from "@prisma/client";
import { verifyAccessToken, WagError } from "@vaultysclaw/wag";
import {
  ActorDAO,
  CustomCapabilityDAO,
  TokenAudienceDAO,
  WorkloadIdentityDAO,
} from "@/db";
import { isPlatformAccepted } from "./admission";
import { getOAuthConfig } from "./config";
import { OAuthError } from "./errors";
import { effectiveCertificates } from "./rights";
import { getPublicKeys } from "./signing-keys";

/** 256 random bits, so a plain hash is enough: there is nothing to guess. */
export function newIntrospectSecret(): { secret: string; hash: string } {
  const secret = randomBytes(32).toString("base64url");
  return { secret, hash: hashSecret(secret) };
}

const hashSecret = (secret: string) =>
  createHash("sha256").update(secret).digest("hex");

/** HTTP Basic: the audience's id and its secret. */
export async function authenticateService(
  authorization: string | null
): Promise<TokenAudience> {
  const refused = () =>
    new OAuthError("invalid_client", "Service authentication failed");
  const encoded = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(authorization ?? "")?.[1];
  if (!encoded) throw refused();
  const [id, secret] = Buffer.from(encoded, "base64")
    .toString("utf8")
    .split(":", 2);
  const service = id && secret ? await TokenAudienceDAO.findById(id) : null;
  if (!service?.introspectSecretHash) throw refused();
  if (
    !timingSafeEqual(
      Buffer.from(hashSecret(secret)),
      Buffer.from(service.introspectSecretHash)
    )
  )
    throw refused();
  return service;
}

/**
 * Whether `token` still holds. A service learns only about tokens meant for it: any other is "inactive",
 * indistinguishable from a forged one.
 *
 * If a single right in the token is gone the answer is no, rather than a shorter list: the token in the
 * caller's hands would still say otherwise.
 */
export async function introspect(
  service: TokenAudience,
  token: string
): Promise<Record<string, unknown>> {
  const inactive = { active: false };
  let verified;
  try {
    verified = await verifyAccessToken(token, {
      keys: await getPublicKeys(),
      issuer: getOAuthConfig().issuer,
      audience: service.url,
    });
  } catch (err) {
    if (err instanceof WagError) return inactive;
    throw err;
  }

  const actor = await ActorDAO.findByDid(verified.subject);
  if (!actor) return inactive;
  if (actor.kind === "external") {
    if (!(await isPlatformAccepted(actor.did))) return inactive;
  } else if (
    // One of ours without a proof: it came in through a workload mapping, which may be gone.
    verified.assurance === "vouched" &&
    !(await WorkloadIdentityDAO.isMapped(actor.did))
  ) {
    return inactive;
  }
  const live = new Map(
    (await effectiveCertificates(actor, Date.now())).map((c) => [c.id, c])
  );
  const reserved = new Set(await CustomCapabilityDAO.listRequiresVerified());
  const holds = verified.certificates.every((c) => {
    const now = live.get(c.id);
    return (
      now?.status === "active" &&
      c.capabilities.every(
        (name) =>
          now.capabilities.includes(name) &&
          (verified.assurance === "verified" || !reserved.has(name))
      )
    );
  });
  if (!holds) return inactive;

  const claims = JSON.parse(
    Buffer.from(token.split(".")[1], "base64url").toString("utf8")
  );
  const type = verified.confirmation?.jkt
    ? "DPoP"
    : verified.confirmation?.vid
      ? "VaultysID"
      : "Bearer";
  return { ...claims, active: true, token_type: type };
}
