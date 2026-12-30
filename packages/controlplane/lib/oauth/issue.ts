/** Issuing WAGs and access tokens. Who is asking has been settled by the caller. */
import type { Actor } from "@prisma/client";
import {
  issueAccessToken,
  MAX_WAG_LIFETIME,
  selectGrants,
  signWag,
  type Assurance,
} from "@vaultysclaw/wag";
import {
  ActorDAO,
  CustomCapabilityDAO,
  TokenAudienceDAO,
  TokenRecordDAO,
} from "@/db";
import { categoryForKind } from "@/lib/actor-kinds";
import { getKillSwitchState, suppressionForActor } from "@/lib/kill-switch";
import { resolveTrustPolicy } from "@/lib/trust-policy";
import { getOAuthConfig } from "./config";
import { OAuthError } from "./errors";
import {
  actorThumbprint,
  effectiveCertificates,
  tokenLifetime,
} from "./rights";
import { getSigningKey } from "./signing-keys";

/** RFC 6749 §5.1. */
export interface TokenResponse {
  access_token: string;
  /** "VaultysID" is ours: a client that does not know it must not use the token (RFC 6749 §7.1). */
  token_type: "Bearer" | "DPoP" | "VaultysID";
  expires_in: number;
  scope?: string;
}

/** How long we remember having issued a token. At a six-second lifetime the rows add up. */
const KEEP_ISSUED_MS = 24 * 60 * 60_000;
const PURGE_EVERY_MS = 60_000;
let purgedAt = 0;

function purgeSometimes(now: number): void {
  if (now - purgedAt < PURGE_EVERY_MS) return;
  purgedAt = now;
  void TokenRecordDAO.purge(new Date(now), KEEP_ISSUED_MS).catch(() => {});
}

export const parseScope = (scope: string | null | undefined): string[] =>
  (scope ?? "").split(" ").filter(Boolean);

/**
 * The capabilities a token is limited to, or undefined for no limit. Both the grant and the request can
 * only narrow, so both apply. Never returns an empty list, which downstream would mean "no limit".
 */
export function narrowScope(
  granted: readonly string[],
  requested: readonly string[]
): string[] | undefined {
  if (granted.length === 0)
    return requested.length ? [...requested] : undefined;
  if (requested.length === 0) return [...granted];
  const both = requested.filter((s) => granted.includes(s));
  if (both.length === 0) {
    throw new OAuthError(
      "invalid_scope",
      "The requested scope exceeds the grant",
      "scope_exceeds_grant"
    );
  }
  return both;
}

export async function findResource(url: string | null | undefined) {
  const resource = url ? await TokenAudienceDAO.findByUrl(url) : null;
  if (resource?.kind !== "resource") {
    throw new OAuthError(
      "invalid_target",
      url
        ? "Unknown resource. The service's administrator must register it."
        : "The resource parameter is required",
      "unknown_resource"
    );
  }
  return resource;
}

export async function issueTokenFor(input: {
  actor: Actor;
  resource: { url: string; introspectSecretHash: string | null };
  assurance: Assurance;
  confirmation?: { vid: string } | { jkt: string };
  requested?: readonly string[];
}): Promise<TokenResponse> {
  const { actor, resource, assurance, confirmation } = input;
  const now = Date.now();
  const policy = await resolveTrustPolicy(actor.workspaceId);
  const lifetimeSeconds = tokenLifetime(
    policy.stapleTtlSeconds,
    resource.introspectSecretHash !== null
  );
  if (lifetimeSeconds === null) {
    throw new OAuthError(
      "invalid_target",
      "This resource must check tokens live. Its administrator must enable introspection.",
      "live_check_required"
    );
  }
  const issued = await issueAccessToken({
    issuer: getOAuthConfig().issuer,
    subject: actor.did,
    audience: resource.url,
    key: await getSigningKey(),
    assurance,
    confirmation,
    certificates: await effectiveCertificates(actor, now),
    requiresVerified: new Set(await CustomCapabilityDAO.listRequiresVerified()),
    requested: input.requested,
    workspace: actor.workspaceId ?? undefined,
    lifetimeSeconds,
    now,
  });
  await TokenRecordDAO.recordIssued({
    jti: issued.jti,
    subject: actor.did,
    audience: resource.url,
    assurance,
    certIds: issued.grants.map((g) => g.cert_id),
    issuedAt: new Date(now),
    expiresAt: new Date(now + issued.expiresIn * 1000),
  });
  purgeSometimes(now);
  return {
    access_token: issued.token,
    token_type: !confirmation
      ? "Bearer"
      : "jkt" in confirmation
        ? "DPoP"
        : "VaultysID",
    expires_in: issued.expiresIn,
    ...(issued.scope ? { scope: issued.scope } : {}),
  };
}

