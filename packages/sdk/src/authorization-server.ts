/** Reading what an OAuth authorization server publishes about itself (RFC 8414). */
import { assertIssuerUrl } from "@vaultysclaw/wag";

export interface HttpOptions {
  /** Accept `http://localhost`. For a local stack only. */
  allowLoopbackHttp?: boolean;
  /** Replaces the global `fetch`, for a proxy or a test. */
  fetch?: typeof fetch;
}

export interface AuthorizationServer {
  issuer: string;
  tokenEndpoint?: string;
  jwksUri?: string;
  introspectionEndpoint?: string;
  /** Present when the server can check a VaultysID (docs/WAG_TOKENS.md §5.1). */
  challengeEndpoint?: string;
  /** The server's own VaultysID. */
  did?: string;
}

const TIMEOUT_MS = 10_000;

/** One request to a server we rely on: bounded in time, and never sent on to another address. */
export async function request(
  url: string,
  init: RequestInit,
  options: HttpOptions
): Promise<Response> {
  const bounded = {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    // Next.js caches `fetch` unless told otherwise, which would keep a withdrawn key alive.
    cache: "no-store",
  } as RequestInit;
  return (options.fetch ?? fetch)(url, bounded);
}

export async function readJson(
  response: Response
): Promise<Record<string, unknown>> {
  const body: unknown = await response.json().catch(() => null);
  return typeof body === "object" && body !== null
    ? (body as Record<string, unknown>)
    : {};
}

export async function discover(
  issuer: string,
  options: HttpOptions
): Promise<AuthorizationServer> {
  assertIssuerUrl(issuer, options);
  const { origin, pathname } = new URL(issuer);
  const path = pathname.replace(/\/$/, "");
  const locations = [
    `${origin}/.well-known/oauth-authorization-server${path}`,
    `${origin}${path}/.well-known/openid-configuration`,
  ];
  for (const location of locations) {
    const response = await request(
      location,
      { headers: { accept: "application/json" } },
      options
    );
    if (response.status === 404) continue;
    if (!response.ok)
      throw new Error(`${location} answered ${response.status}`);
    const metadata = await readJson(response);
    // A document about another issuer says nothing about this one.
    if (metadata.issuer !== issuer)
      throw new Error(`${location} describes another issuer`);
    const endpoint = (name: string): string | undefined => {
      const value = metadata[name];
      if (typeof value !== "string") return undefined;
      assertIssuerUrl(new URL(value).origin, options);
      return value;
    };
    return {
      issuer,
      tokenEndpoint: endpoint("token_endpoint"),
      jwksUri: endpoint("jwks_uri"),
      introspectionEndpoint: endpoint("introspection_endpoint"),
      challengeEndpoint: endpoint("vaultysid_challenge_endpoint"),
      did:
        typeof metadata.vaultysid_did === "string"
          ? metadata.vaultysid_did
          : undefined,
    };
  }
  throw new Error(`${issuer} publishes no authorization server metadata`);
}
