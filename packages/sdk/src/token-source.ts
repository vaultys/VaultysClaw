/**
 * Access tokens for calling services (docs/WAG_TOKENS.md §7.3): obtained when first needed, renewed before
 * they expire, and proven on each request.
 */
import type { VaultysId } from "@vaultys/id";
import {
  generateDpopKey,
  JWT_BEARER_GRANT_TYPE,
  JWT_TOKEN_TYPE,
  readOwnGrant,
  signDpopProof,
  signVaultysIdProof,
  TOKEN_EXCHANGE_GRANT_TYPE,
  WAG_TOKEN_TYPE,
  type DpopKey,
} from "@vaultysclaw/wag";
import {
  discover,
  readJson,
  request,
  type AuthorizationServer,
  type HttpOptions,
} from "./authorization-server.js";
import { Handshake } from "./handshake.js";

/** RFC 6749 §5.1. */
export interface TokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
  scope?: string;
}

/** A refusal by an authorization server. `code` is an OAuth error code, `message` its explanation. */
export class TokenRequestError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "TokenRequestError";
  }
}

/** Where grants come from: a connected `ActorRuntime`, or `workloadGrants`. */
export interface GrantProvider {
  requestGrant(request: { audience?: string; scope?: string }): Promise<string>;
  /** The key a server that knows VaultysID will ask a proof of. */
  proofIdentity?(): VaultysId | null;
  /** A token from the provider's own control plane, when it has a shorter way than HTTP. */
  requestAccessToken?(request: {
    resource: string;
    scope?: string;
    jkt?: string;
  }): Promise<TokenResponse>;
  /** The authorization server to use when a request names none. */
  issuer?: string;
}

/**
 * Grants for a workload that already receives a token from its own system, such as a Kubernetes service
 * account or a GitHub Actions job. An admin must have mapped that identity to an Actor.
 *
 * @param token called for each grant, so return the current one: platforms replace them regularly. It must
 *   have been requested for the audience `issuer`.
 */
export function workloadGrants(
  options: {
    issuer: string;
    token: () => string | Promise<string>;
  } & HttpOptions
): GrantProvider {
  let server: Promise<AuthorizationServer> | null = null;
  return {
    issuer: options.issuer,
    async requestGrant({ audience, scope }) {
      server ??= discover(options.issuer, options);
      const found = await server.catch((err) => {
        server = null;
        throw err;
      });
      const answer = await postToken(
        found,
        {
          grant_type: TOKEN_EXCHANGE_GRANT_TYPE,
          subject_token: (await options.token()).trim(),
          subject_token_type: JWT_TOKEN_TYPE,
          requested_token_type: WAG_TOKEN_TYPE,
          audience,
          scope,
        },
        options
      );
      return answer.access_token;
    },
  };
}

export interface TokenRequest {
  /** The service's URL exactly as its authorization server knows it. */
  resource: string;
  /** Space-separated capabilities. Can only narrow. */
  scope?: string;
  /**
   * The issuer URL of the authorization server protecting the service. Omit for one that trusts your own
   * control plane.
   */
  authorizationServer?: string;
  /**
   * What the token is bound to. `dpop`, the default, is for HTTP. `vaultysid` is for a peer that checks this
   * Actor's signature on each message.
   */
  binding?: "dpop" | "vaultysid";
}

export interface AccessTokenLease {
  token: string;
  type: "Bearer" | "DPoP" | "VaultysID";
  /** Milliseconds since the epoch. */
  expiresAt: number;
  scope?: string;
}

export interface TokenSourceOptions extends HttpOptions {
  /** VaultysID of authorization servers you pin, by issuer URL. Others are taken from their metadata. */
  pinnedServers?: Record<string, string>;
}

interface Entry {
  lease?: AccessTokenLease;
  /** From when to look for the next one while this one still serves. */
  renewAt: number;
  usableUntil: number;
  pending?: Promise<AccessTokenLease>;
}

const TYPES: Record<string, AccessTokenLease["type"]> = {
  bearer: "Bearer",
  dpop: "DPoP",
  vaultysid: "VaultysID",
};

