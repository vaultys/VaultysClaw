import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import { generateDpopKey, signDpopProof, verifyDpopProof, type DpopKey } from "../src";
import { NOW, refuses } from "./helpers";

const request = { method: "POST", url: "https://api.example.com/pay?x=1", accessToken: "at" };
let key: DpopKey;
beforeAll(async () => {
  key = await generateDpopKey();
});

const verify = (proof: string, over: Record<string, unknown> = {}) =>
  verifyDpopProof(proof, { ...request, expectedJkt: key.jkt, now: NOW, ...over });
const sign = (over: Record<string, unknown> = {}) => signDpopProof(key, { ...request, now: NOW, jti: "p1", ...over });

describe("DPoP", () => {
  it("accepts the bound key on the same request", async () => {
    expect(await verify(await sign())).toEqual({ jti: "p1" });
    await verify(await sign(), { url: "HTTPS://API.example.com:443/pay" });
  });

  it("refuses another key, request or token", async () => {
    const thief = await generateDpopKey();
    await refuses("wrong_holder", async () => verify(await signDpopProof(thief, { ...request, now: NOW })));
    await refuses("proof_mismatch", async () => verify(await sign(), { method: "GET" }));
    await refuses("proof_mismatch", async () => verify(await sign(), { url: "https://api.example.com/other" }));
    await refuses("proof_mismatch", async () => verify(await sign(), { accessToken: "another" }));
    await refuses("proof_expired", async () => verify(await sign(), { now: NOW + 36_000 }));
    await refuses("proof_expired", async () => verify(await sign(), { now: NOW - 6_000 }));
  });

  it("refuses the right key glued onto somebody else's signature", async () => {
    const thief = await generateDpopKey();
    await refuses("bad_signature", async () =>
      verify(await signDpopProof({ ...thief, publicJwk: key.publicJwk }, { ...request, now: NOW }))
    );
  });

  it("refuses a proof with no key or with a private one", async () => {
    const { privateKey } = await generateKeyPair("ES256", { extractable: true });
    const jwk = await exportJWK(privateKey);
    const raw = (header: Record<string, unknown>) =>
      new SignJWT({}).setProtectedHeader({ alg: "ES256", typ: "dpop+jwt", ...header }).sign(privateKey);
    await refuses("proof_invalid", async () => verify(await raw({})));
    await refuses("proof_invalid", async () => verify(await raw({ jwk })));
    await refuses("wrong_type", async () => verify(await raw({ typ: "JWT", jwk })));
  });
});
