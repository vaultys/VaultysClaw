/**
 * Protect an API or an MCP server with our control plane's access tokens (docs/WAG_TOKENS.md §7.3).
 *
 * A separate entry point (`@vaultysclaw/sdk/protect`), because a service that receives agents is not one
 * itself and needs none of the connection code.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AgentCapability } from "@vaultysclaw/policy";
import { resolvePermission, type PermissionDecision } from "@vaultysclaw/trust";
import {
  assertIssuerUrl,
  DPOP_LIFETIME,
  sha256Base64url,
  TOKEN_ALG,
  verifyAccessToken,
  verifyDpopProof,
  WagError,
  type AccessToken,
  type Assurance,
  type KeySet,
} from "@vaultysclaw/wag";
import {
  discover,
  readJson,
  request,
  type AuthorizationServer,
  type HttpOptions,
} from "./authorization-server.js";

export interface TokenGuardOptions extends HttpOptions {
  /** The control plane's public URL, which issues the tokens. */
  issuer: string;
  /** This service's URL, exactly as registered under Integrations → Tokens → Services. */
  resource: string;
  /**
   * Check each token live with the control plane, so a revocation applies at once. Required when the trust
   * policy sets the staple TTL to 0. The values are shown once, when the service is registered.
   */
  introspection?: { clientId: string; clientSecret: string };
  /** Accept only agents that proved their VaultysID. */
  requireVerified?: boolean;
  /**
   * The path and query the client asked for, when a proxy in front of this service rewrites them. The origin
   * is always the resource's: what a request says about its own host is not to be trusted.
   */
  requestPath?: (req: IncomingMessage) => string;
}

export interface Requirement {
  capability: AgentCapability;
  /** What it is needed on, for a certificate limited to certain resources. */
  resource?: string;
}

/** Who is calling, and what its certificates allow. */
export class Caller {
  readonly subject: string;
  /** `verified`: it proved its VaultysID. `vouched`: a trusted platform named it. */
  readonly assurance: Assurance;
  readonly workspace?: string;

  constructor(readonly token: AccessToken) {
    this.subject = token.subject;
    this.assurance = token.assurance;
    this.workspace = token.workspace;
  }

  /**
   * Whether a certificate allows this, and which. As everywhere, `resourceLimits` such as request budgets are
   * the caller's to apply: read them from `token.certificates`.
   */
  check(capability: AgentCapability, resource?: string): PermissionDecision {
    return resolvePermission(
      { capability, resource },
      this.token.certificates,
      Date.now()
    );
  }

  can(capability: AgentCapability, resource?: string): boolean {
    return this.check(capability, resource).allowed;
  }
}

/** Why a request was turned away, with the answer to send. */
export class RequestRefused extends Error {
  constructor(
    readonly status: 401 | 403 | 503,
    readonly error: string,
    message: string,
    readonly challenge?: string
  ) {
    super(message);
    this.name = "RequestRefused";
  }

  headers(): Record<string, string> {
    return {
      "cache-control": "no-store",
      ...(this.challenge ? { "www-authenticate": this.challenge } : {}),
    };
  }

  body(): { error: string; error_description: string } {
    return { error: this.error, error_description: this.message };
  }
}

/** The shape the MCP SDK hands to a tool as `extra.authInfo`, with the caller added. */
export interface RequestAuth {
  token: string;
  clientId: string;
  scopes: string[];
  /** Seconds since the epoch. */
  expiresAt: number;
  resource: URL;
  extra: { caller: Caller };
}

type NodeRequest = IncomingMessage & { originalUrl?: string; auth?: unknown };
type NodeMiddleware = (
  req: NodeRequest,
  res: ServerResponse,
  next: (err?: unknown) => void
) => void;
type NodeRequirement = Requirement | ((req: IncomingMessage) => Requirement);

/** Keys are read again after four minutes and never used past five, the longest a token lives anyway. */
const KEYS_RENEW_MS = 4 * 60_000;
const KEYS_MAX_MS = 5 * 60_000;
const KEYS_RETRY_MS = 5_000;

