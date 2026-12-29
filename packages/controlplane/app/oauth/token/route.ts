import {
  JWT_BEARER_GRANT_TYPE,
  TOKEN_EXCHANGE_GRANT_TYPE,
  type PresentedProof,
} from "@vaultysclaw/wag";
import { OAuthError } from "@/lib/oauth/errors";
import { exchangeWag } from "@/lib/oauth/exchange";
import { answer, readBytes, readForm } from "@/lib/oauth/http";
import { finishSession } from "@/lib/oauth/srp-sessions";
import { exchangeWorkloadToken } from "@/lib/oauth/token-exchange";

export const dynamic = "force-dynamic";

/** The three VaultysID parameters go together: one alone is a client bug, not a grant without a proof. */
async function readProof(
  form: Map<string, string>
): Promise<PresentedProof | undefined> {
  const session = form.get("vaultysid_session");
  const challenge = form.get("vaultysid_challenge");
  const statement = form.get("vaultysid_proof");
  if (!session && !challenge && !statement) return undefined;
  if (!session || !challenge || !statement) {
    throw new OAuthError(
      "invalid_request",
      "vaultysid_session, vaultysid_challenge and vaultysid_proof must be sent together"
    );
  }
  return {
    ...(await finishSession(
      session,
      readBytes(challenge, "vaultysid_challenge")
    )),
    statement,
  };
}

/** The token endpoint (docs/WAG_TOKENS.md §5, §7). Open to anyone: the grant is the credential. */
export function POST(req: Request): Promise<Response> {
  return answer(async () => {
    const form = await readForm(req);
    const grantType = form.get("grant_type");
    if (!grantType)
      throw new OAuthError("invalid_request", "grant_type is required");
    if (grantType === TOKEN_EXCHANGE_GRANT_TYPE)
      return exchangeWorkloadToken(form);
    if (grantType !== JWT_BEARER_GRANT_TYPE) {
      throw new OAuthError(
        "unsupported_grant_type",
        `Only ${JWT_BEARER_GRANT_TYPE} and ${TOKEN_EXCHANGE_GRANT_TYPE} are supported`
      );
    }
    const assertion = form.get("assertion");
    if (!assertion)
      throw new OAuthError("invalid_request", "assertion is required");
    return exchangeWag({
      assertion,
      resource: form.get("resource"),
      scope: form.get("scope"),
      proof: await readProof(form),
    });
  });
}
