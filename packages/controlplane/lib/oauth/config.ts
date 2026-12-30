/** This deployment as an issuer and an authorization server (docs/WAG_TOKENS.md §8). */
import { assertIssuerUrl } from "@vaultysclaw/wag";
import { OAuthError } from "./errors";

export interface OAuthConfig {
  issuer: string;
  /** Pass to `packages/wag` functions that check an issuer URL. */
  allowLoopbackHttp: boolean;
  tokenEndpoint: string;
  challengeEndpoint: string;
  introspectionEndpoint: string;
  jwksUri: string;
}

/**
 * The issuer is `APP_URL`, or `NEXTAUTH_URL`. It must be `https`; a local stack on plain HTTP has to say
 * so with `WAG_ALLOW_LOOPBACK_HTTP=1`, and even then only a loopback host is accepted.
 *
 * Throws when unusable, which turns tokens off and nothing else.
 */
export function getOAuthConfig(
  env: Record<string, string | undefined> = process.env
): OAuthConfig {
  const issuer = (env.APP_URL || env.NEXTAUTH_URL || "").replace(/\/+$/, "");
  const allowLoopbackHttp = env.WAG_ALLOW_LOOPBACK_HTTP === "1";
  try {
    assertIssuerUrl(issuer, { allowLoopbackHttp });
    // A path would move the well-known documents (RFC 8414 §3.1) to somewhere we do not serve them. The
    // comparison also refuses spellings, such as a capital letter, that others would normalise away.
    if (new URL(issuer).origin !== issuer) throw new Error("not a bare origin");
  } catch (err) {
    throw new OAuthError(
      "temporarily_unavailable",
      "Tokens are not configured on this server",
      `issuer_not_configured: ${err instanceof Error ? err.message : err}`
    );
  }
  return {
    issuer,
    allowLoopbackHttp,
    tokenEndpoint: `${issuer}/oauth/token`,
    challengeEndpoint: `${issuer}/oauth/vaultysid/challenge`,
    introspectionEndpoint: `${issuer}/oauth/introspect`,
    jwksUri: `${issuer}/.well-known/jwks.json`,
  };
}
