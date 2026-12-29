import { describe, expect, it } from "vitest";
import { AUDITOR, AUDITOR_CALLS, MEMBERS, REGISTRY, submissionRequirements } from "../src/bank/scenario.js";

describe("bank scenario: what an agent that proved no key may do", () => {
  const reserved = new Set(REGISTRY.filter((r) => r.requiresVerified).map((r) => r.name));

  it("reserves every payment right for agents that proved their VaultysID", () => {
    for (const { name } of REGISTRY) expect(reserved.has(name), name).toBe(name.startsWith("paiement:"));
    for (const right of submissionRequirements({ amount: 1_000_000, known: false })) expect(reserved.has(right)).toBe(true);
  });

  it("admits the auditors' agent with reading rights only", () => {
    const registry = new Set(REGISTRY.map((r) => r.name));
    for (const right of AUDITOR.profile) {
      expect(registry.has(right)).toBe(true);
      expect(reserved.has(right)).toBe(false);
    }
    const [read, pay] = ["read", "pay"].map((id) => AUDITOR_CALLS.find((c) => c.id === id)!);
    expect(AUDITOR.profile).toContain(read.capability);
    expect(AUDITOR.profile).not.toContain(pay.capability);
  });

  it("grants every member only registry or built-in names", () => {
    const registry = new Set(REGISTRY.map((r) => r.name));
    for (const member of MEMBERS) for (const c of member.capabilities) expect(registry.has(c) || !c.includes(":")).toBe(true);
  });
});
