import { readFileSync } from "node:fs";
import { decodeJwt } from "jose";
import type { AgentCapability } from "@vaultysclaw/policy";
import { resolvePermission, type CapabilityCertificateLite, type RequestedAction } from "@vaultysclaw/trust";
import { beforeAll, describe, expect, it } from "vitest";
import {
  assertVidHolder, certificatesFromDetails, generateSigningKey, importSigningKey, issueAccessToken, plainScope,
  selectGrants, signWag, verifyAccessToken, vidThumbprint, WagError, type KeySet, type SigningKey,
} from "../src";
import { signJwt } from "../src/keys";
import { cert, ISSUER, machine, NOW, refuses } from "./helpers";

const API = "https://api.example.com/payments";
let key: SigningKey;
let keys: KeySet;

beforeAll(async () => {
  const k = await generateSigningKey("k1");
  key = await importSigningKey(k.privateJwk);
  keys = { keys: [k.publicJwk] };
});

const issue = (over: Partial<Parameters<typeof issueAccessToken>[0]> = {}) =>
  issueAccessToken({
    issuer: ISSUER, subject: "did:vaultys:agent", audience: API, key, assurance: "verified",
    certificates: [cert()], lifetimeSeconds: 60, now: NOW, ...over,
  });
const verify = (token: string, over: Partial<Parameters<typeof verifyAccessToken>[1]> = {}) =>
  verifyAccessToken(token, { keys, issuer: ISSUER, audience: API, now: NOW, ...over });
const caps = (...c: string[]) => c as AgentCapability[];

describe("access token", () => {
  it("carries the ledger's rights to a decision", async () => {
    const agent = await machine();
    const { token, expiresIn, scope } = await issue({
      confirmation: { vid: vidThumbprint(agent) }, workspace: "banque-paiements",
    });
    expect(expiresIn).toBe(60);
    expect(scope).toBe("paiement:preparer");
    const t = await verify(token);
    expect(t).toMatchObject({ assurance: "verified", workspace: "banque-paiements", audience: API });
    assertVidHolder(t, agent);
    const impostor = await machine();
    await refuses("wrong_holder", () => assertVidHolder(t, impostor));
    expect(resolvePermission({ capability: caps("paiement:preparer")[0] }, t.certificates, NOW)).toEqual({
      allowed: true, grantingCertId: "c1",
    });
    expect(resolvePermission({ capability: caps("paiement:liberer")[0] }, t.certificates, NOW).allowed).toBe(false);
  });

  it("does not accept a bearer or DPoP token as bound to a VaultysID", async () => {
    const agent = await machine();
    const bearer = await verify((await issue()).token);
    const dpop = await verify((await issue({ confirmation: { jkt: "x" } })).token);
    await refuses("wrong_holder", () => assertVidHolder(bearer, agent));
    await refuses("wrong_holder", () => assertVidHolder(dpop, agent));
  });

  it("expires exactly, with no grace", async () => {
    const { token } = await issue({ lifetimeSeconds: 6 });
    await verify(token, { now: NOW + 5_999 });
    await refuses("expired", () => verify(token, { now: NOW + 6_000 }));
  });

  it("never outlives a certificate, nor the cap", async () => {
    expect((await issue({ certificates: [cert({ expiresAt: NOW + 10_900 })] })).expiresIn).toBe(10);
    expect((await issue({ lifetimeSeconds: 9999 })).expiresIn).toBe(300);
    await refuses("no_rights", () => issue({ certificates: [cert({ expiresAt: NOW + 900 })] }));
    // A certificate about to die is dropped; it does not shorten the others to nothing.
    const both = await issue({ certificates: [cert({ id: "dying", expiresAt: NOW + 900 }), cert()] });
    expect(both.grants.map((g) => g.cert_id)).toEqual(["c1"]);
    expect(both.expiresIn).toBe(60);
  });

  it("refuses to issue an empty token", async () => {
    await refuses("no_rights", () => issue({ certificates: [] }));
    await refuses("no_rights", () => issue({ certificates: [cert({ status: "revoked" })] }));
    await refuses("no_rights", () => issue({ certificates: [cert({ capabilities: [] })] }));
    await refuses("no_rights", () => issue({ certificates: [cert({ capabilities: ["admin_console_access"] })] }));
    await refuses("no_rights", () => issue({ certificates: [cert({ capabilities: ["non_delegatable"] })] }));
    await refuses("no_rights", () => issue({ requested: ["not:held"] }));
    await refuses("no_rights", () => issue({ lifetimeSeconds: 0 }));
  });

  it("withholds reserved capabilities from a vouched agent", async () => {
    const certificates = [cert({ capabilities: caps("releve:lire", "paiement:liberer") })];
    const requiresVerified = new Set(["paiement:liberer"]);
    expect((await issue({ certificates, requiresVerified, assurance: "vouched" })).grants[0].capabilities).toEqual(["releve:lire"]);
    expect((await issue({ certificates, requiresVerified })).grants[0].capabilities).toHaveLength(2);
  });

  it("refuses another audience, issuer, key or kind of token", async () => {
    const { token } = await issue();
    await refuses("wrong_audience", () => verify(token, { audience: "https://other.example" }));
    await refuses("untrusted_issuer", () => verify(token, { issuer: "https://other.example" }));
    const k2 = await generateSigningKey("k1");
    await refuses("bad_signature", () => verify(token, { keys: { keys: [k2.publicJwk] } }));
    const wag = await signWag({ issuer: ISSUER, subject: "s", audience: API, key, now: NOW });
    await refuses("wrong_type", () => verify(wag));
  });

  it("refuses the whole token when one of our grants is unreadable", async () => {
    const claims = decodeJwt((await issue()).token);
    const withDetails = (d: unknown) => signJwt({ ...claims, authorization_details: d }, "at+jwt", key);
    const good = (claims.authorization_details as Record<string, unknown>[])[0];
    for (const bad of [
      { ...good, scope: { resource: 3 } }, { ...good, scope: "x" }, { ...good, capabilities: "all" },
      { ...good, expires_at_ms: undefined }, { ...good, scope: { maxUses: -1 } }, null,
      { ...good, scope: { resource: null } }, { ...good, resource_limits: { allowedDomains: "a" } },
      { ...good, scope: { onlyOnTuesdays: true } }, { ...good, approval: "required" },
    ]) {
      await refuses("malformed", async () => verify(await withDetails([good, bad])));
    }
    await refuses("malformed", async () => verify(await withDetails("x")));
    // Someone else's detail type is not ours to judge.
    expect((await verify(await withDetails([{ type: "payment_initiation" }, good]))).certificates).toHaveLength(1);
  });

  it("refuses to issue what no verifier would accept", async () => {
    await refuses("malformed", () => issue({ certificates: [cert({ scope: { region: "eu" } as never })] }));
  });

  it("requires a known assurance level", async () => {
    const claims = decodeJwt((await issue()).token);
    await refuses("malformed", async () => verify(await signJwt({ ...claims, vaultys: { assurance: "total" } }, "at+jwt", key)));
    await refuses("missing_claim", async () => verify(await signJwt({ ...claims, vaultys: undefined }, "at+jwt", key)));
  });
});

