/** The three questions the Actor page answers first: who vouches for it, did it prove a key, what may it do. */
import type { Actor } from "@prisma/client";
import {
  CustomCapabilityDAO,
  ExternalIdentityDAO,
  TokenRecordDAO,
  TrustedIssuerDAO,
  WorkloadIdentityDAO,
} from "@/db";
import {
  getKillSwitchState,
  killSwitchReason,
  suppressionForActor,
} from "@/lib/kill-switch";
import { tenantOf } from "@/lib/oauth/admission";
import { effectiveCertificates } from "@/lib/oauth/rights";

export interface ActorIdentity {
  issuedBy:
    | { by: "us" }
    | {
        by: "platform";
        name: string | null;
        issuer: string;
        rowId: string | null;
        accepted: boolean;
      }
    | { by: "workload"; mappings: { issuer: string; subject: string }[] };
  /** `last-token`: an outside agent has no key on record, but proved one for its latest token. */
  keyProven: "on-record" | "last-token" | "no";
  allowed: {
    name: string;
    /** Every certificate granting it narrows it to a resource, a number of uses or other limits. */
    limited: boolean;
    /** Held, but left out of its tokens: reserved for Actors that prove a VaultysID. */
    withheld: boolean;
  }[];
  /** Why nothing is allowed right now, whatever certificates say. */
  blocked: string | null;
}

/** A statement about a certificate rather than something it allows. */
const MARKER = "non_delegatable";

export async function describeActorIdentity(
  actor: Actor
): Promise<ActorIdentity> {
  const [certificates, reservedNames, killSwitches, issuedBy, lastTokens] =
    await Promise.all([
      effectiveCertificates(actor, Date.now()),
      CustomCapabilityDAO.listRequiresVerified(),
      getKillSwitchState(),
      issuerOf(actor),
      actor.publicKey
        ? []
        : TokenRecordDAO.listIssued(1, { subject: actor.did }),
    ]);
  const keyProven = actor.publicKey
    ? "on-record"
    : lastTokens[0]?.assurance === "verified"
      ? "last-token"
      : "no";

  const reserved = new Set(reservedNames);
  const limitedByName = new Map<string, boolean>();
  for (const cert of certificates) {
    if (cert.status !== "active") continue;
    const { scope, resourceLimits } = cert;
    const limited =
      Boolean(
        scope?.resource ||
        scope?.resourcePattern ||
        scope?.maxUses !== undefined
      ) || Object.keys(resourceLimits ?? {}).length > 0;
    for (const name of cert.capabilities) {
      if (name === MARKER) continue;
      limitedByName.set(name, limited && (limitedByName.get(name) ?? true));
    }
  }

  const suspension = suppressionForActor(actor, killSwitches);
  const blocked = suspension
    ? killSwitchReason(suspension)
    : issuedBy.by === "platform" && !issuedBy.accepted
      ? "Its platform is paused or no longer trusted"
      : issuedBy.by === "workload" && issuedBy.mappings.length === 0
        ? "Its workload mapping was removed"
        : null;

  return {
    issuedBy,
    keyProven,
    allowed: [...limitedByName].map(([name, limited]) => ({
      name,
      limited,
      withheld: keyProven === "no" && reserved.has(name),
    })),
    blocked,
  };
}

async function issuerOf(actor: Actor): Promise<ActorIdentity["issuedBy"]> {
  if (actor.kind === "external") {
    const identity = await ExternalIdentityDAO.findByActor(actor.did);
    const row = identity
      ? (await TrustedIssuerDAO.listByIssuer(identity.issuer)).find(
          (r) => tenantOf(r) === identity.tenant
        )
      : undefined;
    return {
      by: "platform",
      name: row?.name ?? null,
      issuer: identity?.issuer ?? "unknown",
      rowId: row?.id ?? null,
      accepted: row?.isActive ?? false,
    };
  }
  if (actor.publicKey) return { by: "us" };
  const mappings = await WorkloadIdentityDAO.listForActor(actor.did);
  // Without a key or a mapping, only `workload` says how it was meant to be known.
  return mappings.length > 0 || actor.kind === "workload"
    ? { by: "workload", mappings }
    : { by: "us" };
}
