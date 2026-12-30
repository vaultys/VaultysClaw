import {
  GRANT_DETAIL_TYPE,
  JWT_BEARER_GRANT_TYPE,
  TOKEN_ALG,
  TOKEN_EXCHANGE_GRANT_TYPE,
  WAG_GRANT_PROFILE,
} from "@vaultysclaw/wag";
import { ServerIdentityDAO } from "@/db";
import { getOAuthConfig } from "./config";

/** RFC 8414, for clients of our authorization server. */
export async function authorizationServerMetadata(): Promise<
  Record<string, unknown>
> {
  const config = getOAuthConfig();
  return {
    issuer: config.issuer,
    token_endpoint: config.tokenEndpoint,
    jwks_uri: config.jwksUri,
    introspection_endpoint: config.introspectionEndpoint,
    introspection_endpoint_auth_methods_supported: ["client_secret_basic"],
    // Required by the RFC. We have no authorization endpoint, hence no response type.
    response_types_supported: [],
    grant_types_supported: [JWT_BEARER_GRANT_TYPE, TOKEN_EXCHANGE_GRANT_TYPE],
    authorization_grant_profiles_supported: [WAG_GRANT_PROFILE],
    token_endpoint_auth_methods_supported: ["none"],
    authorization_details_types_supported: [GRANT_DETAIL_TYPE],
    dpop_signing_alg_values_supported: [TOKEN_ALG],
    vaultysid_challenge_endpoint: config.challengeEndpoint,
    vaultysid_did: (await ServerIdentityDAO.getServerVaultysId()).did,
  };
}

/** The form platforms such as Anthropic's read to find an issuer's keys. We issue no ID tokens. */
export function issuerMetadata(): Record<string, unknown> {
  const config = getOAuthConfig();
  return {
    issuer: config.issuer,
    jwks_uri: config.jwksUri,
    response_types_supported: [],
    subject_types_supported: ["public"],
    id_token_signing_alg_values_supported: [TOKEN_ALG],
  };
}
