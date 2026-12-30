/** Storage for WAG tokens (docs/WAG_TOKENS.md). The rules live in `lib/oauth/`. */
import type {
  Actor,
  ExternalIdentity,
  IssuedToken,
  Prisma,
  SigningKey,
  TokenAudience,
  TrustedIssuer,
  WorkloadIdentity,
} from "@prisma/client";
import {
  CapabilityCertificateDAO,
  type CreateCertificateInput,
} from "./certificate.dao";
import { prisma } from "./client";

const isDuplicate = (err: unknown) =>
  (err as { code?: string } | undefined)?.code === "P2002";

export class SigningKeyDAO {
  static list(): Promise<SigningKey[]> {
    return prisma.signingKey.findMany({
      orderBy: [{ activeFrom: "asc" }, { kid: "asc" }],
    });
  }

  static async create(data: Prisma.SigningKeyCreateInput): Promise<void> {
    await prisma.signingKey.create({ data });
  }

  static async deleteMany(kids: string[]): Promise<void> {
    if (kids.length > 0)
      await prisma.signingKey.deleteMany({ where: { kid: { in: kids } } });
  }

  /** Swap every key for one, atomically: there is no moment with none, nor with a leaked one left. */
  static async replaceAll(data: Prisma.SigningKeyCreateInput): Promise<void> {
    await prisma.$transaction([
      prisma.signingKey.deleteMany({}),
      prisma.signingKey.create({ data }),
    ]);
  }
}

export class TrustedIssuerDAO {
  static list(): Promise<TrustedIssuer[]> {
    return prisma.trustedIssuer.findMany({ orderBy: { createdAt: "asc" } });
  }

  static listByIssuer(issuer: string): Promise<TrustedIssuer[]> {
    return prisma.trustedIssuer.findMany({ where: { issuer } });
  }

  static findById(id: string): Promise<TrustedIssuer | null> {
    return prisma.trustedIssuer.findUnique({ where: { id } });
  }

  static create(
    data: Prisma.TrustedIssuerUncheckedCreateInput
  ): Promise<TrustedIssuer> {
    return prisma.trustedIssuer.create({ data });
  }

  /** `issuer` and the tenant claim are not here on purpose; see the model. */
  static update(
    id: string,
    data: Pick<
      Prisma.TrustedIssuerUncheckedUpdateInput,
      | "name"
      | "staticJwks"
      | "defaultCapabilities"
      | "workspaceId"
      | "maxAgents"
      | "isActive"
    >
  ): Promise<TrustedIssuer> {
    return prisma.trustedIssuer.update({ where: { id }, data });
  }

  static async delete(id: string): Promise<void> {
    await prisma.trustedIssuer.delete({ where: { id } });
  }
}

export class ExternalIdentityDAO {
  static find(
    issuer: string,
    tenant: string,
    subject: string
  ): Promise<(ExternalIdentity & { actor: Actor | null }) | null> {
    return prisma.externalIdentity.findUnique({
      where: { issuer_tenant_subject: { issuer, tenant, subject } },
      include: { actor: true },
    });
  }

  static list(
    issuer: string,
    tenant: string,
    take: number
  ): Promise<(ExternalIdentity & { actor: Actor | null })[]> {
    return prisma.externalIdentity.findMany({
      where: { issuer, tenant },
      include: { actor: true },
      orderBy: { createdAt: "desc" },
      take,
    });
  }

  /** The identity behind an external Actor. */
  static findByActor(actorDid: string): Promise<ExternalIdentity | null> {
    return prisma.externalIdentity.findUnique({ where: { actorDid } });
  }

  static count(issuer: string, tenant: string): Promise<number> {
    return prisma.externalIdentity.count({ where: { issuer, tenant } });
  }

  static async touch(id: string): Promise<void> {
    const lastSeenAt = new Date();
    await prisma.externalIdentity.update({
      where: { id },
      data: { lastSeenAt, actor: { update: { lastSeen: lastSeenAt } } },
    });
  }

  /**
   * Create the identity, its Actor and its first certificate, or none of them.
   *
   * The lock on the issuer's row serialises admissions, so a burst cannot slip past `maxAgents`. It also
   * rereads the row: an issuer disabled a moment ago admits nobody.
   */
  static async admit(input: {
    issuerRowId: string;
    id: string;
    issuer: string;
    tenant: string;
    subject: string;
    name: string;
    workspaceId: string | null;
    kindConfig: Prisma.InputJsonValue;
    certificate: CreateCertificateInput | null;
  }): Promise<"admitted" | "exists" | "full" | "issuer_gone"> {
    return prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<
        { maxAgents: number; isActive: boolean }[]
      >`
        SELECT "maxAgents", "isActive" FROM "TrustedIssuer" WHERE "id" = ${input.issuerRowId} FOR UPDATE`;
      if (!row?.isActive) return "issuer_gone";
      if (await tx.externalIdentity.findUnique({ where: { id: input.id } }))
        return "exists";
      const count = await tx.externalIdentity.count({
        where: { issuer: input.issuer, tenant: input.tenant },
      });
      if (count >= row.maxAgents) return "full";

      await tx.actor.create({
        data: {
          did: input.id,
          name: input.name,
          kind: "external",
          workspaceId: input.workspaceId,
          kindConfig: input.kindConfig,
        },
      });
      await tx.externalIdentity.create({
        data: {
          id: input.id,
          issuer: input.issuer,
          tenant: input.tenant,
          subject: input.subject,
          actorDid: input.id,
        },
      });
      if (input.certificate)
        await CapabilityCertificateDAO.create(input.certificate, tx);
      return "admitted";
    });
  }

  /** Forget a removed agent, so that its platform can introduce it again. Only while it has no Actor. */
  static async forget(id: string): Promise<boolean> {
    return (
      (
        await prisma.externalIdentity.deleteMany({
          where: { id, actorDid: null },
        })
      ).count > 0
    );
  }
}