export class TokenGuard {
  private readonly origin: string;
  private readonly metadataPath: string;
  private readonly metadataUrl: string;
  private server: AuthorizationServer | null = null;
  private keys: { set: KeySet; readAt: number } | null = null;
  private keysTriedAt = 0;
  private keysPending: Promise<void> | null = null;
  /** DPoP proofs already seen, oldest first, with when each stops mattering. */
  private readonly seenProofs = new Map<string, number>();
  /** Requests this guard already let in. */
  private readonly checked = new WeakMap<
    IncomingMessage,
    { caller: Caller; token: string }
  >();

  constructor(private readonly options: TokenGuardOptions) {
    assertIssuerUrl(options.issuer, options);
    const url = new URL(options.resource);
    assertIssuerUrl(url.origin, options);
    this.origin = url.origin;
    // RFC 9728 §3.1: between the host and the path.
    this.metadataPath = `/.well-known/oauth-protected-resource${url.pathname === "/" ? "" : url.pathname}`;
    this.metadataUrl = `${this.origin}${this.metadataPath}${url.search}`;
  }

  /** Protected resource metadata (RFC 9728), from which an MCP client learns where to get a token. */
  metadata(): Record<string, unknown> {
    return {
      resource: this.options.resource,
      authorization_servers: [this.options.issuer],
      bearer_methods_supported: ["header"],
      dpop_signing_alg_values_supported: [TOKEN_ALG],
    };
  }

  /**
   * Check the credentials of one request, or throw `RequestRefused`.
   *
   * @param url as the client asked for it, for the DPoP proof
   */
  async authenticate(input: {
    method: string;
    url: string;
    authorization?: string | null;
    dpop?: string | null;
  }): Promise<{ caller: Caller; token: string }> {
    const [, scheme, jwt] =
      /^(Bearer|DPoP) +([^\s,]+)$/i.exec(input.authorization ?? "") ?? [];
    if (!scheme)
      throw this.refuse("invalid_token", "An access token is required", null);
    const isDpop = scheme.toLowerCase() === "dpop";
    try {
      const token = await this.verify(jwt);
      const { jkt, vid } = token.confirmation ?? {};
      if (vid) {
        throw this.refuse(
          "invalid_token",
          "This token is bound to a VaultysID, which HTTP cannot prove. Request one bound to a DPoP key.",
          "DPoP"
        );
      }
      // A stolen token must not work by claiming to need no proof, nor may a proof be sent for nothing.
      if (Boolean(jkt) !== isDpop) {
        throw this.refuse(
          "invalid_token",
          `This token must be sent as ${jkt ? "DPoP" : "Bearer"}`,
          jkt ? "DPoP" : "Bearer"
        );
      }
      if (jkt) await this.checkProof(jwt, jkt, input);
      if (this.options.requireVerified && token.assurance !== "verified") {
        throw this.refuse(
          "insufficient_scope",
          "This service only accepts agents that prove their VaultysID",
          scheme,
          403
        );
      }
      if (this.options.introspection) await this.checkLive(jwt, scheme);
      return { caller: new Caller(token), token: jwt };
    } catch (err) {
      if (err instanceof WagError)
        throw this.refuse("invalid_token", err.message, scheme);
      throw err;
    }
  }

  /** Throw `RequestRefused` unless the caller may do this. */
  require(caller: Caller, { capability, resource }: Requirement): void {
    const decision = caller.check(capability, resource);
    if (decision.allowed) return;
    throw this.refuse(
      "insufficient_scope",
      `This needs the capability ${capability}${resource === undefined ? "" : " on this resource"}`,
      caller.token.confirmation?.jkt ? "DPoP" : "Bearer",
      403,
      capability
    );
  }

  /**
   * Middleware for Express, Connect or plain `node:http`. Sets `req.auth`, which the MCP SDK passes on to
   * tools: `extra.authInfo.extra.caller`. Mounted at the root, it also serves the resource metadata.
   */
  middleware(requirement?: NodeRequirement): NodeMiddleware {
    return (req, res, next) => {
      void this.handleNode(req, res, requirement).then(
        (passed) => passed && next(),
        (err) => next(err)
      );
    };
  }

