import { base64url, SignJWT } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import {
  assertIssuerUrl,
  generateSigningKey,
  signWag,
  vidThumbprint,
  verifyWag,
  type IssuerRegistration,
  type SigningKey,
} from "../src";
import { VaultysId } from "@vaultys/id";
import { ISSUER, machine, NOW, refuses, Buf } from "./helpers";

const AS = "https://auth.service.example";
let key: SigningKey;
let other: SigningKey;
let registration: IssuerRegistration;

beforeAll(async () => {
  const a = await generateSigningKey("k1");
  const b = await generateSigningKey("k1");
  key = a.signing;
  other = b.signing;
  registration = { id: "r1", issuer: ISSUER, keys: { keys: [a.publicJwk] } };
});

const verify = (token: string, over: Partial<Parameters<typeof verifyWag>[1]> = {}) =>
  verifyWag(token, { registrations: [registration], audiences: [AS], now: NOW, ...over });

const base = () => ({ issuer: ISSUER, subject: "did:vaultys:a", audience: AS, key, now: NOW });

/** Any claims, signed for real: what another platform, or a careless one, could send. */
const custom = (claims: Record<string, unknown>, header: Record<string, unknown> = {}, k = key) => {
  const iat = NOW / 1000;
  return new SignJWT({ iss: ISSUER, sub: "agent/1", aud: AS, iat, exp: iat + 60, jti: "j", ...claims })
    .setProtectedHeader({ typ: "oauth-wag+jwt", alg: "ES256", kid: "k1", ...header })
    .sign(k.privateKey);
};

