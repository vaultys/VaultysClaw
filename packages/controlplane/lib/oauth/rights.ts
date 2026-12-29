/** What an Actor may receive in a token right now. */
import type { Actor } from "@prisma/client";
import { VaultysId, crypto as vCrypto } from "@vaultys/id";
import type { CertScope } from "@vaultysclaw/policy";
import type { CapabilityCertificateLite } from "@vaultysclaw/trust";
import { MAX_ACCESS_TOKEN_LIFETIME, vidThumbprint } from "@vaultysclaw/wag";
import { CapabilityCertificateDAO, CustomCapabilityDAO, toLite } from "@/db";
import { getKillSwitchState, resolveCertStatus } from "@/lib/kill-switch";

/**
 * The Actor's certificates with their effective status and capabilities: the same `resolveCertStatus` a
 * status response is signed from, so revocation, kill switches and deleted capabilities apply here too.
 */
export async function effectiveCertificates(
  actor: Actor,
  now: number
): Promise<CapabilityCertificateLite[]> {
  const [rows, killSwitches, names] = await Promise.all([
    CapabilityCertificateDAO.list({ agentDid: actor.did, status: "active" }),
    getKillSwitchState(),
    CustomCapabilityDAO.listNames(),
  ]);
  const registry = new Set(names);
  return rows.map((row) => {
    const lite = toLite(row);
    const effective = resolveCertStatus(
      {
        status: row.status,
        capabilities: lite.capabilities,
        workspaceId: row.workspaceId,
        scope: lite.scope as CertScope | null,
        expiresAt: lite.expiresAt,
      },
      actor,
      killSwitches,
      registry,
      now
    );
    return { ...lite, ...effective };
  });
}

/** The Actor's `cnf.vid`, or null for one without a key on record. */
export function actorThumbprint(
  actor: Pick<Actor, "publicKey">
): string | null {
  if (!actor.publicKey) return null;
  return vidThumbprint(
    VaultysId.fromId(vCrypto.Buffer.from(actor.publicKey, "base64") as never)
  );
}

/**
 * How long an access token may live under a staple TTL (docs/WAG_TOKENS.md §6.2), or null if it may not be
 * issued. A TTL of 0 forbids relying on anything cached, and an offline token is exactly that, so only a
 * service that checks each token with us qualifies.
 */
export function tokenLifetime(
  stapleTtlSeconds: number,
  checksLive: boolean
): number | null {
  if (stapleTtlSeconds === 0)
    return checksLive ? MAX_ACCESS_TOKEN_LIFETIME : null;
  if (stapleTtlSeconds < 0) return MAX_ACCESS_TOKEN_LIFETIME;
  return Math.min(stapleTtlSeconds, MAX_ACCESS_TOKEN_LIFETIME);
}