export class WorkloadIdentityDAO {
  static list(): Promise<(WorkloadIdentity & { actor: Actor })[]> {
    return prisma.workloadIdentity.findMany({
      include: { actor: true },
      orderBy: { createdAt: "asc" },
    });
  }

  static find(
    issuer: string,
    subject: string
  ): Promise<(WorkloadIdentity & { actor: Actor }) | null> {
    return prisma.workloadIdentity.findUnique({
      where: { issuer_subject: { issuer, subject } },
      include: { actor: true },
    });
  }

  static findById(id: string): Promise<WorkloadIdentity | null> {
    return prisma.workloadIdentity.findUnique({ where: { id } });
  }

  static listForActor(actorDid: string): Promise<WorkloadIdentity[]> {
    return prisma.workloadIdentity.findMany({
      where: { actorDid },
      orderBy: { createdAt: "asc" },
    });
  }

  /** Whether any workload may still act as this Actor. */
  static async isMapped(actorDid: string): Promise<boolean> {
    return (
      (await prisma.workloadIdentity.findFirst({
        where: { actorDid },
        select: { id: true },
      })) !== null
    );
  }

  /** Map a workload to an Actor, creating that Actor in the same transaction when `newActor` is given. */
  static async create(
    data: Prisma.WorkloadIdentityUncheckedCreateInput,
    newActor?: Prisma.ActorUncheckedCreateInput
  ): Promise<WorkloadIdentity> {
    return prisma.$transaction(async (tx) => {
      if (newActor) await tx.actor.create({ data: newActor });
      return tx.workloadIdentity.create({ data });
    });
  }

  static async delete(id: string): Promise<void> {
    await prisma.workloadIdentity.deleteMany({ where: { id } });
  }

  static async touch(id: string): Promise<void> {
    const now = new Date();
    await prisma.workloadIdentity.update({
      where: { id },
      data: { lastUsedAt: now, actor: { update: { lastSeen: now } } },
    });
  }
}

export class TokenAudienceDAO {
  static list(): Promise<TokenAudience[]> {
    return prisma.tokenAudience.findMany({ orderBy: { name: "asc" } });
  }

  static findByUrl(url: string): Promise<TokenAudience | null> {
    return prisma.tokenAudience.findUnique({ where: { url } });
  }

  static findById(id: string): Promise<TokenAudience | null> {
    return prisma.tokenAudience.findUnique({ where: { id } });
  }

  static create(data: Prisma.TokenAudienceCreateInput): Promise<TokenAudience> {
    return prisma.tokenAudience.create({ data });
  }

  static async delete(id: string): Promise<void> {
    await prisma.tokenAudience.delete({ where: { id } });
  }
}

export class TokenRecordDAO {
  /** False if this assertion was already used. The insert decides, so two at once cannot both win. */
  static async spend(id: string, expiresAt: Date): Promise<boolean> {
    try {
      await prisma.usedAssertion.create({ data: { id, expiresAt } });
      return true;
    } catch (err) {
      if (isDuplicate(err)) return false;
      throw err;
    }
  }

  static async recordIssued(
    data: Prisma.IssuedTokenCreateInput
  ): Promise<void> {
    await prisma.issuedToken.create({ data });
  }

  static async isSpent(id: string): Promise<boolean> {
    return (await prisma.usedAssertion.findUnique({ where: { id } })) !== null;
  }

  /** Most recent first. `subject` uses the index: give it with `certId`, which has none. */
  static listIssued(
    take: number,
    filter: { subject?: string; certId?: string } = {}
  ): Promise<IssuedToken[]> {
    return prisma.issuedToken.findMany({
      where: {
        subject: filter.subject,
        ...(filter.certId
          ? { certIds: { array_contains: [filter.certId] } }
          : {}),
      },
      orderBy: { issuedAt: "desc" },
      take,
    });
  }

  static async purge(now: Date, keepIssuedMs: number): Promise<void> {
    await prisma.usedAssertion.deleteMany({
      where: { expiresAt: { lt: now } },
    });
    await prisma.issuedToken.deleteMany({
      where: { expiresAt: { lt: new Date(now.getTime() - keepIssuedMs) } },
    });
  }
}
