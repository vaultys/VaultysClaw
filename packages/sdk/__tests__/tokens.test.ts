/** `TokenSource` and `TokenGuard` over real HTTP, against a small authorization server. */
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Challenger, crypto as vCrypto, VaultysId } from "@vaultys/id";
import {
  generateDpopKey,
  generateSigningKey,
  issueAccessToken,
  resolveAssurance,
  signDpopProof,
  signWag,
  verifyWag,
  vidThumbprint,
} from "@vaultysclaw/wag";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  TokenGuard,
  type RequestAuth,
  type TokenGuardOptions,
} from "../src/protect";
import {
  TokenSource,
  workloadGrants,
  type GrantProvider,
} from "../src/token-source";

const HOUR = 3_600_000;
const servers: Server[] = [];
async function listen(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
afterEach(() => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
});

let vid: VaultysId;
let serverVid: VaultysId;
beforeAll(async () => {
  vid = (await VaultysId.generateMachine()).toVersion(1);
  serverVid = (await VaultysId.generateMachine()).toVersion(1);
});

/** Issues and checks tokens as the control plane does, minus the database. */
async function authorizationServer() {
  let key = await generateSigningKey("k1");
  const state = {
    url: "",
    did: serverVid.did,
    lifetime: 60,
    tokenRequests: 0,
    keyReads: 0,
    refuse: null as string | null,
    active: true,
    down: false,
    issued: [] as string[],
    async replaceKey() {
      key = await generateSigningKey("k2");
    },
    grant: () =>
      signWag({ ...base(), subject: vid.did, vid: vidThumbprint(vid) }),
    token: (extra: Record<string, unknown> = {}) =>
      issueAccessToken({
        issuer: state.url,
        subject: vid.did,
        audience: "",
        key: key.signing,
        assurance: "verified",
        lifetimeSeconds: state.lifetime,
        certificates: [
          cert("c1", ["file_read"]),
          cert("c2", ["file_write"], { resourcePattern: "/tmp/*" }),
        ],
        ...extra,
      } as never),
  };
  const base = () => ({
    issuer: state.url,
    audience: state.url,
    key: key.signing,
    allowLoopbackHttp: true,
  });
  const cert = (id: string, capabilities: string[], scope: unknown = null) => ({
    id,
    agentDid: vid.did,
    capabilities,
    scope,
    resourceLimits: null,
    status: "active",
    issuedAt: Date.now() - HOUR,
    expiresAt: Date.now() + HOUR,
  });
  const sessions = new Map<string, Challenger>();
  const Buf = vCrypto.Buffer;
  const b64 = (v: string) =>
    Buf.from(Buffer.from(v, "base64url").toString("base64"), "base64");

  state.url = await listen(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString();
    const answer = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (state.down) return answer(503, {});
    if (req.url === "/.well-known/oauth-authorization-server") {
      return answer(200, {
        issuer: state.url,
        token_endpoint: `${state.url}/token`,
        jwks_uri: `${state.url}/jwks`,
        introspection_endpoint: `${state.url}/introspect`,
        vaultysid_challenge_endpoint: `${state.url}/challenge`,
        vaultysid_did: state.did,
      });
    }
    if (req.url === "/jwks") {
      state.keyReads++;
      return answer(200, { keys: [key.publicJwk] });
    }
    if (req.url === "/introspect") {
      if (
        req.headers.authorization !==
        `Basic ${Buffer.from("svc:secret").toString("base64")}`
      )
        return answer(401, {});
      return answer(200, { active: state.active });
    }
    if (req.url === "/challenge") {
      const c = new Challenger(serverVid);
      await c.update(b64(JSON.parse(text).challenge));
      sessions.set("s1", c);
      return answer(200, {
        session: "s1",
        challenge: Buffer.from(c.getCertificate()).toString("base64url"),
      });
    }
    if (req.url !== "/token") return answer(404, {});
    state.tokenRequests++;
    if (state.refuse)
      return answer(400, {
        error: "invalid_grant",
        error_description: state.refuse,
      });
    const form = new URLSearchParams(text);
    if (form.get("grant_type")!.endsWith("token-exchange")) {
      expect(form.get("subject_token")).toBe("ci-token");
      return answer(200, {
        access_token: await signWag({ ...base(), subject: vid.did }),
        token_type: "N_A",
        expires_in: 45,
      });
    }
    const assertion = form.get("assertion")!;
    const { claims } = await verifyWag(assertion, {
      registrations: [
        { id: "self", issuer: state.url, keys: { keys: [key.publicJwk] } },
      ],
      audiences: [state.url],
    });
    const session = sessions.get(form.get("vaultysid_session") ?? "");
    let proof;
    if (session) {
      const challenge = new Uint8Array(
        Buffer.from(form.get("vaultysid_challenge")!, "base64url")
      );
      await session.update(Buf.from(challenge));
      proof = {
        holder: session.getContactId().toVersion(1),
        challenge,
        statement: form.get("vaultysid_proof")!,
      };
    }
    const { assurance, jkt } = resolveAssurance({
      assertion,
      claims,
      audience: state.url,
      proof,
    });
    const issued = await state.token({
      audience: form.get("resource"),
      assurance,
      confirmation: jkt ? { jkt } : undefined,
    });
    state.issued.push(issued.token);
    answer(200, {
      access_token: issued.token,
      token_type: jkt ? "DPoP" : "Bearer",
      expires_in: issued.expiresIn,
    });
  });
  return state;
}

