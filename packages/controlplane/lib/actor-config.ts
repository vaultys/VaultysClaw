/**
 * Builds the `actor_config` payload pushed to a connected Actor
 * (docs/PROXY_ARCHITECTURE.md §12).
 *
 * The push is a *delivery mechanism*, not a trust path. Everything
 * authorization-bearing in the payload is a token this module signs, and the
 * recipient verifies it offline against the control plane's public key — so a
 * compromised or spoofed transport cannot change what an interception point
 * enforces. That is the structural correction to the superseded proxy
 * implementation, which wrote whatever arrived on its socket into a local
 * database and enforced it (§9).
 *
 * A consequence worth keeping in mind when reading this file: an interception
 * point provisioned entirely from local files behaves identically to one that
 * received a push, because both go through the same verification. The push saves
 * an operator a manual step; it does not confer any authority the files lacked.
 */
import type { Actor } from "@prisma/client";
import { issueHostGrant } from "@vaultysclaw/wag";
import { ActorDAO, ServerIdentityDAO } from "@/db";
import { actorThumbprint, effectiveCertificates } from "./oauth/rights";
import { getPublicKeys, getSigningKey } from "./oauth/signing-keys";
import { resolveTrustPolicy } from "./trust-policy";
import {
  parseProxyKindConfig,
  proxyKindConfigWarnings,
  type ProxyKindConfig,
} from "./proxy-kind";
import { PROXY_RULESET_VERSION, signProxyRuleSet } from "./proxy-rules";
import { signCert } from "@vaultysclaw/policy";
import {
  harnessKindConfigWarnings,
  parseHarnessKindConfig,
  type HarnessKindConfig,
} from "./harness-kind";
import type { ActorConfigPayload } from "./protocol";

export interface ActorConfigResult {
  payload: ActorConfigPayload;
  /** The certificate the grant carries, for an enforcing kind that has one. */
  certId?: string;
  /** Non-fatal problems an admin needs to see, such as a host that holds no right. */
  warnings: string[];
}

/**
 * Build the `actor_config` payload for an Actor.
 *
 * Returns null only when the Actor does not exist.
 *
 * Every kind gets a payload, because the `trust` block is meaningful to all of them: a client that
 * re-checks its certificate status needs to know the fail mode in force for it and how stale a
 * stapled status may be (docs/CUSTOM_CAPABILITIES.md Phase 3). Before that, this message was
 * proxy-only and the `trust.stapleTtlSeconds` an admin edits under Settings reached nothing at all.
 *
 * The `trust` block is resolved *for this Actor*, not copied from the org: `lib/trust-policy.ts`
 * takes the Actor's workspace overrides where they exist and the org-wide settings everywhere else.
 * The wire format is unchanged by that — the recipient has always received an already-resolved
 * pair and has no vocabulary for workspaces.
 *
 * Only the two **enforcing** kinds — `proxy` and `harness` — get a
 * `kindConfig`/`ruleSetToken`/`grantToken`. Those are offline enforcement inputs and mean nothing to
 * a kind that only reports.
 */