export class TokenSource {
  private readonly entries = new Map<string, Entry>();
  private readonly servers = new Map<string, Promise<AuthorizationServer>>();
  private key: Promise<DpopKey> | null = null;

  constructor(
    private readonly grants: GrantProvider,
    private readonly options: TokenSourceOptions = {}
  ) {}

  /** A token valid now. Rejects with a `TokenRequestError` when refused. */
  async get(req: TokenRequest): Promise<AccessTokenLease> {
    const id = cacheKey(req);
    let entry = this.entries.get(id);
    if (!entry) this.entries.set(id, (entry = { renewAt: 0, usableUntil: 0 }));
    const now = Date.now();
    if (entry.lease && now < Math.min(entry.renewAt, entry.usableUntil))
      return entry.lease;
    const pending = (entry.pending ??= this.renew(entry, req));
    if (entry.lease && now < entry.usableUntil) {
      // Still good: do not make this caller wait, nor fail because the renewal did.
      pending.catch(() => {});
      return entry.lease;
    }
    return pending;
  }

  /** Drop a token before its time, for instance once a service refused it. */
  forget(req: TokenRequest): void {
    this.entries.delete(cacheKey(req));
  }

  /** The headers that authenticate one request. A DPoP proof is for that method and URL only. */
  async headers(
    method: string,
    url: string,
    req: TokenRequest
  ): Promise<Record<string, string>> {
    const lease = await this.get(req);
    if (lease.type === "VaultysID") {
      throw new Error(
        "A token bound to a VaultysID is for signed messages: request a dpop binding for HTTP"
      );
    }
    const authorization = `${lease.type} ${lease.token}`;
    if (lease.type === "Bearer") return { authorization };
    const dpop = await signDpopProof(await this.dpopKey(), {
      method: method.toUpperCase(),
      url,
      accessToken: lease.token,
    });
    return { authorization, dpop };
  }

  /**
   * `fetch` with a token. The URL must be on the resource's own origin, so that a token is never sent
   * anywhere else. Redirects are not followed, for the same reason.
   */
  async fetch(
    url: string | URL,
    init: RequestInit,
    req: TokenRequest
  ): Promise<Response> {
    const target = new URL(url);
    if (target.origin !== new URL(req.resource).origin) {
      throw new Error(
        `${target.origin} is not where ${req.resource} is: the token was not sent`
      );
    }
    const headers = new Headers(init.headers);
    const auth = await this.headers(init.method ?? "GET", target.href, req);
    for (const [name, value] of Object.entries(auth)) headers.set(name, value);
    const response = await (this.options.fetch ?? fetch)(target, {
      ...init,
      headers,
      redirect: "manual",
    });
    // Revoked, or signed with a key that was replaced: the next call must start from a new grant.
    if (response.status === 401) this.forget(req);
    return response;
  }

  private dpopKey(): Promise<DpopKey> {
    return (this.key ??= generateDpopKey());
  }

  private async renew(
    entry: Entry,
    req: TokenRequest
  ): Promise<AccessTokenLease> {
    try {
      const asked = Date.now();
      const answer = await this.obtain(req);
      const type = TYPES[answer.token_type.toLowerCase()];
      // RFC 6749 §7.1: never use a token of a type we do not understand.
      if (!type) throw new Error(`Unknown token type: ${answer.token_type}`);
      const lifetime = Math.max(0, Number(answer.expires_in) || 0) * 1000;
      const lease = {
        token: answer.access_token,
        type,
        expiresAt: asked + lifetime,
        scope: answer.scope,
      };
      entry.lease = lease;
      // Token times are whole seconds, so the server's own end may come up to a second before ours.
      const usable = lifetime - Math.max(1_000, lifetime * 0.1);
      entry.usableUntil = asked + usable;
      entry.renewAt = asked + usable * 0.7;
      return lease;
    } catch (err) {
      // While the current token still serves, do not ask again on every call.
      entry.renewAt = Date.now() + 1_000;
      throw err;
    } finally {
      entry.pending = undefined;
    }
  }