/** A plain `node:http` service behind the guard. */
async function service(
  as: { url: string },
  options: Partial<TokenGuardOptions> = {},
  requirement?: never
) {
  const handler: { current: RequestListener } = { current: () => {} };
  const url = await listen((req, res) => handler.current(req, res));
  const guard = new TokenGuard({
    issuer: as.url,
    resource: url,
    allowLoopbackHttp: true,
    ...options,
  });
  const pass = guard.middleware(requirement ?? { capability: "file_read" });
  // Twice, as with one middleware for the whole service and one for a route.
  const first = guard.middleware();
  handler.current = (req, res) =>
    first(req, res, (failed) =>
      failed
        ? void res.end(String(failed))
        : pass(req, res, (err) => {
            if (err) return void res.writeHead(500).end(String(err));
            const auth = (req as unknown as { auth: RequestAuth }).auth;
            const { caller } = auth.extra;
            res.end(
              JSON.stringify({
                subject: caller.subject,
                assurance: caller.assurance,
                scopes: auth.scopes,
                tmp: caller.can("file_write", "/tmp/x"),
                etc: caller.can("file_write", "/etc/x"),
              })
            );
          })
    );
  return { url, guard };
}

type AS = Awaited<ReturnType<typeof authorizationServer>>;
let as: AS;
let grants: GrantProvider;
beforeEach(async () => {
  as = await authorizationServer();
  grants = {
    issuer: as.url,
    proofIdentity: () => vid,
    requestGrant: () => as.grant(),
  };
});
const local = { allowLoopbackHttp: true };

describe("an agent calling a protected service", () => {
  it("proves its VaultysID, then its DPoP key on each request", async () => {
    const api = await service(as, { requireVerified: true });
    const source = new TokenSource(grants, local);
    for (const path of ["/a?q=1", "/b", "//evil.example/x"]) {
      const res = await source.fetch(api.url + path, {}, { resource: api.url });
      expect(res.status, path).toBe(200);
      expect(await res.json()).toEqual({
        subject: vid.did,
        assurance: "verified",
        scopes: ["file_read"],
        tmp: true,
        etc: false,
      });
    }
    expect(as.tokenRequests).toBe(1);
    expect(as.keyReads).toBe(1);
  });

  it("may be a workload with only its platform's token, and is then vouched for", async () => {
    const source = new TokenSource(
      workloadGrants({ issuer: as.url, token: () => "ci-token\n", ...local }),
      local
    );
    const api = await service(as);
    const res = await source.fetch(api.url, {}, { resource: api.url });
    expect(await res.json()).toMatchObject({ assurance: "vouched" });
    const strict = await service(as, { requireVerified: true });
    expect(
      (await source.fetch(strict.url, {}, { resource: strict.url })).status
    ).toBe(403);
  });

  it("never sends its token elsewhere, nor to a server that is not the expected one", async () => {
    const api = await service(as);
    const source = new TokenSource(grants, local);
    await expect(
      source.fetch("http://127.0.0.1:1/", {}, { resource: api.url })
    ).rejects.toThrow(/not sent/);
    as.did = "did:vaultys:other";
    await expect(source.get({ resource: api.url })).rejects.toThrow(
      /did not prove/
    );
    const pinned = new TokenSource(grants, {
      ...local,
      pinnedServers: { [as.url]: serverVid.did },
    });
    expect((await pinned.get({ resource: api.url })).type).toBe("DPoP");
    await expect(
      new TokenSource(grants).get({ resource: api.url })
    ).rejects.toThrow(/https/);
  });
});

