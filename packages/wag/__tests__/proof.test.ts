import type { VaultysId } from "@vaultys/id";
import { signCert } from "@vaultysclaw/policy";
import { beforeAll, describe, expect, it } from "vitest";
import { resolveAssurance, signVaultysIdProof, vidThumbprint } from "../src";
import { exchange, ISSUER, machine, NOW, refuses } from "./helpers";

describe.each(["ed25519", "dilithium_ed25519"] as const)("VaultysID proof (%s)", (alg) => {
  const assertion = "header.payload.signature";
  let agent: VaultysId;
  let server: VaultysId;
  let session: Awaited<ReturnType<typeof exchange>>;
  let claims: { vid?: string };

  beforeAll(async () => {
    agent = await machine(alg);
    server = await machine();
    session = await exchange(agent, server);
    claims = { vid: vidThumbprint(agent) };
  });

  const sign = (over: Partial<Parameters<typeof signVaultysIdProof>[1]> = {}, by = agent) =>
    signVaultysIdProof(by, { assertion, challenge: session.agentCopy, audience: ISSUER, now: NOW, ...over });
  const resolve = (statement: string, over: Partial<Parameters<typeof resolveAssurance>[0]> = {}) =>
    resolveAssurance({
      assertion, claims, audience: ISSUER, now: NOW,
      proof: { holder: session.holder, challenge: session.challenge, statement }, ...over,
    });

  it("verifies the real holder after a real exchange", async () => {
    expect(resolve(await sign({ jkt: "thumb" }))).toEqual({ assurance: "verified", vid: claims.vid, jkt: "thumb" });
    expect(resolve(await sign())).toEqual({ assurance: "verified", vid: claims.vid });
  });

  it("refuses a bound grant without its proof instead of downgrading it", async () => {
    await refuses("proof_required", () => resolve("", { proof: undefined }));
  });

  it("refuses a thief who completes the exchange with their own key", async () => {
    const thief = await machine();
    const theirs = await exchange(thief, server);
    const statement = await signVaultysIdProof(thief, {
      assertion, challenge: theirs.agentCopy, audience: ISSUER, now: NOW,
    });
    await refuses("wrong_holder", () => resolve(statement, { proof: { ...theirs, statement } }));
    // Their signature under the victim's session does not help either.
    await refuses("proof_invalid", async () => resolve(await sign({}, thief)));
  });

  it("refuses a proof made for something else", async () => {
    await refuses("proof_mismatch", async () => resolve(await sign({ assertion: "another.grant.x" })));
    await refuses("proof_mismatch", async () => resolve(await sign({ audience: "https://evil.example" })));
    const later = await exchange(agent, server);
    await refuses("proof_mismatch", async () => resolve(await sign({ challenge: later.agentCopy })));
  });

  it("refuses an old, future or foreign statement", async () => {
    await refuses("proof_expired", async () => resolve(await sign({ now: NOW - 36_000 })));
    await refuses("proof_expired", async () => resolve(await sign({ now: NOW + 36_000 })));
    await refuses("proof_invalid", () => resolve("garbage"));
    await refuses("proof_invalid", async () => resolve(await signCert(agent, { type: "peer_grant" })));
    await refuses("proof_invalid", async () =>
      resolve(await signCert(agent, { type: "vaultysid_proof", v: 1, iat: "now" }))
    );
  });

  it("keeps an unbound grant at vouched", async () => {
    expect(resolveAssurance({ assertion, claims: {}, audience: ISSUER })).toEqual({ assurance: "vouched" });
    await refuses("proof_mismatch", async () => resolve(await sign(), { claims: {} }));
  });
});
