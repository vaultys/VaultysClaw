import { Challenger, VaultysId, crypto } from "@vaultys/id";
import type { AgentCapability } from "@vaultysclaw/policy";
import type { CapabilityCertificateLite } from "@vaultysclaw/trust";
import { expect } from "vitest";
import { WAG_CHALLENGE_SERVICE, WagError, type WagErrorCode } from "../src";

export const ISSUER = "https://claw.example.com";
export const NOW = 1_800_000_000_000;

export const machine = async (alg?: "ed25519" | "dilithium_ed25519") =>
  (await VaultysId.generateMachine(alg)).toVersion(1);

export const cert = (over: Partial<CapabilityCertificateLite> = {}): CapabilityCertificateLite => ({
  id: "c1",
  agentDid: "did:vaultys:agent",
  capabilities: ["paiement:preparer" as AgentCapability],
  status: "active",
  issuedAt: 0,
  expiresAt: null,
  ...over,
});

/** Assert the refusal *and* its code: a token refused for the wrong reason is an untested check. */
export async function refuses(code: WagErrorCode, run: () => unknown): Promise<void> {
  let error: unknown;
  try {
    await run();
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(WagError);
  expect((error as WagError).code).toBe(code);
}

/** A real three-message exchange. Returns what the server ends up knowing. */
export async function exchange(agent: VaultysId, server: VaultysId) {
  const a = new Challenger(agent);
  const s = new Challenger(server);
  a.createChallenge("p2p", WAG_CHALLENGE_SERVICE, 0);
  await s.update(a.getCertificate());
  await a.update(s.getCertificate());
  await s.update(a.getCertificate());
  expect(s.isComplete()).toBe(true);
  return {
    holder: s.getContactId().toVersion(1),
    challenge: new Uint8Array(s.getCertificate()),
    agentCopy: new Uint8Array(a.getCertificate()),
  };
}

export const Buf = crypto.Buffer;
