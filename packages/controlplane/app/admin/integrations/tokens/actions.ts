"use server";

import { randomUUID } from "crypto";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { Prisma } from "@prisma/client";
import {
  ActorDAO,
  AuditLogDAO,
  ExternalIdentityDAO,
  TokenAudienceDAO,
  TrustedIssuerDAO,
  WorkloadIdentityDAO,
} from "@/db";
import { categoryForKind } from "@/lib/actor-kinds";
import { encodeDidParam } from "@/lib/actor-route";
import { recordEvent } from "@/lib/audit";
import { grantableCapabilitiesForKind } from "@/lib/capabilities";
import {
  readAudience,
  readIssuerIdentity,
  readIssuerSettings,
  readWorkload,
} from "@/lib/oauth/admin-input";
import { claudeIdentity } from "@/lib/oauth/claude";
import { getOAuthConfig } from "@/lib/oauth/config";
import { inspectToken, type Inspection } from "@/lib/oauth/inspect";
import { newIntrospectSecret } from "@/lib/oauth/introspect";
import { discoverKeys, forgetIssuerKeys } from "@/lib/oauth/issuer-keys";
import { replaceSigningKeys, rotateSigningKey } from "@/lib/oauth/signing-keys";
import { requireAdmin } from "@/lib/require-admin";
import {
  buildAdminUrl,
  diffFields,
  trustedIssuerPayload,
  type PerformedBy,
} from "@/lib/webhook-payloads";

/**
 * Server Actions for tokens (docs/WAG_TOKENS.md §7, §8).
 *
 * They return their error instead of throwing it: a production build hides the message of a thrown one.
 */
export type TokenActionState = {
  error?: string;
  secret?: string;
  serviceId?: string;
} | null;

const ISSUERS = "/admin/integrations?tab=issuers";
const SERVICES = "/admin/integrations?tab=services";
const issuerPage = (id: string) => `/admin/integrations/tokens/issuers/${id}`;

const message = (err: unknown) =>
  err instanceof Error ? err.message : "Something went wrong";

function ownConfig() {
  try {
    return getOAuthConfig();
  } catch {
    return null;
  }
}

/** For the audit log only: none of these is an event of the webhook catalog. */
async function audit(
  performedBy: PerformedBy,
  action: string,
  details: Record<string, unknown>,
  targetId?: string
) {
  await AuditLogDAO.create({
    eventType: "tokens.config_updated",
    actorDid: performedBy.did,
    actorName: performedBy.name,
    targetType: "tokens",
    targetId: targetId ?? null,
    details: { action, ...details },
  });
}

export async function trustIssuerAction(
  _: TokenActionState,
  form: FormData
): Promise<TokenActionState> {
  const performedBy = await requireAdmin();
  let id: string;
  try {
    const settings = readIssuerSettings(
      form,
      await grantableCapabilitiesForKind("external")
    );
    const identity = readIssuerIdentity(
      form,
      ownConfig()?.issuer ?? null,
      await TrustedIssuerDAO.list()
    );
    if (!settings.staticJwks) {
      // A wrong address would otherwise only show when the first agent is refused.
      await discoverKeys(identity.issuer).catch((err) => {
        throw new Error(`Could not read this issuer's keys: ${message(err)}`);
      });
    }
    const { staticJwks, ...rest } = settings;
    const row = await TrustedIssuerDAO.create({
      ...rest,
      ...identity,
      ...(staticJwks
        ? { staticJwks: staticJwks as unknown as Prisma.InputJsonValue }
        : {}),
      createdBy: performedBy.did,
    });
    id = row.id;
    forgetIssuerKeys(row.issuer);
    await recordEvent({
      eventType: "issuer.trusted",
      payload: {
        ...trustedIssuerPayload(row),
        performedBy,
        adminUrl: buildAdminUrl(issuerPage(id)),
      },
      performedBy,
      targetType: "trusted_issuer",
      targetId: id,
    });
  } catch (err) {
    return { error: message(err) };
  }
  revalidatePath("/admin/integrations");
  redirect(issuerPage(id));
}

