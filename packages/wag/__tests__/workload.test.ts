import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import {
  claimedWorkload,
  verifyWorkloadToken,
  WagError,
  type KeySet,
} from "../src";

const ISSUER = "https://token.ci.example";
const SUBJECT = "repo:acme/app:ref:refs/heads/main";
const US = "https://cp.example";
const NOW = 1_800_000_000_000;
const T = NOW / 1000;
const expected = { issuer: ISSUER, subject: SUBJECT };

let sign: (
  claims?: JWTPayload,
  header?: Record<string, unknown>
) => Promise<string>;
let keys: KeySet;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256", { extractable: true });
  // No `alg`, as Microsoft publishes them.
  keys = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "r1" }] };
  sign = (claims = {}, header = {}) =>
    new SignJWT({
      iss: ISSUER,
      sub: SUBJECT,
      aud: US,
      iat: T,
      exp: T + 3600,
      ...claims,
    })
      .setProtectedHeader({ alg: "RS256", kid: "r1", ...header })
      .sign(pair.privateKey);
});

const verify = (token: string) =>
  verifyWorkloadToken(token, { expected, keys, audience: US, now: NOW });
const code = (p: Promise<unknown>) =>
  p.then(
    () => "accepted",
    (e: WagError) => e.code
  );

describe("a workload token", () => {
  it("is accepted without a typ, as from Kubernetes, or as a JWT, as from GitHub", async () => {
    expect(await verify(await sign())).toEqual({ expiresAt: T + 3600 });
    expect(await verify(await sign({ aud: [US] }, { typ: "JWT" }))).toEqual({
      expiresAt: T + 3600,
    });
    expect(claimedWorkload(await sign())).toEqual(expected);
  });

  it("is refused when it is another kind of token", async () => {
    for (const typ of ["at+jwt", "oauth-wag+jwt", "dpop+jwt", "logout+jwt"]) {
      expect(await code(verify(await sign({}, { typ }))), typ).toBe(
        "wrong_type"
      );
    }
  });

  it("is refused for another identity, audience or time", async () => {
    const refusals: [JWTPayload, string][] = [
      [{ sub: "repo:acme/app:ref:refs/heads/dev" }, "untrusted_issuer"],
      [{ iss: "https://other.example" }, "untrusted_issuer"],
      [{ aud: "https://api.example" }, "wrong_audience"],
      [{ aud: [US, "https://api.example"] }, "wrong_audience"],
      [{ exp: T - 60 }, "expired"],
      [{ iat: T + 60 }, "not_yet_valid"],
      [{ exp: T + 365 * 86400 }, "lifetime_too_long"],
    ];
    for (const [claims, expectedCode] of refusals) {
      expect(
        await code(verify(await sign(claims))),
        JSON.stringify(claims)
      ).toBe(expectedCode);
    }
  });

  it("is refused when changed", async () => {
    const [head, , signature] = (await sign()).split(".");
    const body = Buffer.from(
      JSON.stringify({
        ...expected,
        iss: ISSUER,
        sub: SUBJECT,
        aud: US,
        iat: T,
        exp: T + 9999,
      })
    );
    expect(
      await code(
        verify([head, body.toString("base64url"), signature].join("."))
      )
    ).toBe("bad_signature");
  });
});