  private async handleNode(
    req: NodeRequest,
    res: ServerResponse,
    requirement?: NodeRequirement
  ): Promise<boolean> {
    const asked =
      this.options.requestPath?.(req) ?? req.originalUrl ?? req.url ?? "/";
    const send = (
      status: number,
      headers: Record<string, string>,
      body: unknown
    ) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
      return false;
    };
    if (
      asked.split("?")[0] === this.metadataPath &&
      (req.method === "GET" || req.method === "HEAD")
    ) {
      return send(200, { "access-control-allow-origin": "*" }, this.metadata());
    }
    try {
      // A second middleware on the way to one handler: checking again would take the request's own proof
      // for a replay.
      let checked = this.checked.get(req);
      if (!checked) {
        const { dpop } = req.headers;
        checked = await this.authenticate({
          method: req.method ?? "GET",
          url: this.urlOf(asked),
          authorization: req.headers.authorization,
          dpop: Array.isArray(dpop) ? dpop.join(",") : dpop,
        });
        this.checked.set(req, checked);
      }
      const { caller, token } = checked;
      if (requirement)
        this.require(
          caller,
          typeof requirement === "function" ? requirement(req) : requirement
        );
      req.auth = this.authOf(caller, token);
      return true;
    } catch (err) {
      if (!(err instanceof RequestRefused)) throw err;
      return send(err.status, err.headers(), err.body());
    }
  }

  /** The same for frameworks built on `Request` and `Response`, such as Next.js, Hono or Deno. */
  wrap<Rest extends unknown[]>(
    handler: (
      request: Request,
      caller: Caller,
      ...rest: Rest
    ) => Response | Promise<Response>,
    requirement?: Requirement | ((request: Request) => Requirement)
  ): (request: Request, ...rest: Rest) => Promise<Response> {
    return async (req, ...rest) => {
      let caller: Caller;
      try {
        const { pathname, search } = new URL(req.url);
        ({ caller } = await this.authenticate({
          method: req.method,
          url: this.urlOf(pathname + search),
          authorization: req.headers.get("authorization"),
          dpop: req.headers.get("dpop"),
        }));
        if (requirement)
          this.require(
            caller,
            typeof requirement === "function" ? requirement(req) : requirement
          );
      } catch (err) {
        if (!(err instanceof RequestRefused)) throw err;
        return Response.json(err.body(), {
          status: err.status,
          headers: err.headers(),
        });
      }
      return handler(req, caller, ...rest);
    };
  }

  private authOf(caller: Caller, token: string): RequestAuth {
    // The token's own `scope`, already verified. It lists only capabilities without a constraint, so a tool
    // that reads nothing else does not take a limited right for a full one.
    const { scope } = JSON.parse(
      Buffer.from(token.split(".")[1], "base64url").toString("utf8")
    ) as { scope?: string };
    return {
      token,
      clientId: caller.subject,
      scopes: scope ? scope.split(" ") : [],
      expiresAt: caller.token.expiresAt,
      resource: new URL(this.options.resource),
      extra: { caller },
    };
  }

  /** Joined as text: resolving `//other.example/x` as a relative URL would change the host. */
  private urlOf(path: string): string {
    if (path.startsWith("/")) return this.origin + path;
    const { pathname, search } = new URL(path, this.origin);
    return this.origin + pathname + search;
  }

  private refuse(
    error: string,
    message: string,
    /** The scheme the client used or should use; null when it sent nothing. */
    scheme: string | null,
    status: 401 | 403 = 401,
    scope?: string
  ): RequestRefused {
    const quote = (value: string) =>
      `"${value.replace(/[^\x20-\x7e]|["\\]/g, " ")}"`;
    const details = [
      ...(scheme
        ? [`error=${quote(error)}`, `error_description=${quote(message)}`]
        : []),
      ...(scope ? [`scope=${quote(scope)}`] : []),
      `resource_metadata=${quote(this.metadataUrl)}`,
    ].join(", ");
    const challenge =
      scheme?.toLowerCase() === "dpop"
        ? `DPoP algs="${TOKEN_ALG}", ${details}`
        : `Bearer ${details}${scheme ? "" : `, DPoP algs="${TOKEN_ALG}"`}`;
    return new RequestRefused(status, error, message, challenge);
  }

  private async verify(jwt: string): Promise<AccessToken> {
    const attempt = async (unknownKey: boolean) =>
      verifyAccessToken(jwt, {
        keys: await this.currentKeys(unknownKey),
        issuer: this.options.issuer,
        audience: this.options.resource,
      });
    try {
      return await attempt(false);
    } catch (err) {
      // The control plane may have replaced its keys since we last read them.
      if (err instanceof WagError && err.code === "unknown_key")
        return attempt(true);
      throw err;
    }
  }

  private async checkProof(
    jwt: string,
    jkt: string,
    input: { method: string; url: string; dpop?: string | null }
  ) {
    let jti: string;
    try {
      if (!input.dpop)
        throw new WagError(
          "proof_required",
          "This token needs a DPoP proof with each request"
        );
      ({ jti } = await verifyDpopProof(input.dpop, {
        method: input.method,
        url: input.url,
        accessToken: jwt,
        expectedJkt: jkt,
      }));
    } catch (err) {
      if (err instanceof WagError)
        throw this.refuse("invalid_dpop_proof", err.message, "DPoP");
      throw err;
    }
    // Single use, as far as one process can tell. Hashed so that a long `jti` costs no more than a short one.
    const now = Date.now();
    for (const [id, until] of this.seenProofs) {
      if (until > now) break;
      this.seenProofs.delete(id);
    }
    const id = sha256Base64url(`${jkt}.${jti}`);
    if (this.seenProofs.has(id))
      throw this.refuse(
        "invalid_dpop_proof",
        "This DPoP proof was already used",
        "DPoP"
      );
    // Twice the window: a proof may be dated slightly ahead of our clock.
    this.seenProofs.set(id, now + 2 * DPOP_LIFETIME * 1000);
  }

  private async checkLive(jwt: string, scheme: string): Promise<void> {
    const { clientId, clientSecret } = this.options.introspection!;
    let active: unknown;
    try {
      const endpoint = (await this.authorizationServer()).introspectionEndpoint;
      if (!endpoint) throw new Error("no introspection endpoint");
      const response = await request(
        endpoint,
        {
          method: "POST",
          body: new URLSearchParams({ token: jwt }),
          headers: {
            authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
          },
        },
        this.options
      );
      if (!response.ok) throw new Error(`answered ${response.status}`);
      ({ active } = await readJson(response));
    } catch (err) {
      throw unavailable("The token could not be checked", err);
    }
    if (active !== true)
      throw this.refuse(
        "invalid_token",
        "This token is no longer valid",
        scheme
      );
  }

  private async authorizationServer(): Promise<AuthorizationServer> {
    return (this.server ??= await discover(this.options.issuer, this.options));
  }

  private async currentKeys(unknownKey: boolean): Promise<KeySet> {
    const now = Date.now();
    const age = this.keys ? now - this.keys.readAt : Infinity;
    if (
      (unknownKey || age >= KEYS_RENEW_MS) &&
      !this.keysPending &&
      now - this.keysTriedAt >= KEYS_RETRY_MS
    ) {
      this.keysTriedAt = now;
      this.keysPending = this.readKeys().finally(
        () => (this.keysPending = null)
      );
      this.keysPending.catch(() => {});
    }
    let failure: unknown;
    if (this.keysPending && (unknownKey || age >= KEYS_MAX_MS)) {
      await this.keysPending.catch((err) => (failure = err));
    }
    if (this.keys && Date.now() - this.keys.readAt < KEYS_MAX_MS)
      return this.keys.set;
    throw unavailable("The keys that sign tokens could not be read", failure);
  }

  private async readKeys(): Promise<void> {
    const startedAt = Date.now();
    const { jwksUri } = await this.authorizationServer();
    if (!jwksUri) throw new Error("no jwks_uri");
    const response = await request(
      jwksUri,
      { headers: { accept: "application/json" } },
      this.options
    );
    if (!response.ok) throw new Error(`${jwksUri} answered ${response.status}`);
    const { keys } = await readJson(response);
    if (!Array.isArray(keys)) throw new Error(`${jwksUri} is not a JWK Set`);
    this.keys = { set: { keys }, readAt: startedAt };
  }
}

/** Our fault or the control plane's, not the client's: it may try again with the same token. */
function unavailable(message: string, cause: unknown): RequestRefused {
  const refused = new RequestRefused(503, "temporarily_unavailable", message);
  (refused as { cause?: unknown }).cause = cause;
  return refused;
}
