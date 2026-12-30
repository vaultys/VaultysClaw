/**
 * The token endpoints against a real Postgres: single use, admission and its cap rest on the database.
 *
 * Skipped unless TEST_DATABASE_URL names a migrated database whose name ends in `_test`. It is WIPED.
 *
 *   TEST_DATABASE_URL=postgresql://…/vaultysclaw_test pnpm --filter @vaultysclaw/controlplane test
 */
import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Challenger, VaultysId, crypto as vCrypto } from "@vaultys/id";
import {
  generateDpopKey,
  generateSigningKey,
  JWT_BEARER_GRANT_TYPE,
  signVaultysIdProof,
  signWag,
  TOKEN_EXCHANGE_GRANT_TYPE,
  verifyAccessToken,
  verifyHostGrant,
  verifyWag,
  vidThumbprint,
  type SigningKey,
} from "@vaultysclaw/wag";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import WebSocket, { WebSocketServer } from "ws";

const url = process.env.TEST_DATABASE_URL;
const ISSUER = "https://cp.example";
const API = "https://api.example";
const PLATFORM = "https://agents.example";
const Buf = vCrypto.Buffer;

const signedIn = vi.hoisted(() => ({ did: null as string | null }));
vi.mock("next-auth", () => ({
  default: () => () => undefined,
  getServerSession: async () =>
    signedIn.did ? { user: { did: signedIn.did, name: "Ada" } } : null,
}));