describe("a token source", () => {
  /** Only the clock is faked: requests stay real. The server shares it. */
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
  beforeEach(
    () => void vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 })
  );
  afterEach(() => void vi.useRealTimers());

  it("asks once for callers that come together, and renews before expiry without making them wait", async () => {
    as.lifetime = 6;
    const source = new TokenSource(grants, local);
    const req = { resource: "https://api.example" };
    const first = await Promise.all([
      source.get(req),
      source.get(req),
      source.get(req),
    ]);
    expect(as.tokenRequests).toBe(1);
    later(3_400);
    expect((await source.get(req)).token).toBe(first[0].token);
    expect(as.tokenRequests).toBe(1);
    later(200);
    expect((await source.get(req)).token).toBe(first[0].token);
    await expect
      .poll(async () => (await source.get(req)).token)
      .not.toBe(first[0].token);
    expect(as.tokenRequests).toBe(2);
  });

  it("reports a refusal, keeps a good token through a failed renewal, and recovers", async () => {
    as.lifetime = 6;
    const source = new TokenSource(grants, local);
    const req = { resource: "https://api.example" };
    as.refuse = "Suspended";
    await expect(source.get(req)).rejects.toMatchObject({
      code: "invalid_grant",
      message: "Suspended",
    });
    as.refuse = null;
    const { token } = await source.get(req);
    as.refuse = "Suspended";
    later(4_900);
    expect((await source.get(req)).token).toBe(token);
    await expect.poll(() => as.tokenRequests).toBe(3);
    // Less than a second later, so before the source would ask again: an expired token must not be served.
    later(200);
    await expect(source.get(req)).rejects.toThrow("Suspended");
  });

  it("starts over after a 401", async () => {
    const api = await service(as, {
      introspection: { clientId: "svc", clientSecret: "secret" },
    });
    const source = new TokenSource(grants, local);
    const call = async () =>
      (await source.fetch(api.url, {}, { resource: api.url })).status;
    expect(await call()).toBe(200);
    as.active = false;
    expect(await call()).toBe(401);
    as.active = true;
    expect(await call()).toBe(200);
    expect(as.tokenRequests).toBe(2);
  });
});