/** Trust one Claude organization: the same as any platform, with what identifies it worked out from its URL. */
export async function trustClaudeAction(
  state: TokenActionState,
  form: FormData
): Promise<TokenActionState> {
  await requireAdmin();
  try {
    const identity = claudeIdentity(
      String(form.get("issuer") ?? ""),
      String(form.get("claudeWorkspace") ?? "")
    );
    for (const [name, value] of Object.entries(identity)) form.set(name, value);
  } catch (err) {
    return { error: message(err) };
  }
  return trustIssuerAction(state, form);
}

export type InspectState = { error?: string; result?: Inspection } | null;

/** Read-only. The token must not reach a log, the audit trail or a URL: it may still be usable. */
export async function inspectTokenAction(
  _: InspectState,
  form: FormData
): Promise<InspectState> {
  await requireAdmin();
  const token = String(form.get("token") ?? "");
  if (!token.trim()) return { error: "Paste a token first" };
  try {
    return { result: await inspectToken(token) };
  } catch (err) {
    return { error: message(err) };
  }
}

export async function updateIssuerAction(
  _: TokenActionState,
  form: FormData
): Promise<TokenActionState> {
  const performedBy = await requireAdmin();
  const id = String(form.get("id") ?? "");
  try {
    const before = await TrustedIssuerDAO.findById(id);
    if (!before) return { error: "This platform is no longer registered" };
    const { staticJwks, ...settings } = readIssuerSettings(
      form,
      await grantableCapabilitiesForKind("external")
    );
    if (!staticJwks && before.staticJwks) await discoverKeys(before.issuer);
    const after = await TrustedIssuerDAO.update(id, {
      ...settings,
      staticJwks: staticJwks
        ? (staticJwks as unknown as Prisma.InputJsonValue)
        : Prisma.DbNull,
      isActive: form.get("isActive") === "on",
    });
    forgetIssuerKeys(after.issuer);
    const changes = diffFields(before, after, [
      "name",
      "defaultCapabilities",
      "workspaceId",
      "maxAgents",
      "isActive",
    ]);
    if (
      JSON.stringify(before.staticJwks) !== JSON.stringify(after.staticJwks)
    ) {
      changes.push({ field: "keys", from: null, to: "changed" });
    }
    await audit(
      performedBy,
      "issuer_updated",
      { ...trustedIssuerPayload(after), changes },
      id
    );
  } catch (err) {
    return { error: message(err) };
  }
  revalidatePath("/admin/integrations");
  redirect(ISSUERS);
}

export async function removeIssuerAction(
  _: TokenActionState,
  form: FormData
): Promise<TokenActionState> {
  const performedBy = await requireAdmin();
  const row = await TrustedIssuerDAO.findById(String(form.get("id") ?? ""));
  if (!row) return { error: "This platform is no longer registered" };
  if (String(form.get("confirmName") ?? "").trim() !== row.name) {
    return { error: `Type the platform's name (${row.name}) to confirm` };
  }
  await TrustedIssuerDAO.delete(row.id);
  forgetIssuerKeys(row.issuer);
  await recordEvent({
    eventType: "issuer.removed",
    payload: {
      ...trustedIssuerPayload(row),
      performedBy,
      adminUrl: buildAdminUrl(ISSUERS),
    },
    performedBy,
    targetType: "trusted_issuer",
    targetId: row.id,
  });
  revalidatePath("/admin/integrations");
  redirect(ISSUERS);
}

/** Let a deleted agent in again, as a new one, with its platform's default capabilities. */
export async function allowAgentAgainAction(form: FormData): Promise<void> {
  const performedBy = await requireAdmin();
  const id = String(form.get("identityId") ?? "");
  if (await ExternalIdentityDAO.forget(id))
    await audit(performedBy, "external_agent_allowed_again", { did: id }, id);
  revalidatePath("/admin/integrations/tokens/issuers/[id]", "page");
}