export async function buildActorConfig(did: string): Promise<ActorConfigResult | null> {
  const actor = await ActorDAO.findByDid(did);
  if (!actor) return null;

  const warnings: string[] = [];

  if (actor.kind === "harness") {
    return buildHarnessConfig(actor, warnings);
  }

  if (actor.kind !== "proxy") {
    return {
      payload: {
        kindConfig: {},
        // Signed for shape consistency even though it carries nothing: a
        // recipient should never have to special-case "this kind sends no
        // token" against "this deployment cannot sign", which look identical
        // from the other end.
        kindConfigToken: await signKindConfig({}),
        // A non-proxy client already holds its own certificate from `cert_issued`; it doesn't need
        // a second copy to know what it was granted, and it doesn't enforce on anyone else's
        // behalf, so there is nothing for a grant token to authorize here.
        grantToken: null,
        ruleSetToken: null,
        trust: await resolveInheritedTrust(actor.workspaceId),
      },
      warnings,
    };
  }

  let kindConfig: ProxyKindConfig;
  try {
    kindConfig = parseProxyKindConfig(actor.kindConfig);
  } catch (err) {
    // A malformed stored config must not silently become an empty one: that
    // would drop every deny rule the admin wrote. Refuse to build a payload.
    throw new Error(
      `actor-config: ${did}'s kindConfig is invalid and cannot be pushed: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  const grant = await issueGrant(actor, warnings);
  const ruleSetToken = await signRuleSet(kindConfig);
  const trust = await resolveTrust(kindConfig, actor.workspaceId);

  // Config-shaped warnings come from one place — `proxyKindConfigWarnings` — so
  // this function and the admin panel cannot drift into two differently-worded
  // versions of the same problem. (They did: the panel rendered both, which read
  // as two distinct issues.) What is added here is only what a stored config
  // cannot reveal by itself, i.e. the certificate state above.
  warnings.push(...proxyKindConfigWarnings(kindConfig));

  return {
    payload: {
      kindConfig,
      kindConfigToken: await signKindConfig(kindConfig),
      grantToken: grant.token,
      ruleSetToken,
      trust,
    },
    certId: grant.certId,
    warnings,
  };
}

/**
 * Sign a kindConfig so a recipient can act on it in either direction.
 *
 * Same envelope as the grant and the rule set — `signCert` over the object, verified offline
 * against the pinned anchor. Nothing about the content changes; what changes is that the recipient
 * can tell an admin's decision from anyone else's, which is the whole difference between a
 * configuration channel and a suggestion channel.
 */
async function signKindConfig(kindConfig: unknown): Promise<string> {
  const vid = await ServerIdentityDAO.getServerVaultysId();
  return signCert(vid, kindConfig as Record<string, unknown>);
}

/**
 * The `harness` half of buildActorConfig (docs/HARNESS_SUPERVISOR.md §8 phase 5).
 *
 * Structurally the proxy's twin, and separate rather than parameterised: the two
 * kinds share the shape of their payload and nothing else about their meaning,
 * and one function branching on kind throughout would read as though they were
 * variations of a single thing. They are two interception points that happen to
 * be provisioned the same way.
 */
async function buildHarnessConfig(actor: Actor, warnings: string[]): Promise<ActorConfigResult> {
  let kindConfig: HarnessKindConfig;
  try {
    kindConfig = parseHarnessKindConfig(actor.kindConfig);
  } catch (err) {
    // Same refusal as the proxy's, for the same reason: a malformed stored
    // config silently becoming the default would drop every deny rule the admin
    // wrote *and* replace `explicit` with `observe`, turning enforcement off
    // through a parse error nobody sees.
    throw new Error(
      `actor-config: ${actor.did}'s kindConfig is invalid and cannot be pushed: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  const grant = await issueGrant(actor, warnings);
  const ruleSetToken = await signHarnessRuleSet(kindConfig);
  warnings.push(...harnessKindConfigWarnings(kindConfig));

  return {
    payload: {
      kindConfig,
      kindConfigToken: await signKindConfig(kindConfig),
      grantToken: grant.token,
      ruleSetToken,
      // The harness's own maxStatusAgeSeconds is authoritative for it, exactly as
      // the proxy's is for the proxy: an offline decider cannot perform the live
      // query `trust.stapleTtlSeconds` describes, so the value is translated at
      // the push rather than copied.
      trust: await resolveTrustFrom(kindConfig.maxStatusAgeSeconds, actor.workspaceId),
    },
    certId: grant.certId,
    warnings,
  };
}

/** Sign the resource-rule set from a harness config, or null when there are no rules. */
async function signHarnessRuleSet(config: HarnessKindConfig): Promise<string | null> {
  if (config.resourceRules.length === 0) return null;

  const vid = await ServerIdentityDAO.getServerVaultysId();
  return signProxyRuleSet(vid, {
    version: PROXY_RULESET_VERSION,
    // No host rules: a supervisor sees resource URIs and never a destination, so
    // a host rule pushed here could not match anything and would read as
    // protection that is not there.
    rules: [],
    resourceRules: config.resourceRules,
    issuedAt: Date.now(),
  });
}

/**
 * What an enforcing Actor may do, as a host grant (docs/WAG_TOKENS.md §6.4).
 *
 * Only its newest effective certificate, not all of them: an interception point's authority is one
 * grant, which an admin narrows by issuing another. If the newest has nothing left, neither does the
 * host; falling back to an older one could give back more than was taken away.
 *
 * Never null: a host with no right is told so, which is how a revocation reaches it.
 */
async function issueGrant(actor: Actor, warnings: string[]): Promise<{ token: string; certId?: string }> {
  // Before reading, so that of two pushes the later-stamped one knows at least as much.
  const now = Date.now();
  const [certificates, controlPlane, key, keys] = await Promise.all([
    effectiveCertificates(actor, now),
    ServerIdentityDAO.getServerVaultysId(),
    getSigningKey(),
    getPublicKeys(),
  ]);
  const newest = certificates.find((c) => c.status === "active");
  const { token, grants } = await issueHostGrant({
    controlPlane,
    subject: actor.did,
    key,
    keys,
    vid: actorThumbprint(actor) ?? undefined,
    certificates: newest ? [newest] : [],
    now,
  });
  if (!newest) {
    warnings.push(
      "This Actor holds no active certificate, so it refuses every governed request. Issue one before relying on it."
    );
  } else if (grants.length === 0) {
    warnings.push(
      `The newest certificate (${newest.id}) grants nothing any more: its capabilities were deleted from the registry. ` +
        "Every governed request is refused. Re-add the capability, or issue another certificate."
    );
  }
  return { token, certId: grants[0]?.cert_id };
}

/** Sign the rule set from the stored config, or null when there are no rules. */
async function signRuleSet(config: ProxyKindConfig): Promise<string | null> {
  if (config.rules.length === 0) return null;

  const vid = await ServerIdentityDAO.getServerVaultysId();
  return signProxyRuleSet(vid, {
    version: PROXY_RULESET_VERSION,
    rules: config.rules,
    // The recipient measures nothing from this — it exists so an admin reading a
    // spooled decision can tell which generation of the rule set produced it.
    issuedAt: Date.now(),
  });
}

/**
 * Resolve the trust block, translating settings rather than copying them.
 *
 * `failMode` maps cleanly: `closed` → `failClosed: true`. Which `failMode` applies is
 * `lib/trust-policy.ts`'s call — the Actor's workspace overrides the org-wide value when it sets
 * one, and inherits it otherwise.
 *
 * The staple TTL does **not** map *for this kind*, and this is the one place that
 * mismatch is handled — see `resolveInheritedTrust` below for every other kind, where it does map.
 * Its 0 means "force a live status query every time"
 * (`CERTIFICATE_WEB_OF_TRUST.md` §5.2) — the strictest option — and an
 * interception point deciding offline cannot query anything. Inheriting the
 * number would either hand the loosest behaviour to the admin who asked for the
 * strictest, or make every proxy deny everything by default. So the proxy's own
 * `maxStatusAgeSeconds` is authoritative for this kind, and neither the org-wide nor the
 * workspace staple TTL is consulted here (they are, for other kinds).
 */
async function resolveTrust(
  config: ProxyKindConfig,
  workspaceId: string | null
): Promise<ActorConfigPayload["trust"]> {
  return resolveTrustFrom(config.maxStatusAgeSeconds, workspaceId);
}

/**
 * The trust block for an interception point that decides offline, from its own
 * configured staleness bound.
 *
 * Shared by both enforcing kinds because the reasoning is identical and must not
 * drift: an offline decider cannot perform the live query `stapleTtlSeconds: 0`
 * describes, so its own number is authoritative and is translated at the push
 * rather than copied from the resolved policy. `failClosed` still comes from that policy,
 * so a workspace can put its interception points into fail-open without touching their configs.
 */
async function resolveTrustFrom(
  maxStatusAgeSeconds: number,
  workspaceId: string | null
): Promise<ActorConfigPayload["trust"]> {
  return {
    failClosed: (await resolveTrustPolicy(workspaceId)).failClosed,
    maxStatusAgeSeconds,
  };
}

/**
 * The trust block for every kind that is **not** an interception point.
 *
 * Here the staple TTL maps directly, and its 0 keeps its strict meaning:
 * "force a live status query every time" is something an online client genuinely can do, unlike an
 * interception point deciding offline (which is the whole reason the proxy kind carries its own
 * number instead — see `resolveTrust` above). A negative value stays unbounded, and has to be
 * written explicitly to mean that, so it can never be reached by omission.
 *
 * Both halves come from `lib/trust-policy.ts`: the Actor's workspace first, falling back field by
 * field to the org-wide `Setting` an admin edits under Settings.
 */
async function resolveInheritedTrust(
  workspaceId: string | null
): Promise<ActorConfigPayload["trust"]> {
  const policy = await resolveTrustPolicy(workspaceId);
  return {
    failClosed: policy.failClosed,
    maxStatusAgeSeconds: policy.stapleTtlSeconds,
  };
}
