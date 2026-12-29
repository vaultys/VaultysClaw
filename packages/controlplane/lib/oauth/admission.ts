/** First contact with an agent of a trusted platform (docs/WAG_TOKENS.md §7.2). */
import type { Actor, TrustedIssuer } from "@prisma/client";
import { sha256Base64url, type WagClaims } from "@vaultysclaw/wag";
import { ActorDAO, ExternalIdentityDAO, TrustedIssuerDAO } from "@/db";
import { recordEvent } from "@/lib/audit";
import { grantableCapabilitiesForKind } from "@/lib/capabilities";
import { signAdminGrant } from "@/lib/certificates";
import { actorAdminUrl, externalAgentPayload } from "@/lib/webhook-payloads";
import { OAuthError } from "./errors";
import { reportCapReached } from "./refusals";

const GRANT_TTL_MS = 365 * 24 * 60 * 60_000;
const SEEN_EVERY_MS = 60_000;

/** "" for an issuer that serves a single customer. */
export const tenantOf = (
  row: Pick<TrustedIssuer, "tenantClaimName" | "tenantClaimValue">
): string =>
  row.tenantClaimName ? `${row.tenantClaimName}=${row.tenantClaimValue}` : "";

/** Whether the platform that introduced this external Actor is still accepted. */
export async function isPlatformAccepted(actorDid: string): Promise<boolean> {
  const identity = await ExternalIdentityDAO.findByActor(actorDid);
  if (!identity) return false;
  const rows = await TrustedIssuerDAO.listByIssuer(identity.issuer);
  return rows.some((row) => row.isActive && tenantOf(row) === identity.tenant);
}

/** JSON and not a separator: `sub` is the platform's own text and could contain any separator. */
export const externalActorId = (
  issuer: string,
  tenant: string,
  subject: string
): string =>
  `urn:wag:${sha256Base64url(JSON.stringify([issuer, tenant, subject]))}`;

/** A platform's text made safe to show: no control or direction-changing characters, bounded. */
export function displayName(
  nickname: string | undefined,
  subject: string
): string {
  const clean = (nickname || subject).replace(/\p{C}/gu, " ").trim();
  return [...clean].slice(0, 64).join("") || "Unnamed";
}

export async function resolveExternalActor(
  row: TrustedIssuer,
  claims: WagClaims
): Promise<Actor> {
  const tenant = tenantOf(row);
  const known = await ExternalIdentityDAO.find(
    row.issuer,
    tenant,
    claims.subject
  );
  if (known) return knownActor(known);

  const id = externalActorId(row.issuer, tenant, claims.subject);
  // Filtered now, not only when the profile was saved: a capability may have left the registry since.
  const grantable = await grantableCapabilitiesForKind("external");
  const wanted = row.defaultCapabilities as string[];
  const capabilities = grantable.filter((c) => wanted.includes(c));
  const name = displayName(claims.nickname, claims.subject);
  const certificate =
    capabilities.length === 0
      ? null
      : await signAdminGrant({
          agentDid: id,
          workspaceId: row.workspaceId,
          capabilities: [...capabilities],
          expiresAt: Date.now() + GRANT_TTL_MS,
          issuedBy: `trusted-issuer:${row.id}`,
        });

  const outcome = await ExternalIdentityDAO.admit({
    issuerRowId: row.id,
    id,
    issuer: row.issuer,
    tenant,
    subject: claims.subject,
    name,
    workspaceId: row.workspaceId,
    kindConfig: {
      platform: row.name,
      issuer: row.issuer,
      tenant,
      subject: claims.subject,
    },
    certificate,
  });

  if (outcome === "full") {
    await reportCapReached(row);
    throw new OAuthError(
      "invalid_grant",
      "No more agents of this platform are accepted. The service's administrator must raise the limit.",
      "cap_reached"
    );
  }
  if (outcome === "issuer_gone") {
    throw new OAuthError(
      "invalid_grant",
      "This grant is not accepted here",
      "issuer_disabled"
    );
  }
  if (outcome === "exists") {
    // Another request of the same agent got there first.
    const now = await ExternalIdentityDAO.find(
      row.issuer,
      tenant,
      claims.subject
    );
    if (now) return knownActor(now);
  }
  const actor = await ActorDAO.findByDid(id);
  if (!actor)
    throw new OAuthError("server_error", "Internal error", "admission_lost");
  if (outcome === "admitted") {
    await recordEvent({
      eventType: "external_agent.admitted",
      payload: {
        ...externalAgentPayload(actor, row, claims.subject, capabilities),
        adminUrl: actorAdminUrl(id),
      },
      targetType: "actor",
      targetId: id,
    });
  }
  return actor;
}

async function knownActor(
  known: NonNullable<Awaited<ReturnType<typeof ExternalIdentityDAO.find>>>
): Promise<Actor> {
  if (!known.actor) {
    throw new OAuthError(
      "invalid_grant",
      "This agent was removed. The service's administrator must allow it again.",
      "agent_removed"
    );
  }
  if (Date.now() - known.lastSeenAt.getTime() >= SEEN_EVERY_MS) {
    void ExternalIdentityDAO.touch(known.id).catch(() => {});
  }
  return known.actor;
}