/** Let a Kubernetes, GitHub Actions or other workload act as an Actor (docs/WAG_TOKENS.md §7.3). */
export async function mapWorkloadAction(
  _: TokenActionState,
  form: FormData
): Promise<TokenActionState> {
  const performedBy = await requireAdmin();
  let next = ISSUERS;
  try {
    const { issuer, subject, staticJwks, actorDid, newActorName } =
      readWorkload(form, ownConfig()?.issuer ?? null);
    if (await WorkloadIdentityDAO.find(issuer, subject))
      return { error: "This workload is already mapped" };
    if (actorDid) {
      const actor = await ActorDAO.findByDid(actorDid);
      if (
        !actor ||
        categoryForKind(actor.kind) === "human" ||
        actor.kind === "external"
      )
        return { error: "This Actor cannot stand for a workload" };
    }
    if (!staticJwks) {
      // A wrong address would otherwise only show when the first token is refused.
      await discoverKeys(issuer).catch((err) => {
        throw new Error(
          `Could not read this issuer's keys: ${message(err)}. If it is not on the public internet, paste its keys.`
        );
      });
    }
    const did = actorDid ?? `urn:uuid:${randomUUID()}`;
    const row = await WorkloadIdentityDAO.create(
      {
        issuer,
        subject,
        actorDid: did,
        createdBy: performedBy.did,
        ...(staticJwks
          ? { staticJwks: staticJwks as unknown as Prisma.InputJsonValue }
          : {}),
      },
      newActorName ? { did, name: newActorName, kind: "workload" } : undefined
    );
    forgetIssuerKeys(issuer);
    await audit(
      performedBy,
      "workload_mapped",
      { issuer, subject, actorDid: did, newActor: Boolean(newActorName) },
      row.id
    );
    // A new Actor holds nothing yet: its page is where to grant something.
    if (newActorName) next = `/admin/actors/${encodeDidParam(did)}`;
  } catch (err) {
    return { error: message(err) };
  }
  revalidatePath("/admin/integrations");
  redirect(next);
}

export async function unmapWorkloadAction(form: FormData): Promise<void> {
  const performedBy = await requireAdmin();
  const row = await WorkloadIdentityDAO.findById(String(form.get("id") ?? ""));
  if (!row) return;
  await WorkloadIdentityDAO.delete(row.id);
  await audit(
    performedBy,
    "workload_unmapped",
    { issuer: row.issuer, subject: row.subject, actorDid: row.actorDid },
    row.id
  );
  revalidatePath("/admin/integrations");
}

export async function addServiceAction(
  _: TokenActionState,
  form: FormData
): Promise<TokenActionState> {
  const performedBy = await requireAdmin();
  try {
    const { introspection, ...service } = readAudience(form, ownConfig());
    if (await TokenAudienceDAO.findByUrl(service.url))
      return { error: "This URL is already registered" };
    const credentials = introspection ? newIntrospectSecret() : null;
    const row = await TokenAudienceDAO.create({
      ...service,
      introspectSecretHash: credentials?.hash ?? null,
      createdBy: performedBy.did,
    });
    await audit(
      performedBy,
      "service_added",
      { ...service, introspection },
      row.id
    );
    revalidatePath("/admin/integrations");
    if (credentials) return { secret: credentials.secret, serviceId: row.id };
  } catch (err) {
    return { error: message(err) };
  }
  redirect(SERVICES);
}

export async function removeServiceAction(form: FormData): Promise<void> {
  const performedBy = await requireAdmin();
  const row = await TokenAudienceDAO.findById(String(form.get("id") ?? ""));
  if (!row) return;
  await TokenAudienceDAO.delete(row.id);
  await audit(
    performedBy,
    "service_removed",
    { name: row.name, url: row.url, kind: row.kind },
    row.id
  );
  revalidatePath("/admin/integrations");
}

export async function rotateKeyAction(): Promise<TokenActionState> {
  const performedBy = await requireAdmin();
  try {
    const { kid, activeFrom } = await rotateSigningKey(performedBy.did);
    await audit(
      performedBy,
      "signing_key_rotated",
      { kid, activeFrom: activeFrom.toISOString() },
      kid
    );
  } catch (err) {
    return { error: message(err) };
  }
  revalidatePath("/admin/integrations");
  return null;
}

export async function replaceKeysAction(
  _: TokenActionState,
  form: FormData
): Promise<TokenActionState> {
  const performedBy = await requireAdmin();
  if (String(form.get("confirm") ?? "").trim() !== "replace")
    return { error: 'Type "replace" to confirm' };
  const { kid } = await replaceSigningKeys(performedBy.did);
  await audit(performedBy, "signing_keys_replaced", { kid }, kid);
  revalidatePath("/admin/integrations");
  return null;
}
