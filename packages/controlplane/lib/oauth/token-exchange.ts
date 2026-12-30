/**
 * Token exchange (RFC 8693, docs/WAG_TOKENS.md §7.3): the token Kubernetes, GitHub Actions or another
 * OpenID Connect issuer gave a workload goes in, a WAG naming the Actor it is mapped to comes out.
 */
import {
  claimedWorkload,
  ID_TOKEN_TYPE,
  JWT_TOKEN_TYPE,
  verifyWorkloadToken,
  WagError,
  WAG_TOKEN_TYPE,
  type WorkloadIdentityClaims,
} from "@vaultysclaw/wag";
import { WorkloadIdentityDAO } from "@/db";
import { getOAuthConfig } from "./config";
import { OAuthError, toOAuthError } from "./errors";
import { issueWorkloadWag } from "./issue";
import { getIssuerKeys } from "./issuer-keys";
import { logger, reportRefusal } from "./refusals";
import type { JsonFetcher } from "./safe-fetch";

const SEEN_EVERY_MS = 60_000;

/**
 * RFC 8693 §2.2.2 makes an unacceptable token `invalid_request`. As for a WAG, one text covers everything
 * that can fail before a signature has been checked, so nobody can list what is mapped here.
 */
const refused = (reason: string, description?: string) =>
  new OAuthError(
    "invalid_request",
    description ??
      "This token is not accepted here. An administrator must map its exact issuer and subject to an agent.",
    reason
  );

async function verify(
  token: string,
  ownIssuer: string,
  fetchJson?: JsonFetcher
) {
  const expected = claimedWorkload(token);
  const mapping = await WorkloadIdentityDAO.find(
    expected.issuer,
    expected.subject
  );
  if (!mapping) throw refused("unmapped_workload");
  const attempt = async (unknownKey: boolean) =>
    verifyWorkloadToken(token, {
      expected,
      keys: await getIssuerKeys(mapping, { unknownKey, fetchJson }),
      audience: ownIssuer,
    });
  try {
    await attempt(false).catch((err) => {
      // The issuer may have rotated its keys since we last looked.
      if (err instanceof WagError && err.code === "unknown_key")
        return attempt(true);
      throw err;
    });
  } catch (err) {
    if (err instanceof WagError) {
      if (err.code === "wrong_audience") {
        throw refused(
          err.code,
          `The token is for another service. Request one whose only audience is ${ownIssuer}.`
        );
      }
      if (err.code === "expired")
        throw refused(err.code, "The token has expired. Request a new one.");
      throw refused(err.code);
    }
    // Same answer as for an unmapped workload: an outage there must not reveal that we trust it.
    logger.warn({ err, issuer: expected.issuer }, "Issuer keys unavailable");
    throw refused("unknown_key");
  }
  return { mapping, workload: expected };
}

export async function exchangeWorkloadToken(
  form: ReadonlyMap<string, string>,
  options: { fetchJson?: JsonFetcher } = {}
): Promise<Record<string, unknown>> {
  let workload: WorkloadIdentityClaims | null = null;
  try {
    const config = getOAuthConfig();
    const token = form.get("subject_token");
    if (!token)
      throw new OAuthError("invalid_request", "subject_token is required");
    if (
      ![JWT_TOKEN_TYPE, ID_TOKEN_TYPE].includes(
        form.get("subject_token_type") ?? ""
      )
    ) {
      throw new OAuthError(
        "invalid_request",
        `subject_token_type must be ${JWT_TOKEN_TYPE} or ${ID_TOKEN_TYPE}`
      );
    }
    if (
      (form.get("requested_token_type") ?? WAG_TOKEN_TYPE) !== WAG_TOKEN_TYPE
    ) {
      throw new OAuthError(
        "invalid_request",
        `requested_token_type must be ${WAG_TOKEN_TYPE}`
      );
    }
    // Refused rather than ignored: the caller believes they mean something.
    if (form.has("actor_token"))
      throw new OAuthError(
        "invalid_request",
        "Acting on behalf of another is not supported"
      );
    if (form.has("resource")) {
      throw new OAuthError(
        "invalid_request",
        "Send resource when exchanging the grant for an access token, not here"
      );
    }

    const verified = await verify(token, config.issuer, options.fetchJson);
    workload = verified.workload;
    const { mapping } = verified;
    const { assertion, expiresIn } = await issueWorkloadWag(mapping.actor, {
      audience: form.get("audience"),
      scope: form.get("scope"),
    });
    if (Date.now() - (mapping.lastUsedAt?.getTime() ?? 0) >= SEEN_EVERY_MS)
      void WorkloadIdentityDAO.touch(mapping.id).catch(() => {});
    return {
      // RFC 8693 §2.2.1 names it so whatever the token is; "N_A" says it is not one to call an API with.
      access_token: assertion,
      issued_token_type: WAG_TOKEN_TYPE,
      token_type: "N_A",
      expires_in: expiresIn,
    };
  } catch (err) {
    const error =
      err instanceof WagError ? refused(err.code) : toOAuthError(err);
    if (error.code === "server_error")
      logger.error({ err }, "Token exchange failed");
    else
      logger.warn(
        { reason: error.reason, issuer: workload?.issuer },
        "Token exchange refused"
      );
    if (workload && error.code !== "server_error") {
      await reportRefusal({
        ...workload,
        resource: form.get("audience") ?? null,
        reason: error.reason,
      }).catch((e) => logger.error({ err: e }, "Could not record a refusal"));
    }
    throw error;
  }
}
