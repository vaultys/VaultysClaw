import { existsSync, readFileSync } from "node:fs";
import { VaultysId } from "@vaultys/id";
import { resolvePermission } from "@vaultysclaw/trust";
import { describe, expect, it } from "vitest";
import {
  assertVidHolder, certificatesFromDetails, resolveAssurance, vidThumbprint, verifyAccessToken, verifyDpopProof,
  verifyHostGrant, verifyWag, WagError,
} from "../src";
import { Buf } from "./helpers";

/**
 * The TypeScript half of the token contract; sdk-go/wag/conformance_test.go is the other. A failure is
 * never fixed by editing the fixture: it means the two sides disagree about who to believe.
 */
const read = (name: string) => JSON.parse(readFileSync(new URL(`../../../conformance/${name}`, import.meta.url), "utf8"));
const f = read("wag-fixture.json");
const vectors = read("permission-vectors.json");
const options = { keys: f.jwks, issuer: f.issuer, audience: f.audience, now: f.nowMs };
const idOf = (base64: string) => VaultysId.fromId(Buf.from(base64, "base64"));

async function outcome(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "ok";
  } catch (e) {
    if (e instanceof WagError) return e.code;
    throw e;
  }
}

describe("shared TS/Go token fixture", () => {
  it("is loaded", () => {
    expect(f.accessTokens.length).toBeGreaterThan(30);
    expect(f.dpop.proofs.length).toBeGreaterThan(8);
  });

  it.each(f.accessTokens)("access token: $name", async (c: any) => {
    expect(await outcome(() => verifyAccessToken(c.token, { ...options, now: c.nowMs ?? f.nowMs }))).toBe(c.expect);
  });

  it("decodes every field", async () => {
    const t = await verifyAccessToken(f.accessTokens[0].token, options);
    const { grants, ...rest } = f.expectedToken;
    expect(t).toMatchObject(rest);
    expect(t.certificates).toEqual(certificatesFromDetails(grants, rest.subject));
  });

  it.each(f.dpop.proofs)("DPoP: $name", async (c: any) => {
    const { method, url, accessToken, jkt } = f.dpop;
    const request = { method, accessToken, url: c.url ?? url, expectedJkt: c.jkt ?? jkt, now: c.nowMs ?? f.nowMs };
    expect(await outcome(() => verifyDpopProof(c.proof, request))).toBe(c.expect);
  });

  it.each(f.holders)("holder: $name", async (h: any) => {
    const id = idOf(h.idBase64);
    expect(vidThumbprint(id)).toBe(h.vid);
    const t = await verifyAccessToken(f.accessTokens[0].token, options);
    expect(await outcome(async () => assertVidHolder(t, id))).toBe(h.isTokenHolder ? "ok" : "wrong_holder");
  });

  describe("host grants", () => {
    const controlPlane = idOf(f.host.controlPlaneIdBase64);

    it.each(f.host.grants)("$name", async (c: any) => {
      expect(await outcome(() => verifyHostGrant(c.grant, { controlPlane, now: c.nowMs ?? f.nowMs }))).toBe(c.expect);
    });

    it("decodes every field, and an empty grant as no certificate", async () => {
      const { grants, ...rest } = f.host.expected;
      const full = await verifyHostGrant(f.host.grants[0].grant, { controlPlane, now: f.nowMs });
      expect(full).toMatchObject(rest);
      expect(full.certificates).toEqual(certificatesFromDetails(grants, rest.subject));
      expect(full.confirmation?.vid).toBe(f.holders[0].vid);
      const empty = await verifyHostGrant(f.host.grants[1].grant, { controlPlane, now: f.nowMs });
      expect(empty.certificates).toEqual([]);
    });

    it("is refused by a service, which trusts another issuer", async () => {
      const token = f.host.grants[0].grant.split("~")[0];
      expect(await outcome(() => verifyAccessToken(token, options))).toBe("untrusted_issuer");
    });
  });

  it.each(vectors.cases)("ledger mapping: $name", (c: any) => {
    const decision = resolvePermission(c.action, certificatesFromDetails(f.grantDetails[c.name], "s"), c.now);
    expect(decision).toEqual(c.expect);
  });

  it("verifies the proof signed by Go", async () => {
    const path = new URL("../../../conformance/wag-proof-fixture.json", import.meta.url);
    expect(existsSync(path), "run: cd sdk-go && go test ./wag -run TestProofFixture -update").toBe(true);
    const go = read("wag-proof-fixture.json");
    const { claims } = await verifyWag(f.wag.token, {
      registrations: [{ id: "self", issuer: f.issuer, keys: f.jwks }], audiences: [f.issuer], now: f.nowMs,
    });
    const proof = {
      holder: idOf(f.holders[0].idBase64),
      challenge: new Uint8Array(Buf.from(f.wag.challengeBase64, "base64")),
      statement: go.statement,
    };
    expect(resolveAssurance({ assertion: f.wag.token, claims, audience: f.issuer, proof, now: f.nowMs })).toEqual({
      assurance: "verified", vid: f.holders[0].vid, jkt: f.dpop.jkt,
    });
  });
});