describe("WAG", () => {
  it("round-trips every claim", async () => {
    const vid = vidThumbprint(await machine());
    const token = await signWag({ ...base(), vid, scope: ["a:read", "b:write"], nickname: "N", jti: "j1" });
    const { registration: r, claims } = await verify(token);
    expect(r.id).toBe("r1");
    expect(claims).toMatchObject({
      issuer: ISSUER, subject: "did:vaultys:a", audience: AS, jti: "j1",
      scope: ["a:read", "b:write"], nickname: "N", vid, expiresAt: NOW / 1000 + 45,
    });
  });

  it("accepts Anthropic's shape: array audience, nbf, extra claims, no VaultysID", async () => {
    const token = await custom({
      aud: [AS], nbf: NOW / 1000 - 15, tenant: "t", workspace: "w", agent_id: "agent_1", platform: "managed_agents",
    });
    const { claims } = await verify(token);
    expect(claims.vid).toBeUndefined();
    expect(claims.raw.agent_id).toBe("agent_1");
  });

  it("ignores confirmation members it does not know", async () => {
    expect((await verify(await custom({ cnf: { "x5t#S256": "abc" } }))).claims.vid).toBeUndefined();
  });

  it("refuses the wrong kind of token, algorithm or key", async () => {
    await refuses("wrong_type", async () => verify(await custom({}, { typ: "JWT" })));
    await refuses("wrong_type", async () => verify(await custom({}, { typ: undefined })));
    await refuses("bad_signature", async () => verify(await signWag({ ...base(), key: other })));
    await refuses("unknown_key", async () => verify(await custom({}, { kid: "nope" })));
    await refuses("unknown_key", async () => verify(await custom({}, { kid: undefined })));
    await refuses("malformed", () => verify("not a token"));

    const [, payload] = (await custom({})).split(".");
    const none = base64url.encode(JSON.stringify({ typ: "oauth-wag+jwt", alg: "none", kid: "k1" }));
    await refuses("unsupported_algorithm", () => verify(`${none}.${payload}.`));

    // The classic confusion: HMAC with the public key as the secret.
    const hs = await new SignJWT({ iss: ISSUER })
      .setProtectedHeader({ typ: "oauth-wag+jwt", alg: "HS256", kid: "k1" })
      .sign(new TextEncoder().encode(JSON.stringify(registration.keys.keys[0])));
    await refuses("unsupported_algorithm", () => verify(hs));
  });

  it("never uses a key carried by the token", async () => {
    const attacker = await generateSigningKey("k1");
    await refuses("bad_signature", async () =>
      verify(await custom({}, { jwk: attacker.publicJwk }, attacker.signing))
    );
  });

  it("refuses a tampered payload", async () => {
    const [h, , s] = (await custom({})).split(".");
    const iat = NOW / 1000;
    const forged = base64url.encode(JSON.stringify({ iss: ISSUER, sub: "admin", aud: AS, iat, exp: iat + 60, jti: "j" }));
    await refuses("bad_signature", () => verify(`${h}.${forged}.${s}`));
  });

  it("refuses wrong issuer, audience and missing claims", async () => {
    await refuses("untrusted_issuer", async () => verify(await custom({ iss: `${ISSUER}/` })));
    await refuses("wrong_audience", async () => verify(await custom({ aud: "https://elsewhere.example" })));
    await refuses("wrong_audience", async () => verify(await custom({ aud: [AS, "https://elsewhere.example"] })));
    for (const claim of ["sub", "aud", "exp", "iat", "jti"]) {
      await refuses("missing_claim", async () => verify(await custom({ [claim]: undefined })));
    }
    await refuses("missing_claim", async () => verify(await custom({ sub: "" })));
  });

  it("refuses expired, future and long-lived grants", async () => {
    const iat = NOW / 1000;
    await refuses("expired", async () => verify(await custom({ iat: iat - 60, exp: iat - 5 })));
    expect((await verify(await custom({ iat: iat - 60, exp: iat - 4 }))).claims.subject).toBe("agent/1");
    await refuses("not_yet_valid", async () => verify(await custom({ iat: iat + 6 })));
    await refuses("not_yet_valid", async () => verify(await custom({ nbf: iat + 6 })));
    await refuses("lifetime_too_long", async () => verify(await custom({ exp: iat + 601 })));
    await refuses("malformed", async () => verify(await custom({ exp: "tomorrow" as never })));
  });

  it("refuses an ambiguous or empty confirmation", async () => {
    await refuses("malformed", async () => verify(await custom({ cnf: { vid: "a", jkt: "b" } })));
    await refuses("malformed", async () => verify(await custom({ cnf: { vid: "" } })));
    await refuses("malformed", async () => verify(await custom({ cnf: { vid: 3 } })));
    await refuses("malformed", async () => verify(await custom({ cnf: "x" })));
  });

  it("tells tenants of a shared issuer apart", async () => {
    const tenant = (id: string): IssuerRegistration => ({
      ...registration, id, tenantClaim: { name: "tenant", value: id },
    });
    const registrations = [tenant("t1"), tenant("t2")];
    const ok = await verify(await custom({ tenant: "t2" }), { registrations });
    expect(ok.registration.id).toBe("t2");
    await refuses("untrusted_issuer", async () => verify(await custom({ tenant: "t3" }), { registrations }));
    await refuses("untrusted_issuer", async () => verify(await custom({}), { registrations }));
    // One registration that names no claim trusts everybody behind the issuer: never pick silently.
    await refuses("ambiguous_issuer", async () =>
      verify(await custom({ tenant: "t1" }), { registrations: [...registrations, registration] })
    );
  });

  it("does not issue long-lived or anonymous grants", async () => {
    await refuses("lifetime_too_long", () => signWag({ ...base(), lifetimeSeconds: 46 }));
    await refuses("missing_claim", () => signWag({ ...base(), subject: "" }));
    await refuses("malformed", () => signWag({ ...base(), issuer: "http://claw.example.com" }));
  });
});

describe("issuer URL", () => {
  it("requires https, except loopback when asked for", async () => {
    assertIssuerUrl("https://claw.example.com/issuers/1");
    assertIssuerUrl("http://localhost:3003", { allowLoopbackHttp: true });
    await refuses("malformed", () => assertIssuerUrl("http://localhost:3003"));
    for (const bad of [
      "http://claw.example.com", "http://localhost.evil.example", "https://a.example/?x=1",
      "https://a.example/#", "https://u:p@a.example", "ftp://localhost", "nope",
    ]) {
      await refuses("malformed", () => assertIssuerUrl(bad, { allowLoopbackHttp: true }));
    }
  });
});

describe("vid thumbprint", () => {
  it("is the same whatever version the identity is in, and leaves it untouched", async () => {
    for (const alg of ["ed25519", "dilithium_ed25519"] as const) {
      const secret = (await VaultysId.generateMachine(alg)).getSecret("base64");
      const v0 = VaultysId.fromSecret(secret, "base64").toVersion(0);
      const v1 = VaultysId.fromSecret(secret, "base64").toVersion(1);
      const did = v0.did;
      expect(vidThumbprint(v0)).toBe(vidThumbprint(v1));
      expect(v0.did).toBe(did);
      expect(v0.version).toBe(0);
      expect(vidThumbprint(VaultysId.fromId(Buf.from(v1.id)))).toBe(vidThumbprint(v1));
      expect(vidThumbprint(v1)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    }
  });
});