/** Sign a WAG for one of our agents, for our own token endpoint or a registered authorization server. */
async function signGrant(
  actor: Actor,
  /** The thumbprint the grant is bound to. Null: nobody proved a VaultysID, so it is only vouched for. */
  vid: string | null,
  request: { audience?: string; scope?: string }
): Promise<{ assertion: string; expiresIn: number }> {
  const config = getOAuthConfig();
  const audience = request.audience || config.issuer;
  if (
    audience !== config.issuer &&
    (await TokenAudienceDAO.findByUrl(audience))?.kind !==
      "authorization_server"
  ) {
    throw new OAuthError(
      "invalid_target",
      "Unknown audience. An administrator must register it.",
      "unknown_audience"
    );
  }
  // A WAG is for a workload acting for itself: never for a human, nor for another platform's agent.
  if (categoryForKind(actor.kind) === "human" || actor.kind === "external")
    throw notEligible();

  const now = Date.now();
  const usable =
    !suppressionForActor(actor, await getKillSwitchState()) &&
    selectGrants(await effectiveCertificates(actor, now), {
      assurance: vid ? "verified" : "vouched",
      requiresVerified: new Set(
        await CustomCapabilityDAO.listRequiresVerified()
      ),
      now,
    }).length > 0;
  if (!usable)
    throw new OAuthError(
      "invalid_grant",
      "This Actor holds no usable permission",
      "no_rights"
    );

  const assertion = await signWag({
    issuer: config.issuer,
    allowLoopbackHttp: config.allowLoopbackHttp,
    subject: actor.did,
    audience,
    key: await getSigningKey(),
    vid: vid ?? undefined,
    scope: parseScope(request.scope),
    nickname: actor.name,
    now,
  });
  return { assertion, expiresIn: MAX_WAG_LIFETIME };
}

const notEligible = () =>
  new OAuthError(
    "invalid_grant",
    "This Actor cannot receive a grant",
    "not_eligible"
  );

/** For an agent connected here. `did` must come from its authenticated connection. */
export async function issueWagFor(
  did: string,
  request: { audience?: string; scope?: string }
): Promise<{ assertion: string; expiresIn: number }> {
  const actor = await ActorDAO.findByDid(did);
  const vid = actor && actorThumbprint(actor);
  if (!actor || !vid) throw notEligible();
  return signGrant(actor, vid, request);
}

/**
 * For a workload another system identified. Not bound to a VaultysID even if the Actor has one, since
 * nobody proved it: the grant carries no `cnf.vid`, and so never yields more than `vouched`.
 */
export const issueWorkloadWag = (
  actor: Actor,
  request: { audience?: string; scope?: string }
) => signGrant(actor, null, request);

/** A token for a signed-in human (docs/WAG_TOKENS.md §6.3). Bound to their VaultysID: useless without it. */
export async function issueHumanToken(
  did: string,
  request: { resource?: string; scope?: string }
): Promise<TokenResponse> {
  const resource = await findResource(request.resource);
  const actor = await ActorDAO.findByDid(did);
  const vid = actor && actorThumbprint(actor);
  if (!actor || !vid || categoryForKind(actor.kind) !== "human") {
    throw new OAuthError(
      "invalid_grant",
      "This identity cannot receive a token",
      "not_eligible"
    );
  }
  return issueTokenFor({
    actor,
    resource,
    assurance: "verified",
    confirmation: { vid },
    requested: narrowScope([], parseScope(request.scope)),
  });
}
