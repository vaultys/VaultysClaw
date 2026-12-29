import { prisma } from "./client";
import type { CapabilityCertificate, Prisma } from "@prisma/client";
import type { AgentCapability, CertScope, ResourceLimits } from "@vaultysclaw/policy";
import type { CapabilityCertificateLite, CertificateStatus } from "@vaultysclaw/trust";

/** Maps a DB row to the lite shape `resolvePermission` needs — the DB-aware/pure boundary. */
export function toLite(row: CapabilityCertificate): CapabilityCertificateLite {
  return {
    id: row.id,
    agentDid: row.agentDid,
    capabilities: row.capabilities as AgentCapability[],
    resourceLimits: row.resourceLimits as ResourceLimits | null,
    scope: row.scope as CertScope | null,
    status: row.status as CertificateStatus,
    issuedAt: row.issuedAt.getTime(),
    expiresAt: row.expiresAt ? row.expiresAt.getTime() : null,
  };
}

export interface CreateCertificateInput {
  id: string;
  agentDid: string;
  workspaceId?: string | null;
  capabilities: AgentCapability[];
  resourceLimits?: ResourceLimits | null;
  scope?: CertScope | null;
  /** "packcert" (default) or "challenger" — trust doc §3.2a vs §3.2b. */
  certFormat?: "packcert" | "challenger";
  certificate: string;
  /** Only meaningful for "packcert" rows — the embedded request token. Omit for "challenger" rows. */
  requestCertificate?: string | null;
  /** null = does not auto-expire (rare — docs/CERTIFICATE_WEB_OF_TRUST.md §3.3). */
  expiresAt: number | null;
  issuedBy?: string | null;
}

export class CapabilityCertificateDAO {
  /** Pass `db` to write inside a transaction. */
  static async create(
    input: CreateCertificateInput,
    db: Prisma.TransactionClient = prisma
  ): Promise<CapabilityCertificate> {
    return db.capabilityCertificate.create({
      data: {
        id: input.id,
        agentDid: input.agentDid,
        workspaceId: input.workspaceId ?? null,
        capabilities: input.capabilities as never,
        resourceLimits: (input.resourceLimits ?? null) as never,
        scope: (input.scope ?? null) as never,
        certFormat: input.certFormat ?? "packcert",
        certificate: input.certificate,
        requestCertificate: input.requestCertificate ?? null,
        expiresAt: input.expiresAt !== null ? new Date(input.expiresAt) : null,
        issuedBy: input.issuedBy ?? null,
      },
    });
  }

  static async findById(id: string): Promise<CapabilityCertificate | null> {
    return prisma.capabilityCertificate.findUnique({ where: { id } });
  }

  /**
   * The row plus the `kind`/`workspaceId` of the Actor holding it, in one query.
   *
   * Only the kill-switch predicate (`lib/kill-switch.ts`) needs the holder's
   * kind, and it needs it on the `cert_status_request` hot path — hence a
   * dedicated method rather than widening `findById`, which several callers use
   * where the join would be dead weight.
   */
  static async findByIdWithActor(
    id: string
  ): Promise<(CapabilityCertificate & { agent: { kind: string; workspaceId: string | null } }) | null> {
    return prisma.capabilityCertificate.findUnique({
      where: { id },
      include: { agent: { select: { kind: true, workspaceId: true } } },
    });
  }

  /** Batched lookup for the Audit Log's live re-verification of certificate-related entries — one
   *  query for a page of rows, not N+1. */
  static async findManyByIds(ids: string[]): Promise<CapabilityCertificate[]> {
    if (ids.length === 0) return [];
    return prisma.capabilityCertificate.findMany({ where: { id: { in: ids } } });
  }

  /** Every certificate for a Actor, active or not — the caller (packages/trust) decides usability. */
  static async findAllForActor(agentDid: string): Promise<CapabilityCertificateLite[]> {
    const rows = await prisma.capabilityCertificate.findMany({ where: { agentDid } });
    return rows.map(toLite);
  }

  /**
   * Whether any Actor anywhere holds a current, active certificate for
   * `capability` — the bootstrap-admin existence check
   * (docs/REBUILD_ARCHITECTURE.md §4.5) and, more generally, any "does this
   * capability exist at all yet" query.
   */
  static async existsActiveWithCapability(capability: string): Promise<boolean> {
    const count = await prisma.capabilityCertificate.count({
      where: {
        status: "active",
        capabilities: { array_contains: capability } as never,
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
    });
    return count > 0;
  }

  static async revoke(
    id: string,
    revokedBy: string,
    reason: string
  ): Promise<CapabilityCertificate> {
    return prisma.capabilityCertificate.update({
      where: { id },
      data: {
        status: "revoked",
        revokedAt: new Date(),
        revokedBy,
        revokedReason: reason,
      },
    });
  }

  static async list(filter?: {
    agentDid?: string;
    status?: string;
  }): Promise<CapabilityCertificate[]> {
    return prisma.capabilityCertificate.findMany({
      where: { agentDid: filter?.agentDid, status: filter?.status },
      orderBy: { issuedAt: "desc" },
    });
  }

  static async countActive(): Promise<number> {
    return prisma.capabilityCertificate.count({ where: { status: "active" } });
  }
}
