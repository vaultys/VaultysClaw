/** The draft revision this package implements. A new revision is a change to this package only. */
export const WAG_DRAFT = "draft-carleton-workload-authz-grant-02";

export const WAG_TYP = "oauth-wag+jwt";
export const ACCESS_TOKEN_TYP = "at+jwt";
export const DPOP_TYP = "dpop+jwt";

export const WAG_GRANT_PROFILE = "urn:ietf:params:oauth:grant-profile:wag";
export const WAG_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:wag";
export const JWT_BEARER_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:jwt-bearer";

/** RFC 8693, where another issuer's workload token becomes a WAG. */
export const TOKEN_EXCHANGE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:token-exchange";
export const JWT_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:jwt";
export const ID_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:id_token";

/** `authorization_details` type carrying one ledger certificate. */
export const GRANT_DETAIL_TYPE = "vaultysclaw_grant";

/**
 * The Challenger service name of the exchange run at the token endpoint. Distinct from `auth` and
 * `certificate` so that neither of those exchanges can be replayed as a proof for a WAG.
 */
export const WAG_CHALLENGE_SERVICE = "wag";

/** What we sign our own tokens with. */
export const TOKEN_ALG = "ES256";

/** Longest life of a WAG we issue, in seconds. */
export const MAX_WAG_LIFETIME = 45;
/** Longest life of a WAG we accept. The draft's own example uses 300. */
export const MAX_ACCEPTED_WAG_LIFETIME = 600;
/** Longest life of a workload token we accept. Kubernetes issues them for an hour, and up to a day. */
export const MAX_WORKLOAD_TOKEN_LIFETIME = 24 * 60 * 60;
/** Longest life of an access token, in seconds. */
export const MAX_ACCESS_TOKEN_LIFETIME = 300;
/**
 * Life of a host's grant, in seconds. Not what bounds a revoked host: its own staleness setting does.
 * This only ends a grant nobody has renewed for a year.
 */
export const HOST_GRANT_LIFETIME = 365 * 24 * 60 * 60;
/** How far behind a host's clock may be when it receives its grant, in seconds. */
export const HOST_CLOCK_TOLERANCE = 5 * 60;
/** Tolerated clock difference with another party, in seconds. */
export const CLOCK_SKEW = 5;
/** How long a proof statement is usable, in seconds. */
export const PROOF_LIFETIME = 30;