describe.skipIf(!url)("tokens, with a database", async () => {
  if (!url) return;
  if (!/_test$/.test(new URL(url).pathname))
    throw new Error("TEST_DATABASE_URL must name a database ending in _test");
  process.env.DATABASE_URL = url;
  process.env.APP_URL = ISSUER;
  delete process.env.REDIS_URL;

  const { prisma } = await import("@/db/client");
  const db = await import("@/db");
  const { issueAdminGrant } = await import("@/lib/certificates");
  const { invalidateKillSwitchCache } = await import("@/lib/kill-switch");
  const { SETTINGS_KEYS } = await import("@/lib/org-settings");
  const { invalidateTrustPolicyCache } = await import("@/lib/trust-policy");
  const keys = await import("@/lib/oauth/signing-keys");
  const { issueWagFor } = await import("@/lib/oauth/issue");
  const { newIntrospectSecret } = await import("@/lib/oauth/introspect");
  const { inspectToken } = await import("@/lib/oauth/inspect");
  const { describeActorIdentity } = await import("@/lib/actor-identity");
  const { ControlPlaneWSServer } = await import("@/lib/ws-server");
  const token = (await import("@/app/oauth/token/route")).POST;
  const challenge = (await import("@/app/oauth/vaultysid/challenge/route"))
    .POST;
  const introspection = (await import("@/app/oauth/introspect/route")).POST;
  const session = (await import("@/app/oauth/session/route")).POST;
  const metadata = (
    await import("@/app/.well-known/oauth-authorization-server/route")
  ).GET;
  const jwks = (await import("@/app/.well-known/jwks.json/route")).GET;

  type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const read = async (res: Response) => ({
    status: res.status,
    body: (await res.json()) as Json,
    headers: res.headers,
  });
  const postForm = async (
    route: (r: Request) => Promise<Response>,
    form: Record<string, string>,
    headers = {}
  ) =>
    read(
      await route(
        new Request(`${ISSUER}/`, {
          method: "POST",
          body: new URLSearchParams(form),
          headers,
        })
      )
    );
  const postJson = async (
    route: (r: Request) => Promise<Response>,
    body: unknown
  ) =>
    read(
      await route(
        new Request(`${ISSUER}/`, {
          method: "POST",
          body: JSON.stringify(body),
          headers: { "content-type": "application/json" },
        })
      )
    );
  const exchange = (assertion: string, extra: Record<string, string> = {}) =>
    postForm(token, {
      grant_type: JWT_BEARER_GRANT_TYPE,
      assertion,
      resource: API,
      ...extra,
    });

  let platformKey: SigningKey;
  let platformPrivateJwk: Json;
  let platformJwks: Json;
  let server: VaultysId;

  const newVid = async () => (await VaultysId.generateMachine()).toVersion(1);

  /** One of our agents, with a certificate. */
  async function agent(
    capabilities = ["api_call", "file_read"],
    extra: Json = {}
  ) {
    const vid = await newVid();
    await db.ActorDAO.upsert({
      did: vid.did,
      name: "helper",
      kind: "openclaw",
      publicKey: Buf.from(vid.id).toString("base64"),
      ...extra,
    });
    const cert = await issueAdminGrant({
      agentDid: vid.did,
      workspaceId: extra.workspaceId ?? null,
      capabilities: capabilities as never,
      expiresAt: Date.now() + 3_600_000,
      issuedBy: "test",
    });
    return { vid, did: vid.did, cert };
  }

  /** The client's half of the exchange. */
  async function prove(vid: VaultysId, assertion: string, change: Json = {}) {
    const mine = new Challenger(vid);
    mine.createChallenge("p2p", change.service ?? "wag", 0);
    const opened = await postJson(challenge, {
      challenge: Buffer.from(mine.getCertificate()).toString("base64url"),
    });
    if (opened.status !== 200)
      return { opened, params: {} as Record<string, string> };
    await mine.update(
      Buf.from(
        opened.body.challenge.replace(/-/g, "+").replace(/_/g, "/"),
        "base64"
      )
    );
    expect(mine.getContactId().toVersion(1).did).toBe(server.did);
    const done = new Uint8Array(mine.getCertificate());
    return {
      opened,
      params: {
        vaultysid_session: opened.body.session as string,
        vaultysid_challenge: Buffer.from(done).toString("base64url"),
        vaultysid_proof: await signVaultysIdProof(vid, {
          assertion,
          challenge: done,
          audience: change.audience ?? ISSUER,
          jkt: change.jkt,
        }),
      },
    };
  }

  const platform = (extra: Json = {}) =>
    db.TrustedIssuerDAO.create({
      name: "Acme",
      issuer: PLATFORM,
      staticJwks: platformJwks as never,
      defaultCapabilities: ["api_call"],
      createdBy: "test",
      ...extra,
    });
  const foreignWag = (extra: Json = {}) =>
    signWag({
      issuer: PLATFORM,
      subject: "agent-1",
      audience: ISSUER,
      key: platformKey,
      nickname: "Bot",
      ...extra,
    });
  const check = async (jwt: string) =>
    verifyAccessToken(jwt, {
      keys: (await (await jwks()).json()) as never,
      issuer: ISSUER,
      audience: API,
    });
  const events = (eventType: string) =>
    prisma.auditLogEntry.findMany({ where: { eventType } });

  beforeAll(async () => {
    const made = await generateSigningKey("p1");
    platformKey = made.signing;
    platformPrivateJwk = made.privateJwk;
    platformJwks = { keys: [made.publicJwk] };
  });

  beforeEach(async () => {
    const tables = await prisma.$queryRaw<{ t: string }[]>`
      SELECT quote_ident(tablename) t FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
    await prisma.$executeRawUnsafe(
      `TRUNCATE ${tables.map((r) => r.t).join(",")} CASCADE`
    );
    db.ServerIdentityDAO.resetCache();
    invalidateKillSwitchCache();
    invalidateTrustPolicyCache();
    db.CustomCapabilityDAO.invalidateCache();
    signedIn.did = null;
    await db.ServerIdentityDAO.ensureServerIdentity();
    server = await db.ServerIdentityDAO.getServerVaultysId();
    await keys.replaceSigningKeys("test");
    await db.TokenAudienceDAO.create({
      kind: "resource",
      name: "API",
      url: API,
      createdBy: "test",
    });
    await db.SettingsDAO.set(SETTINGS_KEYS.trustStapleTtlSeconds, "60");
  });

  afterAll(() => prisma.$disconnect());

  describe("our own agents", () => {
    it("exchange a grant and a VaultysID proof for a verified token", async () => {
      const a = await agent();
      const { assertion } = await issueWagFor(a.did, {});
      const { params } = await prove(a.vid, assertion);
      const res = await exchange(assertion, params);
      expect(res.body.error_description).toBeUndefined();
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.body.token_type).toBe("VaultysID");
      const t = await check(res.body.access_token);
      expect(t).toMatchObject({
        subject: a.did,
        assurance: "verified",
        confirmation: { vid: vidThumbprint(a.vid) },
      });
      expect(t.certificates.map((c) => c.id)).toEqual([a.cert.id]);
      const [row] = await db.TokenRecordDAO.listIssued(5);
      expect(row).toMatchObject({
        subject: a.did,
        audience: API,
        assurance: "verified",
        certIds: [a.cert.id],
      });
      expect(JSON.stringify(row)).not.toContain(res.body.access_token);
    });

    it("may bind the token to a DPoP key instead", async () => {
      const a = await agent();
      const { assertion } = await issueWagFor(a.did, {});
      const key = await generateDpopKey();
      const res = await exchange(
        assertion,
        (await prove(a.vid, assertion, { jkt: key.jkt })).params
      );
      expect(res.body.token_type).toBe("DPoP");
      expect((await check(res.body.access_token)).confirmation).toEqual({
        jkt: key.jkt,
      });
    });

    it("are refused when somebody else presents their grant, and the grant survives the attempt", async () => {
      const [a, thief] = [await agent(), await agent()];
      const { assertion } = await issueWagFor(a.did, {});
      expect((await exchange(assertion)).body.error_description).toMatch(
        /must prove/
      );
      expect(
        (await exchange(assertion, (await prove(thief.vid, assertion)).params))
          .body.error
      ).toBe("invalid_grant");
      expect(
        (await exchange(assertion, (await prove(a.vid, assertion)).params))
          .status
      ).toBe(200);
    });

    it("cannot reuse a proof: not its session, not for another grant, server or exchange", async () => {
      const a = await agent();
      const [one, two] = [
        await issueWagFor(a.did, {}),
        await issueWagFor(a.did, {}),
      ];
      const p = (await prove(a.vid, one.assertion)).params;
      expect((await exchange(two.assertion, p)).status).toBe(400);
      expect((await exchange(one.assertion, p)).body.error_description).toMatch(
        /session/
      );
      expect(
        (
          await exchange(
            one.assertion,
            (
              await prove(a.vid, one.assertion, {
                audience: "https://other.example",
              })
            ).params
          )
        ).status
      ).toBe(400);
      const [x, y] = [
        (await prove(a.vid, one.assertion)).params,
        (await prove(a.vid, one.assertion)).params,
      ];
      expect(
        (
          await exchange(one.assertion, {
            ...x,
            vaultysid_proof: y.vaultysid_proof,
          })
        ).status
      ).toBe(400);
      expect(
        (
          await exchange(one.assertion, {
            ...x,
            vaultysid_session: y.vaultysid_session,
          })
        ).status
      ).toBe(400);
      expect(
        (await prove(a.vid, one.assertion, { service: "auth" })).opened.status
      ).toBe(400);
      expect(
        (await exchange(one.assertion, { vaultysid_proof: x.vaultysid_proof }))
          .body.error
      ).toBe("invalid_request");
    });

    it("cannot open an exchange with an old completed one", async () => {
      const a = await agent();
      const { assertion } = await issueWagFor(a.did, {});
      const { params } = await prove(a.vid, assertion);
      expect(
        (await postJson(challenge, { challenge: params.vaultysid_challenge }))
          .status
      ).toBe(400);
    });

    it("use a grant once, even sent many times at once", async () => {
      const a = await agent();
      const { assertion } = await issueWagFor(a.did, {});
      const proofs = await Promise.all(
        Array.from({ length: 12 }, () => prove(a.vid, assertion))
      );
      const results = await Promise.all(
        proofs.map((p) => exchange(assertion, p.params))
      );
      expect(results.filter((r) => r.status === 200)).toHaveLength(1);
      expect(await prisma.issuedToken.count()).toBe(1);
    });

    it("get a grant only for a registered audience, and only with a usable permission", async () => {
      const a = await agent();
      await expect(
        issueWagFor(a.did, { audience: "https://unknown.example" })
      ).rejects.toMatchObject({ code: "invalid_target" });
      await expect(issueWagFor(a.did, { audience: API })).rejects.toMatchObject(
        { code: "invalid_target" }
      );
      await db.TokenAudienceDAO.create({
        kind: "authorization_server",
        name: "Partner",
        url: "https://as.example",
        createdBy: "t",
      });
      const { assertion } = await issueWagFor(a.did, {
        audience: "https://as.example",
        scope: "api_call",
      });
      const { claims } = await verifyWag(assertion, {
        registrations: [
          { id: "x", issuer: ISSUER, keys: await keys.getPublicKeys() },
        ],
        audiences: ["https://as.example"],
      });
      expect(claims).toMatchObject({
        subject: a.did,
        vid: vidThumbprint(a.vid),
        scope: ["api_call"],
      });
      expect((await exchange(assertion)).status).toBe(400);
      await db.CapabilityCertificateDAO.revoke(a.cert.id, "t", "t");
      await expect(issueWagFor(a.did, {})).rejects.toMatchObject({
        reason: "no_rights",
      });
    });

    it("lose access at once by revocation or kill switch, even with a grant in hand", async () => {
      const [a, b] = [await agent(), await agent()];
      const [ga, gb] = [
        await issueWagFor(a.did, {}),
        await issueWagFor(b.did, {}),
      ];
      await db.CapabilityCertificateDAO.revoke(a.cert.id, "t", "t");
      expect(
        (
          await exchange(
            ga.assertion,
            (await prove(a.vid, ga.assertion)).params
          )
        ).body.error_description
      ).toMatch(/no usable permission/);
      await db.KillSwitchDAO.arm({
        id: "global",
        scopeType: "global",
        workspaceId: null,
        reason: "drill",
        armedBy: "t",
      } as never);
      invalidateKillSwitchCache();
      expect(
        (
          await exchange(
            gb.assertion,
            (await prove(b.vid, gb.assertion)).params
          )
        ).body.error_description
      ).toMatch(/Suspended/);
      await expect(issueWagFor(b.did, {})).rejects.toMatchObject({
        reason: "no_rights",
      });
    });

    it("cannot widen the scope", async () => {
      const a = await agent();
      const ask = async (granted: string, requested: string) => {
        const { assertion } = await issueWagFor(a.did, { scope: granted });
        return exchange(assertion, {
          ...(await prove(a.vid, assertion)).params,
          scope: requested,
        });
      };
      const ok = await ask("api_call file_read", "file_read");
      expect(
        (await check(ok.body.access_token)).certificates[0].capabilities
      ).toEqual(["file_read"]);
      expect((await ask("api_call", "file_read")).body.error).toBe(
        "invalid_scope"
      );
      expect((await ask("mail_send", "")).status).toBe(400);
    });

    it("need a registered service that may receive tokens", async () => {
      const a = await agent();
      const { assertion } = await issueWagFor(a.did, {});
      expect(
        (
          await exchange(assertion, {
            ...(await prove(a.vid, assertion)).params,
            resource: "https://evil.example",
          })
        ).body.error
      ).toBe("invalid_target");
      expect(
        (
          await exchange(assertion, {
            ...(await prove(a.vid, assertion)).params,
            resource: "",
          })
        ).body.error
      ).toBe("invalid_target");
    });

    it("get no offline token under a policy that forbids cached status", async () => {
      const ws = await db.WorkspaceDAO.create({
        id: "strict",
        name: "Strict",
        slug: "strict",
      });
      await prisma.workspace.update({
        where: { id: ws.id },
        data: { certStapleTtlSeconds: 0 },
      });
      const a = await agent(["api_call"], { workspaceId: ws.id });
      const { assertion } = await issueWagFor(a.did, {});
      expect(
        (await exchange(assertion, (await prove(a.vid, assertion)).params)).body
          .error
      ).toBe("invalid_target");
      const live = await db.TokenAudienceDAO.create({
        name: "Live",
        url: "https://live.example",
        introspectSecretHash: newIntrospectSecret().hash,
        createdBy: "t",
      });
      const again = await issueWagFor(a.did, {});
      expect(
        (
          await exchange(again.assertion, {
            ...(await prove(a.vid, again.assertion)).params,
            resource: live.url,
          })
        ).status
      ).toBe(200);
    });
  });

  describe("agents of other platforms", () => {
    it("are admitted at first sight with the default capabilities, as vouched", async () => {
      await platform();
      const res = await exchange(await foreignWag());
      expect(res.body.token_type).toBe("Bearer");
      const t = await check(res.body.access_token);
      expect(t).toMatchObject({
        assurance: "vouched",
        certificates: [{ capabilities: ["api_call"] }],
      });
      expect(t.subject).toMatch(/^urn:wag:/);
      expect(await db.ActorDAO.findByDid(t.subject)).toMatchObject({
        kind: "external",
        name: "Bot",
      });
      expect(await events("external_agent.admitted")).toHaveLength(1);
      expect((await exchange(await foreignWag())).status).toBe(200);
      expect(await prisma.actor.count({ where: { kind: "external" } })).toBe(1);
    });

    it("may prove a VaultysID, and must once their grant names one", async () => {
      await platform();
      const vid = await newVid();
      const assertion = await foreignWag({ vid: vidThumbprint(vid) });
      expect((await exchange(assertion)).status).toBe(400);
      expect(await prisma.actor.count()).toBe(0);
      const res = await exchange(
        assertion,
        (await prove(vid, assertion)).params
      );
      expect((await check(res.body.access_token)).assurance).toBe("verified");
    });

    it("never receive a capability reserved for proven identities on their platform's word", async () => {
      await db.CustomCapabilityDAO.create({
        name: "acme:pay",
        label: "Pay",
        requiresVerified: true,
        createdBy: "t",
      });
      await platform({ defaultCapabilities: ["api_call", "acme:pay"] });
      const vouched = await check(
        (await exchange(await foreignWag())).body.access_token
      );
      expect(vouched.certificates.flatMap((c) => c.capabilities)).toEqual([
        "api_call",
      ]);
      const vid = await newVid();
      const bound = await foreignWag({ vid: vidThumbprint(vid) });
      const verified = await check(
        (await exchange(bound, (await prove(vid, bound)).params)).body
          .access_token
      );
      expect(verified.certificates.flatMap((c) => c.capabilities)).toEqual([
        "api_call",
        "acme:pay",
      ]);
    });

    it("are refused alike whether the issuer is unknown, paused, or the signature false", async () => {
      const wrong = (await generateSigningKey("p1")).signing;
      const unknown = await exchange(await foreignWag());
      await platform();
      const forged = await exchange(await foreignWag({ key: wrong }));
      await prisma.trustedIssuer.updateMany({ data: { isActive: false } });
      const paused = await exchange(await foreignWag());
      expect(unknown.status).toBe(400);
      expect(forged.body).toEqual(unknown.body);
      expect(paused.body).toEqual(unknown.body);
      expect(await prisma.actor.count()).toBe(0);
      expect(await prisma.usedAssertion.count()).toBe(0);
      // Nor do they let a stranger fill the audit log.
      expect(await events("token.refused")).toHaveLength(0);
    });

    it("cannot pass for one of ours", async () => {
      const a = await agent();
      await platform();
      // Our DID as a subject is just that platform's name for its own agent.
      const t = await check(
        (await exchange(await foreignWag({ subject: a.did }))).body.access_token
      );
      expect(t.subject).not.toBe(a.did);
      // Our URL registered as if it were a platform changes nothing.
      await platform({ issuer: ISSUER });
      expect(
        (await exchange(await foreignWag({ issuer: ISSUER, subject: a.did })))
          .status
      ).toBe(400);
    });

    it("of two customers of one issuer are kept apart, and a third customer's stay out", async () => {
      // Signed by hand: `signWag` has no reason to add another platform's claims.
      const wag = async (org?: string) => {
        const [head, body] = (await foreignWag({ subject: "same" })).split(".");
        const claims = {
          ...JSON.parse(Buffer.from(body, "base64url").toString()),
          ...(org ? { org } : {}),
        };
        const input = `${head}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}`;
        const key = createPrivateKey({
          key: platformPrivateJwk as never,
          format: "jwk",
        });
        return `${input}.${sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
      };
      await platform({ tenantClaimName: "org", tenantClaimValue: "1" });
      await platform({ tenantClaimName: "org", tenantClaimValue: "2" });
      const subjects = [];
      for (const org of ["1", "2"])
        subjects.push(
          (await check((await exchange(await wag(org))).body.access_token))
            .subject
        );
      expect(new Set(subjects).size).toBe(2);
      expect((await exchange(await wag("3"))).status).toBe(400);
      expect((await exchange(await wag())).status).toBe(400);
    });

    it("respect the limit, even arriving together", async () => {
      await platform({ maxAgents: 3 });
      const wags = await Promise.all(
        Array.from({ length: 12 }, (_, i) => foreignWag({ subject: `s${i}` }))
      );
      const results = await Promise.all(wags.map((w) => exchange(w)));
      expect(results.filter((r) => r.status === 200)).toHaveLength(3);
      expect(await prisma.actor.count()).toBe(3);
      expect(await prisma.capabilityCertificate.count()).toBe(3);
      expect(await events("external_agent.cap_reached")).toHaveLength(1);
    });

    it("are created once when first seen twice at the same time", async () => {
      await platform();
      const wags = await Promise.all(
        Array.from({ length: 8 }, () => foreignWag())
      );
      expect(
        (await Promise.all(wags.map((w) => exchange(w)))).map((r) => r.status)
      ).toEqual(Array(8).fill(200));
      expect(await prisma.actor.count()).toBe(1);
      expect(await events("external_agent.admitted")).toHaveLength(1);
    });

    it("stay out once revoked or deleted, even if the platform is trusted anew", async () => {
      const row = await platform();
      const did = (
        await check((await exchange(await foreignWag())).body.access_token)
      ).subject;
      const [cert] = await db.CapabilityCertificateDAO.list({
        agentDid: did,
        status: "active",
      });
      await db.CapabilityCertificateDAO.revoke(cert.id, "t", "t");
      expect((await exchange(await foreignWag())).status).toBe(400);
      await prisma.actor.delete({ where: { did } });
      expect(
        (await exchange(await foreignWag())).body.error_description
      ).toMatch(/removed/);
      await db.TrustedIssuerDAO.delete(row.id);
      await platform();
      expect(
        (await exchange(await foreignWag())).body.error_description
      ).toMatch(/removed/);
      expect(await db.ExternalIdentityDAO.forget(did)).toBe(true);
      expect((await exchange(await foreignWag())).status).toBe(200);
    });

    it("get nothing from an empty profile until an admin grants something", async () => {
      await platform({ defaultCapabilities: [] });
      expect(
        (await exchange(await foreignWag({ subject: "unprivileged" }))).body
          .error_description
      ).toMatch(/administrator must grant/);
      const [actor] = await prisma.actor.findMany();
      await issueAdminGrant({
        agentDid: actor.did,
        workspaceId: null,
        capabilities: ["api_call"],
        expiresAt: null,
        issuedBy: "t",
      });
      expect(
        (await exchange(await foreignWag({ subject: "unprivileged" }))).status
      ).toBe(200);
      expect(await events("token.refused")).toHaveLength(1);
    });
  });

  describe("workloads of other systems", () => {
    const CI = "https://token.ci.example";
    const JOB = "repo:acme/app:ref:refs/heads/main";
    const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const ciJwks = {
      keys: [
        {
          ...(pair.publicKey.export({ format: "jwk" }) as Json),
          kid: "r1",
          alg: "RS256",
        },
      ],
    };
    /** What GitHub Actions gives a job. */
    function ciToken(claims: Json = {}) {
      const now = Math.floor(Date.now() / 1000);
      const input = [
        { alg: "RS256", kid: "r1", typ: "JWT" },
        { iss: CI, sub: JOB, aud: ISSUER, iat: now, exp: now + 300, ...claims },
      ]
        .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
        .join(".");
      return `${input}.${sign("sha256", Buffer.from(input), pair.privateKey).toString("base64url")}`;
    }
    const swap = (subjectToken: string, extra: Record<string, string> = {}) =>
      postForm(token, {
        grant_type: TOKEN_EXCHANGE_GRANT_TYPE,
        subject_token: subjectToken,
        subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
        ...extra,
      });
    const map = (actorDid: string, extra: Json = {}) =>
      db.WorkloadIdentityDAO.create({
        issuer: CI,
        subject: JOB,
        staticJwks: ciJwks,
        actorDid,
        createdBy: "t",
        ...extra,
      } as never);

    it("exchange their token for a grant, then a vouched token of the Actor they stand for", async () => {
      const a = await agent();
      await map(a.did);
      const swapped = await swap(ciToken());
      expect(swapped.body).toMatchObject({
        issued_token_type: "urn:ietf:params:oauth:token-type:wag",
        token_type: "N_A",
      });
      const res = await exchange(swapped.body.access_token);
      expect(res.body.token_type).toBe("Bearer");
      expect(await check(res.body.access_token)).toMatchObject({
        subject: a.did,
        assurance: "vouched",
        confirmation: undefined,
      });
      // The grant is single-use, the workload's own token is not.
      expect((await exchange(swapped.body.access_token)).status).toBe(400);
      expect((await swap(ciToken())).status).toBe(200);
    });

    it("are refused alike when unknown or forged, and told what to fix once genuine", async () => {
      const unmapped = await swap(ciToken());
      const a = await agent();
      await map(a.did);
      const [head, body] = ciToken().split(".");
      const forged = await swap(`${head}.${body}.${"A".repeat(342)}`);
      const otherJob = await swap(
        ciToken({ sub: "repo:acme/app:pull_request" })
      );
      expect(unmapped.status).toBe(400);
      expect(unmapped.body.error).toBe("invalid_request");
      expect(forged.body).toEqual(unmapped.body);
      expect(otherJob.body).toEqual(unmapped.body);
      expect(await events("token.refused")).toHaveLength(0);

      expect(
        (await swap(ciToken({ aud: "https://api.example" }))).body
          .error_description
      ).toContain(ISSUER);
      expect((await swap(ciToken({ exp: 1 }))).body.error_description).toMatch(
        /expired/
      );
      // Not a workload token at all: our own access token, or a grant.
      expect((await swap(await foreignWag())).status).toBe(400);
      expect(
        (await swap(ciToken(), { actor_token: "x" })).body.error_description
      ).toMatch(/behalf/);
      expect(
        (await swap(ciToken(), { audience: "https://x.example" })).body.error
      ).toBe("invalid_target");
    });

    it("never receive a capability reserved for proven identities", async () => {
      await db.CustomCapabilityDAO.create({
        name: "acme:pay",
        label: "Pay",
        requiresVerified: true,
        createdBy: "t",
      });
      const only = await agent(["acme:pay"]);
      await map(only.did);
      expect((await swap(ciToken())).body.error).toBe("invalid_grant");
    });

    it("lose access when the mapping goes, even with a grant or a token in hand", async () => {
      const a = await agent();
      const row = await map(a.did);
      const { secret, hash } = newIntrospectSecret();
      const live = await db.TokenAudienceDAO.create({
        name: "Live",
        url: "https://live.example",
        introspectSecretHash: hash,
        createdBy: "t",
      });
      const issued = await exchange((await swap(ciToken())).body.access_token, {
        resource: live.url,
      });
      const ask = async () =>
        (
          await postForm(
            introspection,
            { token: issued.body.access_token },
            {
              authorization: `Basic ${Buffer.from(`${live.id}:${secret}`).toString("base64")}`,
            }
          )
        ).body.active;
      expect(await ask()).toBe(true);
      const pending = (await swap(ciToken())).body.access_token;
      await db.WorkloadIdentityDAO.delete(row.id);
      expect(await ask()).toBe(false);
      expect((await exchange(pending)).status).toBe(400);
      expect((await swap(ciToken())).status).toBe(400);
    });

    it("may stand for a new Actor, which goes with it", async () => {
      const did = "urn:uuid:6b1f0a0e-0000-4000-8000-000000000000";
      await db.WorkloadIdentityDAO.create(
        {
          issuer: CI,
          subject: JOB,
          staticJwks: ciJwks,
          actorDid: did,
          createdBy: "t",
        } as never,
        { did, name: "Release job", kind: "workload" }
      );
      // Holds nothing until an admin grants something.
      expect((await swap(ciToken())).body.error).toBe("invalid_grant");
      await issueAdminGrant({
        agentDid: did,
        workspaceId: null,
        capabilities: ["api_call"],
        expiresAt: Date.now() + 3_600_000,
        issuedBy: "test",
      });
      const res = await exchange((await swap(ciToken())).body.access_token);
      expect((await check(res.body.access_token)).subject).toBe(did);
      await db.ActorDAO.delete(did);
      expect(await db.WorkloadIdentityDAO.find(CI, JOB)).toBeNull();
    });
  });

  describe("introspection", () => {
    async function liveService(serviceUrl: string) {
      const { secret, hash } = newIntrospectSecret();
      const row = await db.TokenAudienceDAO.create({
        name: "Live",
        url: serviceUrl,
        introspectSecretHash: hash,
        createdBy: "t",
      });
      return {
        row,
        auth: {
          authorization: `Basic ${Buffer.from(`${row.id}:${secret}`).toString("base64")}`,
        },
      };
    }

    it("answers registered services, about their own tokens only, and live", async () => {
      const a = await agent();
      const [mine, other] = [
        await liveService("https://live.example"),
        await liveService("https://other.example"),
      ];
      const { assertion } = await issueWagFor(a.did, {});
      const { access_token } = (
        await exchange(assertion, {
          ...(await prove(a.vid, assertion)).params,
          resource: mine.row.url,
        })
      ).body;
      const ask = async (auth: Json, value = access_token) =>
        postForm(introspection, { token: value }, auth);
      expect((await ask(mine.auth)).body).toMatchObject({
        active: true,
        sub: a.did,
        token_type: "VaultysID",
      });
      expect((await ask(other.auth)).body).toEqual({ active: false });
      expect((await ask(mine.auth, "junk")).body).toEqual({ active: false });
      for (const auth of [
        {},
        { authorization: "Bearer x" },
        {
          authorization: `Basic ${Buffer.from(`${mine.row.id}:bad`).toString("base64")}`,
        },
      ]) {
        expect((await ask(auth)).status).toBe(401);
      }
      await db.CapabilityCertificateDAO.revoke(a.cert.id, "t", "t");
      expect((await ask(mine.auth)).body).toEqual({ active: false });
    });

    it("says no once the platform is paused", async () => {
      const row = await platform();
      const live = await liveService("https://live.example");
      const { access_token } = (
        await exchange(await foreignWag(), { resource: live.row.url })
      ).body;
      const ask = async () =>
        (await postForm(introspection, { token: access_token }, live.auth)).body
          .active;
      expect(await ask()).toBe(true);
      await db.TrustedIssuerDAO.update(row.id, { isActive: false });
      expect(await ask()).toBe(false);
    });
  });

  describe("the inspector", () => {
    const statuses = (r: Awaited<ReturnType<typeof inspectToken>>) =>
      Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
    const failed = (r: Awaited<ReturnType<typeof inspectToken>>) =>
      r.checks.filter((c) => c.status === "fail").map((c) => c.id);
    async function tokenFor(a: Awaited<ReturnType<typeof agent>>) {
      const { assertion } = await issueWagFor(a.did, {});
      return (await exchange(assertion, (await prove(a.vid, assertion)).params))
        .body.access_token as string;
    }
    afterEach(() => vi.useRealTimers());

    it("passes a good access token, however it was pasted", async () => {
      const a = await agent();
      const r = await inspectToken(`\n VaultysID ${await tokenFor(a)} \n`);
      expect(r).toMatchObject({
        kind: "access_token",
        valid: true,
        actor: { did: a.did },
        certificates: [{ id: a.cert.id }],
      });
      expect(statuses(r)).toEqual({
        format: "pass",
        issuer: "pass",
        signature: "pass",
        audience: "pass",
        time: "pass",
        contents: "pass",
        agent: "pass",
        rights: "pass",
        holder: "note",
      });
    });

    it("says an expired token is only expired, and still checks the rest", async () => {
      const a = await agent();
      const jwt = await tokenFor(a);
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 600_000 });
      const r = await inspectToken(jwt);
      expect(failed(r)).toEqual(["time"]);
      expect(r.summary).toMatch(/Expired.*Nothing else/);
      await db.CapabilityCertificateDAO.revoke(a.cert.id, "t", "t");
      expect(failed(await inspectToken(jwt))).toEqual(["time", "rights"]);
    });

    it("points at what was withdrawn: the service, the right, or everything", async () => {
      const a = await agent();
      const jwt = await tokenFor(a);
      await prisma.killSwitch.create({
        data: {
          id: "global",
          scopeType: "global",
          reason: "drill",
          armedBy: "t",
        },
      });
      invalidateKillSwitchCache();
      const stopped = await inspectToken(jwt);
      expect(failed(stopped)).toEqual(["rights"]);
      expect(stopped.checks.find((c) => c.id === "rights")?.detail).toMatch(
        /Kill switch.*drill/
      );
      await prisma.killSwitch.deleteMany();
      invalidateKillSwitchCache();
      await prisma.tokenAudience.deleteMany();
      expect(failed(await inspectToken(jwt))).toEqual(["audience"]);
    });

    it("stops at an altered token, and believes nothing in it", async () => {
      const a = await agent();
      const [h, p, s] = (await tokenFor(a)).split(".");
      const claims = JSON.parse(Buffer.from(p, "base64url").toString());
      const altered = `${h}.${Buffer.from(JSON.stringify({ ...claims, sub: "x" })).toString("base64url")}.${s}`;
      const r = await inspectToken(altered);
      expect(failed(r)).toEqual(["signature"]);
      expect(statuses(r).rights).toBe("skipped");
      expect(r.actor).toBeNull();
      expect(r.certificates).toEqual([]);
    });

    it("recognises what is not a token", async () => {
      for (const junk of ["hello", "a.b.c", `${"x".repeat(40_000)}.a.b`])
        expect(await inspectToken(junk)).toMatchObject({
          kind: "unknown",
          valid: false,
        });
    });

    it("previews a platform's grant without spending it or admitting anyone", async () => {
      await platform();
      const wag = await foreignWag();
      const r = await inspectToken(wag);
      expect(r).toMatchObject({ kind: "grant", valid: true });
      expect(statuses(r).agent).toBe("note");
      expect(await prisma.actor.count()).toBe(0);
      expect(await prisma.usedAssertion.count()).toBe(0);
      expect((await exchange(wag)).status).toBe(200);
      expect(failed(await inspectToken(wag))).toEqual(["unused"]);
    });

    it("tells an unknown issuer from a paused one, which the endpoint never does", async () => {
      const issuerSays = async () =>
        (await inspectToken(await foreignWag())).checks.find(
          (c) => c.id === "issuer"
        );
      expect(await issuerSays()).toMatchObject({
        status: "fail",
        detail: expect.stringMatching(/not a trusted platform/),
      });
      const row = await platform();
      await db.TrustedIssuerDAO.update(row.id, { isActive: false });
      expect(await issuerSays()).toMatchObject({
        status: "fail",
        detail: "Acme is paused.",
      });
    });

    it("leaves no trace of the token", async () => {
      const jwt = await tokenFor(await agent());
      const before = await prisma.auditLogEntry.count();
      await inspectToken(jwt);
      expect(await prisma.auditLogEntry.count()).toBe(before);
    });
  });

  describe("the Actor page's three lines", () => {
    const actorOf = async (did: string) => (await db.ActorDAO.findByDid(did))!;

    it("describe one of ours", async () => {
      const a = await agent();
      expect(await describeActorIdentity(await actorOf(a.did))).toEqual({
        issuedBy: { by: "us" },
        keyProven: "on-record",
        allowed: ["api_call", "file_read"].map((name) => ({
          name,
          limited: false,
          withheld: false,
        })),
        blocked: null,
      });
      await db.CapabilityCertificateDAO.revoke(a.cert.id, "t", "t");
      expect(
        (await describeActorIdentity(await actorOf(a.did))).allowed
      ).toEqual([]);
    });

    it("describe an outside agent, what its tokens leave out, and its platform's pause", async () => {
      await db.CustomCapabilityDAO.create({
        name: "acme:pay",
        label: "Pay",
        requiresVerified: true,
        createdBy: "t",
      });
      const row = await platform({
        defaultCapabilities: ["api_call", "acme:pay"],
      });
      const did = (
        await check((await exchange(await foreignWag())).body.access_token)
      ).subject;
      const now = await describeActorIdentity(await actorOf(did));
      expect(now).toMatchObject({
        issuedBy: { by: "platform", name: "Acme", accepted: true },
        keyProven: "no",
        blocked: null,
      });
      expect(now.allowed.filter((c) => c.withheld).map((c) => c.name)).toEqual([
        "acme:pay",
      ]);
      await db.TrustedIssuerDAO.update(row.id, { isActive: false });
      expect((await describeActorIdentity(await actorOf(did))).blocked).toMatch(
        /paused/
      );
    });

    it("list tokens by Actor and by certificate", async () => {
      const [a, b] = [await agent(), await agent()];
      for (const x of [a, b]) {
        const { assertion } = await issueWagFor(x.did, {});
        await exchange(assertion, (await prove(x.vid, assertion)).params);
      }
      const list = db.TokenRecordDAO.listIssued;
      expect(await list(9)).toHaveLength(2);
      expect(
        (await list(9, { subject: a.did, certId: a.cert.id })).map(
          (t) => t.subject
        )
      ).toEqual([a.did]);
      expect(await list(9, { subject: a.did, certId: b.cert.id })).toEqual([]);
    });
  });

  describe("signing keys", () => {
    it("rotate without breaking a token, and are never stored in clear", async () => {
      const a = await agent();
      const { assertion } = await issueWagFor(a.did, {});
      const { access_token } = (
        await exchange(assertion, (await prove(a.vid, assertion)).params)
      ).body;
      const { kid } = await keys.rotateSigningKey("t");
      await expect(keys.rotateSigningKey("t")).rejects.toThrow(/already/);
      expect((await keys.getPublicKeys()).keys).toHaveLength(2);
      expect((await keys.getSigningKey()).kid).not.toBe(kid);
      await expect(check(access_token)).resolves.toBeDefined();
      for (const row of await db.SigningKeyDAO.list()) {
        expect(row.publicJwk).not.toHaveProperty("d");
        expect(row.privateKeyEnc).not.toMatch(/"d"|kty/);
      }
    });

    it("can all be replaced at once after a leak", async () => {
      const a = await agent();
      const { assertion } = await issueWagFor(a.did, {});
      const { params } = await prove(a.vid, assertion);
      await keys.replaceSigningKeys("t");
      expect((await exchange(assertion, params)).status).toBe(400);
      expect((await keys.getPublicKeys()).keys).toHaveLength(1);
    });
  });

  it("gives a signed-in human a token bound to them, without a grant", async () => {
    expect((await postJson(session, { resource: API })).status).toBe(401);
    const human = await agent(["knowledge_search"], { kind: "human" });
    signedIn.did = human.did;
    const res = await postJson(session, { resource: API });
    expect(await check(res.body.access_token)).toMatchObject({
      subject: human.did,
      assurance: "verified",
      confirmation: { vid: vidThumbprint(human.vid) },
    });
    await expect(issueWagFor(human.did, {})).rejects.toMatchObject({
      reason: "not_eligible",
    });
    signedIn.did = (await agent()).did;
    expect((await postJson(session, { resource: API })).status).toBe(400);
  });

  it("publishes metadata that names the server's VaultysID", async () => {
    expect((await read(await metadata())).body).toMatchObject({
      issuer: ISSUER,
      token_endpoint: `${ISSUER}/oauth/token`,
      vaultysid_did: server.did,
    });
    expect((await postForm(token, { grant_type: "password" })).body.error).toBe(
      "unsupported_grant_type"
    );
  });

  describe("over the WebSocket", () => {
    let http: Server;
    let ws: InstanceType<typeof ControlPlaneWSServer>;
    const sockets: WebSocket[] = [];
    beforeAll(async () => {
      http = createServer();
      ws = new ControlPlaneWSServer(new WebSocketServer({ server: http }));
      await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    });
    afterAll(() => {
      sockets.forEach((s) => s.terminate());
      http.close();
    });

    async function connect(vid: VaultysId, kind = "openclaw") {
      const ws = new WebSocket(
        `ws://127.0.0.1:${(http.address() as AddressInfo).port}`
      );
      sockets.push(ws);
      const inbox: Json[] = [];
      const waiting: (() => void)[] = [];
      ws.on("message", (d) => {
        inbox.push(JSON.parse(d.toString()));
        waiting.splice(0).forEach((w) => w());
      });
      await new Promise((r) => ws.once("open", r));
      const next = async (...types: string[]) => {
        for (;;) {
          const i = inbox.findIndex((m) => types.includes(m.type));
          if (i >= 0) return inbox.splice(i, 1)[0];
          await new Promise<void>((r) => waiting.push(r));
        }
      };
      const send = (type: string, payload: unknown) => {
        const messageId = crypto.randomUUID();
        ws.send(
          JSON.stringify({ type, messageId, timestamp: Date.now(), payload })
        );
        return messageId;
      };
      send("register", { name: "helper", kind });
      const first = await next("auth_challenge", "auth_failed");
      if (first.type === "auth_failed")
        return { failed: true as const, send, next, done: new Uint8Array() };
      const { sessionId } = first.payload;
      const mine = new Challenger(vid);
      mine.createChallenge("p2p", "auth", 0);
      send("auth_challenge", {
        sessionId,
        data: Buf.from(mine.getCertificate()).toString("base64"),
      });
      await mine.update(
        Buf.from((await next("auth_challenge")).payload.data, "base64")
      );
      const done = new Uint8Array(mine.getCertificate());
      send("auth_challenge", {
        sessionId,
        data: Buffer.from(done).toString("base64"),
      });
      await next("auth_complete", "registration_pending");
      return { failed: false as const, send, next, done };
    }

    it("issues a grant, then a token proven by the connection itself", async () => {
      const a = await agent();
      const c = await connect(a.vid);
      const asked = c.send("wag_request", {});
      const wag = await c.next("wag_issued", "token_failed");
      expect(wag.payload.inReplyTo).toBe(asked);
      const { assertion } = wag.payload;
      const proof = await signVaultysIdProof(a.vid, {
        assertion,
        challenge: c.done,
        audience: ISSUER,
      });
      c.send("access_token_request", { assertion, proof, resource: API });
      const got = await c.next("access_token_issued", "token_failed");
      expect((await check(got.payload.access_token)).subject).toBe(a.did);
    });

    it("refuses another agent's grant, and a proof made for another connection", async () => {
      const [a, b] = [await agent(), await agent()];
      const [ca, cb] = [await connect(a.vid), await connect(b.vid)];
      ca.send("wag_request", {});
      const { assertion } = (await ca.next("wag_issued")).payload;
      const byB = await signVaultysIdProof(b.vid, {
        assertion,
        challenge: cb.done,
        audience: ISSUER,
      });
      cb.send("access_token_request", { assertion, proof: byB, resource: API });
      expect(
        (await cb.next("access_token_issued", "token_failed")).payload.error
      ).toBe("invalid_grant");
      const elsewhere = await signVaultysIdProof(a.vid, {
        assertion,
        challenge: cb.done,
        audience: ISSUER,
      });
      ca.send("access_token_request", {
        assertion,
        proof: elsewhere,
        resource: API,
      });
      expect(
        (await ca.next("access_token_issued", "token_failed")).payload.error
      ).toBe("invalid_grant");
    });

    describe("a host that enforces for itself", () => {
      const host = (capabilities?: string[], extra: Json = {}) =>
        agent(capabilities, { kind: "harness", ...extra });
      type Client = Awaited<ReturnType<typeof connect>>;
      const pushed = async (c: Client) => {
        const { grantToken } = (await c.next("actor_config")).payload;
        return verifyHostGrant(grantToken, { controlPlane: server });
      };

      it("receives its newest certificate, whatever its format, and renews on demand", async () => {
        const a = await host(["file_read"]);
        // What an approval leaves in the ledger.
        await prisma.capabilityCertificate.update({
          where: { id: a.cert.id },
          data: { certFormat: "challenger", requestCertificate: null },
        });
        const c = await connect(a.vid, "harness");
        const first = await pushed(c);
        expect(first.subject).toBe(a.did);
        expect(first.confirmation?.vid).toBe(vidThumbprint(a.vid));
        expect(first.certificates.map((x) => [x.id, x.capabilities])).toEqual([
          [a.cert.id, ["file_read"]],
        ]);

        const newer = await issueAdminGrant({
          agentDid: a.did,
          capabilities: ["code_execution"] as never,
          resourceLimits: { allowedDomains: ["api.example.com"] },
          expiresAt: null,
          issuedBy: "test",
        });
        c.send("actor_config_request", {});
        const renewed = await pushed(c);
        expect(renewed.sealedAt).toBeGreaterThan(first.sealedAt);
        expect(renewed.certificates).toHaveLength(1);
        expect(renewed.certificates[0]).toMatchObject({
          id: newer.id,
          resourceLimits: { allowedDomains: ["api.example.com"] },
        });
      });

      it("is told at once that it has no right left", async () => {
        const a = await host();
        const c = await connect(a.vid, "harness");
        expect((await pushed(c)).certificates).toHaveLength(1);
        await db.CapabilityCertificateDAO.revoke(a.cert.id, "test", "gone");
        await ws.pushActorConfig(a.did);
        expect((await pushed(c)).certificates).toEqual([]);
      });

      it("does not get an older right back when the newest is emptied", async () => {
        const a = await host(["file_read"]);
        await db.CustomCapabilityDAO.create({
          name: "acme:deploy",
          label: "Deploy",
          description: "",
          createdBy: "test",
        } as never);
        await issueAdminGrant({
          agentDid: a.did,
          capabilities: ["acme:deploy"] as never,
          expiresAt: null,
          issuedBy: "test",
        });
        const c = await connect(a.vid, "harness");
        expect((await pushed(c)).certificates[0].capabilities).toEqual([
          "acme:deploy",
        ]);
        await prisma.customCapability.deleteMany();
        db.CustomCapabilityDAO.invalidateCache();
        c.send("actor_config_request", {});
        expect((await pushed(c)).certificates).toEqual([]);
      });

      it("loses its rights before a kill switch disconnects it", async () => {
        const a = await host();
        const c = await connect(a.vid, "harness");
        await pushed(c);
        const row = await prisma.killSwitch.create({
          data: {
            id: "global",
            scopeType: "global",
            reason: "incident",
            armedBy: "test",
          } as never,
        });
        invalidateKillSwitchCache();
        expect(await ws.notifyKillSwitchArmed(row)).toBeGreaterThan(0);
        await c.next("kill_switch");
        expect((await pushed(c)).certificates).toEqual([]);
      });

      it("is the only kind to receive one", async () => {
        const a = await agent();
        const c = await connect(a.vid);
        expect((await c.next("actor_config")).payload.grantToken).toBeNull();
        c.send("actor_config_request", {});
        expect((await c.next("actor_config", "error")).type).toBe("error");
      });
    });

    it("answers nothing to an Actor awaiting approval, nor lets one claim to be external", async () => {
      const c = await connect(await newVid());
      c.send("wag_request", {});
      expect((await c.next("wag_issued", "error")).type).toBe("error");
      expect((await connect(await newVid(), "external")).failed).toBe(true);
    });
  });
});
