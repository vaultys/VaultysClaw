/** The authorization server: a Workload Authorization Grant in, an access token out. */
import type { Actor, TrustedIssuer } from "@prisma/client";
import {
  resolveAssurance,
  sha256Base64url,
  verifyWag,
  WagError,
  type IssuerRegistration,
  type PresentedProof,
  type WagClaims,
} from "@vaultysclaw/wag";
import {
  ActorDAO,
  TokenRecordDAO,
  TrustedIssuerDAO,
  WorkloadIdentityDAO,
} from "@/db";
import { categoryForKind } from "@/lib/actor-kinds";
import { getKillSwitchState, suppressionForActor } from "@/lib/kill-switch";
import { resolveExternalActor, tenantOf } from "./admission";
import { getOAuthConfig, type OAuthConfig } from "./config";
import { OAuthError, toOAuthError } from "./errors";
import {
  findResource,
  issueTokenFor,
  narrowScope,
  parseScope,
  type TokenResponse,
} from "./issue";
import { getIssuerKeys } from "./issuer-keys";
import { logger, reportRefusal } from "./refusals";
import { actorThumbprint } from "./rights";
import type { JsonFetcher } from "./safe-fetch";
import { getPublicKeys } from "./signing-keys";

export interface ExchangeInput {
  assertion: string;
  resource?: string | null;
  scope?: string | null;
  /** `holder` and `challenge` come from an exchange this server completed, never from the request. */
  proof?: PresentedProof;
}

/** `iss` before any check: only used to choose which registrations to load. */
function claimedIssuer(assertion: string): string | null {
  try {
    const claims = JSON.parse(
      Buffer.from(assertion.split(".")[1], "base64url").toString("utf8")
    );
    return typeof claims?.iss === "string" ? claims.iss : null;
  } catch {
    return null;
  }
}

/** Check a grant's signature and claims against every issuer accepted here. Spends and creates nothing. */
export async function verifyAssertion(
  assertion: string,
  config: OAuthConfig,
  { fetchJson, now }: { fetchJson?: JsonFetcher; now?: number } = {}
): Promise<{ claims: WagClaims; row: TrustedIssuer | null }> {
  const issuer = claimedIssuer(assertion);
  const audiences = [config.issuer, config.tokenEndpoint];

  // Ours alone, even if someone managed to register our own URL as a foreign issuer.
  if (issuer === config.issuer) {
    const registrations = [{ id: "self", issuer, keys: await getPublicKeys() }];
    return {
      claims: (await verifyWag(assertion, { registrations, audiences, now }))
        .claims,
      row: null,
    };
  }

  const rows = issuer
    ? (await TrustedIssuerDAO.listByIssuer(issuer)).filter((r) => r.isActive)
    : [];
  const attempt = async (unknownKey: boolean) => {
    const registrations: IssuerRegistration[] = await Promise.all(
      rows.map(async (r) => ({
        id: r.id,
        issuer: r.issuer,
        keys: await getIssuerKeys(r, { unknownKey, fetchJson }),
        ...(r.tenantClaimName
          ? {
              tenantClaim: {
                name: r.tenantClaimName,
                value: r.tenantClaimValue,
              },
            }
          : {}),
      }))
    );
    const { registration, claims } = await verifyWag(assertion, {
      registrations,
      audiences,
      now,
    });
    return { claims, row: rows.find((r) => r.id === registration.id)! };
  };
  try {
    return await attempt(false);
  } catch (err) {
    // The issuer may have rotated its keys since we last looked.
    if (err instanceof WagError && err.code === "unknown_key")
      return attempt(true);
    if (err instanceof WagError) throw err;
    // Same answer as for an unknown issuer: an outage there must not reveal that we trust it.
    logger.warn({ err, issuer }, "Issuer keys unavailable");
    throw new WagError("unknown_key", "Issuer keys unavailable");
  }
}

/** Under which a grant is remembered as used. */
export const assertionId = (
  claims: Pick<WagClaims, "issuer" | "jti">,
  row: TrustedIssuer | null
): string =>
  sha256Base64url(
    JSON.stringify([claims.issuer, row ? tenantOf(row) : "", claims.jti])
  );

/**
 * One of our own agents, checked against its row rather than believed. A grant of ours names a VaultysID
 * unless it came from `token-exchange.ts`, and then the mapping behind it must still exist.
 */
export async function resolveOwnActor(claims: WagClaims): Promise<Actor> {
  const actor = await ActorDAO.findByDid(claims.subject);
  if (
    !actor ||
    categoryForKind(actor.kind) === "human" ||
    !(claims.vid
      ? claims.vid === actorThumbprint(actor)
      : await WorkloadIdentityDAO.isMapped(actor.did))
  ) {
    throw new OAuthError(
      "invalid_grant",
      "This agent is not registered here",
      "unknown_agent"
    );
  }
  return actor;
}

export async function exchangeWag(
  input: ExchangeInput,
  options: { fetchJson?: JsonFetcher } = {}
): Promise<TokenResponse> {
  let verified: Awaited<ReturnType<typeof verifyAssertion>> | null = null;
  try {
    const config = getOAuthConfig();
    verified = await verifyAssertion(input.assertion, config, {
      fetchJson: options.fetchJson,
    });
    const { claims, row } = verified;
    const { assurance, vid, jkt } = resolveAssurance({
      assertion: input.assertion,
      claims,
      audience: config.issuer,
      proof: input.proof,
    });
    const resource = await findResource(input.resource);
    const requested = narrowScope(claims.scope, parseScope(input.scope));

    // Spent only once the holder is proven, so a thief cannot use a grant up either. And before anything
    // is created, so a replay creates nothing.
    const spent = await TokenRecordDAO.spend(
      assertionId(claims, row),
      new Date(claims.expiresAt * 1000 + 60_000)
    );
    if (!spent) {
      throw new OAuthError(
        "invalid_grant",
        "This grant was already used. The platform must issue a new one.",
        "replayed"
      );
    }

    const actor = row
      ? await resolveExternalActor(row, claims)
      : await resolveOwnActor(claims);
    if (suppressionForActor(actor, await getKillSwitchState())) {
      throw new OAuthError(
        "invalid_grant",
        "Suspended by the service's administrator",
        "suspended"
      );
    }
    return await issueTokenFor({
      actor,
      resource,
      assurance,
      confirmation: jkt ? { jkt } : vid ? { vid } : undefined,
      requested,
    });
  } catch (err) {
    const error = toOAuthError(err);
    if (error.code === "server_error")
      logger.error({ err }, "Token request failed");
    else
      logger.warn(
        { reason: error.reason, issuer: verified?.claims.issuer },
        "Token refused"
      );
    if (verified && error.code !== "server_error") {
      await reportRefusal({
        issuer: verified.claims.issuer,
        subject: verified.claims.subject,
        resource: input.resource ?? null,
        reason: error.reason,
      }).catch((e) => logger.error({ err: e }, "Could not record a refusal"));
    }
    throw error;
  }
}