  private async obtain(req: TokenRequest): Promise<TokenResponse> {
    const jkt =
      req.binding === "vaultysid" ? undefined : (await this.dpopKey()).jkt;
    const issuer = req.authorizationServer ?? this.grants.issuer;
    if (
      !issuer ||
      (!req.authorizationServer && this.grants.requestAccessToken)
    ) {
      if (!this.grants.requestAccessToken)
        throw new Error("Name the authorizationServer of this service");
      return this.grants.requestAccessToken({
        resource: req.resource,
        scope: req.scope,
        jkt,
      });
    }

    const server = await this.server(issuer);
    const assertion = await this.grants.requestGrant({
      // Its own server is the default audience, and needs no registration.
      audience: issuer === this.grants.issuer ? undefined : issuer,
      scope: req.scope,
    });
    const holder = this.grants.proofIdentity?.();
    const proof =
      server.challengeEndpoint && holder && readOwnGrant(assertion).vid
        ? await this.prove(
            server,
            server.challengeEndpoint,
            holder,
            assertion,
            jkt
          )
        : {};
    return postToken(
      server,
      {
        grant_type: JWT_BEARER_GRANT_TYPE,
        assertion,
        resource: req.resource,
        scope: req.scope,
        ...proof,
      },
      this.options
    );
  }

  private server(issuer: string): Promise<AuthorizationServer> {
    let found = this.servers.get(issuer);
    if (!found) {
      found = discover(issuer, this.options);
      this.servers.set(issuer, found);
      found.catch(() => this.servers.delete(issuer));
    }
    return found;
  }

  /** The VaultysID exchange over HTTP (docs/WAG_TOKENS.md §5.1). */
  private async prove(
    server: AuthorizationServer,
    endpoint: string,
    holder: VaultysId,
    assertion: string,
    jkt?: string
  ): Promise<Record<string, string>> {
    const handshake = new Handshake(holder);
    const response = await request(
      endpoint,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ challenge: handshake.start("wag") }),
      },
      this.options
    );
    const opened = await readJson(response);
    if (
      !response.ok ||
      typeof opened.session !== "string" ||
      typeof opened.challenge !== "string"
    ) {
      throw refusal(response, opened);
    }
    const completed = await handshake.accept(
      Buffer.from(opened.challenge, "base64url").toString("base64")
    );
    const expected = this.options.pinnedServers?.[server.issuer] ?? server.did;
    if (
      !completed ||
      !handshake.isComplete() ||
      !expected ||
      handshake.contactId().did !== expected
    ) {
      throw new Error(
        `${server.issuer} did not prove the VaultysID expected of it`
      );
    }
    const challenge = new Uint8Array(Buffer.from(completed, "base64"));
    return {
      vaultysid_session: opened.session,
      vaultysid_challenge: Buffer.from(challenge).toString("base64url"),
      vaultysid_proof: await signVaultysIdProof(holder, {
        assertion,
        challenge,
        audience: server.issuer,
        jkt,
      }),
    };
  }
}

const cacheKey = (r: TokenRequest) =>
  JSON.stringify([
    r.authorizationServer ?? "",
    r.resource,
    r.scope ?? "",
    r.binding ?? "dpop",
  ]);

function refusal(
  response: Response,
  body: Record<string, unknown>
): TokenRequestError {
  const text = (value: unknown, otherwise: string) =>
    typeof value === "string" && value ? value : otherwise;
  return new TokenRequestError(
    text(body.error, "server_error"),
    text(
      body.error_description,
      `The authorization server answered ${response.status}`
    )
  );
}

async function postToken(
  server: AuthorizationServer,
  form: Record<string, string | undefined>,
  options: HttpOptions
): Promise<TokenResponse> {
  if (!server.tokenEndpoint)
    throw new Error(`${server.issuer} publishes no token endpoint`);
  const body = new URLSearchParams();
  for (const [name, value] of Object.entries(form))
    if (value) body.set(name, value);
  const response = await request(
    server.tokenEndpoint,
    { method: "POST", body },
    options
  );
  const answer = await readJson(response);
  if (!response.ok) throw refusal(response, answer);
  if (
    typeof answer.access_token !== "string" ||
    typeof answer.token_type !== "string"
  ) {
    throw new Error(`${server.issuer} sent an unreadable token response`);
  }
  return answer as unknown as TokenResponse;
}