describe("a guard", () => {
  const ask = async (
    guard: TokenGuard,
    authorization?: string,
    dpop?: string,
    url = "https://api.example/x"
  ) =>
    guard.authenticate({ method: "GET", url, authorization, dpop }).then(
      () => "accepted",
      (e) => `${e.status} ${e.error}: ${e.message}`
    );
  const make = (options: Partial<TokenGuardOptions> = {}) =>
    new TokenGuard({
      issuer: as.url,
      resource: "https://api.example/v1",
      allowLoopbackHttp: true,
      ...options,
    });
  const mint = async (extra = {}) =>
    (await as.token({ audience: "https://api.example/v1", ...extra })).token;

  it("refuses a stolen or misused bound token", async () => {
    const guard = make();
    const key = await generateDpopKey();
    const token = await mint({ confirmation: { jkt: key.jkt } });
    const proof = (k = key, change = {}) =>
      signDpopProof(k, {
        method: "GET",
        url: "https://api.example/x",
        accessToken: token,
        ...change,
      });
    expect(await ask(guard, `Bearer ${token}`)).toMatch(/must be sent as DPoP/);
    expect(await ask(guard, `DPoP ${token}`)).toMatch(/401 invalid_dpop_proof/);
    expect(
      await ask(guard, `DPoP ${token}`, await proof(await generateDpopKey()))
    ).toMatch(/another key/);
    expect(
      await ask(
        guard,
        `DPoP ${token}`,
        await proof(key, { url: "https://api.example/y" })
      )
    ).toMatch(/Wrong URL/);
    const good = await proof();
    expect(await ask(guard, `DPoP ${token}`, good)).toBe("accepted");
    expect(await ask(guard, `dpop ${token}`, good)).toMatch(/already used/);
    expect(
      await ask(guard, `Bearer ${await mint({ confirmation: { vid: "x" } })}`)
    ).toMatch(/VaultysID/);
    expect(await ask(guard, `DPoP ${await mint()}`, good)).toMatch(
      /must be sent as Bearer/
    );
  });

  it("refuses what is not a token for it", async () => {
    const guard = make();
    expect(await ask(guard)).toMatch(/401 invalid_token/);
    expect(await ask(guard, "Basic abc")).toMatch(/required/);
    expect(await ask(guard, "Bearer junk")).toMatch(/401/);
    expect(await ask(guard, `Bearer ${await as.grant()}`)).toMatch(/401/);
    expect(
      await ask(
        guard,
        `Bearer ${await mint({ audience: "https://api.example" })}`
      )
    ).toMatch(/another recipient/);
    expect(await ask(guard, `Bearer ${await mint()}`)).toBe("accepted");
  });

  it("answers as MCP clients expect", async () => {
    const api = await service(as);
    const res = await fetch(`${api.url}/mcp`, { method: "POST" });
    expect(res.status).toBe(401);
    const metadata = /^Bearer resource_metadata="([^"]+)"/.exec(
      res.headers.get("www-authenticate")!
    )![1];
    expect(await (await fetch(metadata)).json()).toMatchObject({
      resource: api.url,
      authorization_servers: [as.url],
    });
    expect(make().metadata().resource).toBe("https://api.example/v1");
    const denied = await make().wrap(() => new Response("ok"), {
      capability: "code_execution",
    })(
      new Request("http://internal:3000/x", {
        headers: { authorization: `Bearer ${await mint()}` },
      })
    );
    expect(denied.status).toBe(403);
    expect(denied.headers.get("www-authenticate")).toMatch(
      /error="insufficient_scope".*scope="code_execution", resource_metadata="https:\/\/api\.example\/\.well-known\/oauth-protected-resource\/v1"/
    );
    // Text taken from a token cannot add anything to the header.
    const evil = Buffer.from(
      JSON.stringify({ typ: "at+jwt", alg: 'x", scope="all\r\n' })
    ).toString("base64url");
    const odd = await make()
      .authenticate({
        method: "GET",
        url: "https://api.example/x",
        authorization: `Bearer ${evil}.e30.x`,
      })
      .catch((e) => e);
    expect(odd.challenge.replace(/"[^"]*"/g, "")).toBe(
      "Bearer error=, error_description=, resource_metadata="
    );
  });

  it("wraps a Request handler, trusting its own origin and not the request's", async () => {
    const guard = make();
    const key = await generateDpopKey();
    const token = await mint({ confirmation: { jkt: key.jkt } });
    const dpop = await signDpopProof(key, {
      method: "POST",
      url: "https://api.example/x",
      accessToken: token,
    });
    const handler = guard.wrap(
      (_req, caller) => Response.json(caller.subject),
      { capability: "file_read" }
    );
    const res = await handler(
      new Request("http://internal:3000/x?y", {
        method: "POST",
        headers: { authorization: `DPoP ${token}`, dpop },
      })
    );
    expect(await res.json()).toBe(vid.did);
  });

  it("follows a replaced key, and answers 503 while the control plane cannot be reached", async () => {
    const guard = make();
    const old = await mint();
    expect(await ask(guard, `Bearer ${old}`)).toBe("accepted");
    await as.replaceKey();
    // At most one read every five seconds, however many unknown keys are named.
    expect(await ask(guard, `Bearer ${await mint()}`)).toMatch(/401/);
    (guard as unknown as { keysTriedAt: number }).keysTriedAt = 0;
    expect(await ask(guard, `Bearer ${await mint()}`)).toBe("accepted");
    expect(await ask(guard, `Bearer ${old}`)).toMatch(/401/);
    expect(as.keyReads).toBe(2);

    as.down = true;
    expect(await ask(make(), `Bearer ${await mint()}`)).toMatch(/^503/);
    expect(await ask(guard, `Bearer ${await mint()}`)).toBe("accepted");
    const live = make({
      introspection: { clientId: "svc", clientSecret: "secret" },
    });
    expect(await ask(live, `Bearer ${await mint()}`)).toMatch(/^503/);
    as.down = false;
    const wrong = make({
      introspection: { clientId: "svc", clientSecret: "no" },
    });
    expect(await ask(wrong, `Bearer ${await mint()}`)).toMatch(/^503/);
  });
});