describe("plain scope", () => {
  const scopeOf = (over: Partial<CapabilityCertificateLite>) =>
    plainScope(selectGrants([cert(over)], { assurance: "verified", now: NOW }));

  it("leaves out anything held under a constraint", () => {
    expect(scopeOf({})).toBe("paiement:preparer");
    expect(scopeOf({ scope: { purpose: "audit tag only" } })).toBe("paiement:preparer");
    expect(scopeOf({ scope: { resource: "r" } })).toBe("");
    expect(scopeOf({ scope: { resourcePattern: "r/*" } })).toBe("");
    expect(scopeOf({ scope: { maxUses: 0 } })).toBe("");
    expect(scopeOf({ resourceLimits: { allowedDomains: ["a.example"] } })).toBe("");
    expect(scopeOf({ capabilities: caps("file_read", "non_delegatable", "two words") })).toBe("file_read");
  });
});

describe("equivalence with the ledger", () => {
  const { cases } = JSON.parse(
    readFileSync(new URL("../../../conformance/permission-vectors.json", import.meta.url), "utf8")
  ) as {
    cases: { name: string; now: number; action: RequestedAction; certs: CapabilityCertificateLite[]; expect: { allowed: boolean } }[];
  };

  it("loads the vectors", () => expect(cases.length).toBeGreaterThanOrEqual(37));

  it.each(cases)("grants: $name", ({ now, action, certs, expect: expected }) => {
    const wire = JSON.parse(JSON.stringify(selectGrants(certs, { assurance: "verified", now })));
    const decision = resolvePermission(action, certificatesFromDetails(wire, "s"), now);
    expect(decision).toEqual(resolvePermission(action, certs, now));
    expect(decision.allowed).toBe(expected.allowed);
  });

  it("signed token: same decision whenever a token can be issued", async () => {
    let issued = 0;
    for (const { name, now, action, certs } of cases) {
      const direct = resolvePermission(action, certs, now);
      let certificates: CapabilityCertificateLite[] = [];
      try {
        const { token } = await issue({ certificates: certs, now });
        certificates = (await verify(token, { now })).certificates;
        issued++;
      } catch (e) {
        expect((e as WagError).code, name).toBe("no_rights");
      }
      if (name.startsWith("expiresAt one millisecond")) {
        // The documented rounding: refused under a second early.
        expect(resolvePermission(action, certificates, now).allowed).toBe(false);
        continue;
      }
      expect(resolvePermission(action, certificates, now), name).toEqual(direct);
    }
    expect(issued).toBeGreaterThan(20);
  });
});
