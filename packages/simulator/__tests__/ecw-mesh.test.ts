import { beforeAll, describe, expect, it } from "vitest";
import { VaultysId } from "@vaultys/id";
import { assertValidCapabilityName } from "@vaultysclaw/policy";
import { generateSigningKey, issueAccessToken, vidThumbprint, type SigningKey } from "@vaultysclaw/wag";
import { forgeToken, peekToken, signFleetMessage, verifyFleetMessage, type TokenAnchor } from "../src/ecw/mesh.js";
import { CONSOLE_DRONES, DRONE_ACTIONS, ENROLL_KEY, FLEET, REGISTRY, actionsFor, orderRequirements } from "../src/ecw/scenario.js";

const vid = async () => (await VaultysId.generateMachine()).toVersion(1);
const opts = { requirement: "fleet:telemetry.share", maxMessageAgeMs: 4_000 };

let key: SigningKey;
let anchor: TokenAnchor;
beforeAll(async () => {
  const { signing, publicJwk } = await generateSigningKey("k1");
  key = signing;
  anchor = { issuer: "https://claw.example", resource: "https://radio.example/", keys: { keys: [publicJwk] } };
});

async function tokenFor(holder: VaultysId, capabilities: string[], over: { audience?: string; bound?: boolean } = {}) {
  const issued = await issueAccessToken({
    issuer: anchor.issuer,
    subject: holder.did,
    audience: over.audience ?? anchor.resource,
    key,
    assurance: "verified",
    confirmation: over.bound === false ? undefined : { vid: vidThumbprint(holder) },
    certificates: [
      { id: "cert-1", agentDid: holder.did, capabilities: capabilities as never, status: "active", issuedAt: Date.now() - 1000, expiresAt: null },
    ],
    lifetimeSeconds: 6,
  });
  return issued.token;
}

async function message(sender: VaultysId, token: string | null, extra: { from?: string; sentAt?: number } = {}) {
  return signFleetMessage(sender, {
    id: crypto.randomUUID(),
    messageType: "telemetry",
    payload: { x: 1, y: 2 },
    sentAt: extra.sentAt ?? Date.now(),
    token,
    from: extra.from,
  });
}

describe("fleet mesh verification", () => {
  it("accepts a signed message carrying its sender's valid, sufficient token", async () => {
    const drone = await vid();
    const sent = await message(drone, await tokenFor(drone, ["fleet:telemetry.share"]));
    expect(await verifyFleetMessage(anchor, sent, opts)).toMatchObject({ accepted: true, from: drone.did });
  });

  it("refuses a message without a token", async () => {
    expect(await verifyFleetMessage(anchor, await message(await vid(), null), opts)).toMatchObject({ accepted: false, check: "token" });
  });

  it("refuses the last token of a revoked sender once it has expired", async () => {
    const drone = await vid();
    const token = await tokenFor(drone, ["fleet:telemetry.share"]);
    const later = Date.now() + 7_000;
    const sent = await message(drone, token, { sentAt: later });
    expect(await verifyFleetMessage(anchor, sent, { ...opts, now: later })).toMatchObject({ accepted: false, check: "token-age" });
  });

  it("refuses a token the sender forged, even under the control plane's own key id", async () => {
    const drone = await vid();
    const sent = await message(drone, await forgeToken(anchor, drone, ["fleet:command"]));
    expect(await verifyFleetMessage(anchor, sent, { ...opts, requirement: "fleet:command" })).toMatchObject({
      accepted: false,
      check: "token-signature",
    });
  });

  it("refuses a capability the token does not carry", async () => {
    const drone = await vid();
    const sent = await message(drone, await tokenFor(drone, ["fleet:telemetry.share"]));
    expect(await verifyFleetMessage(anchor, sent, { ...opts, requirement: "fleet:command" })).toMatchObject({
      accepted: false,
      check: "capability",
    });
  });

  it("refuses a message claiming another member's identity", async () => {
    const [c2, attacker] = [await vid(), await vid()];
    const sent = await message(attacker, await tokenFor(c2, ["fleet:command"]), { from: c2.did });
    expect(await verifyFleetMessage(anchor, sent, opts)).toMatchObject({ accepted: false, check: "identity" });
  });

  it("refuses another member's token attached to one's own message", async () => {
    const [c2, drone] = [await vid(), await vid()];
    const sent = await message(drone, await tokenFor(c2, ["fleet:command"]));
    expect(await verifyFleetMessage(anchor, sent, { ...opts, requirement: "fleet:command" })).toMatchObject({
      accepted: false,
      check: "token-holder",
    });
  });

  it("refuses a token bound to nobody, and one issued for another service", async () => {
    const drone = await vid();
    const bearer = await message(drone, await tokenFor(drone, ["fleet:telemetry.share"], { bound: false }));
    expect(await verifyFleetMessage(anchor, bearer, opts)).toMatchObject({ accepted: false, check: "token-holder" });
    const elsewhere = await message(drone, await tokenFor(drone, ["fleet:telemetry.share"], { audience: "https://other.example/" }));
    expect(await verifyFleetMessage(anchor, elsewhere, opts)).toMatchObject({ accepted: false, check: "token" });
  });

  it("accepts a message once, even when two copies are checked side by side", async () => {
    const drone = await vid();
    const sent = await message(drone, await tokenFor(drone, ["fleet:telemetry.share"]));
    const seen = new Set<string>();
    const both = await Promise.all([1, 2].map(() => verifyFleetMessage(anchor, sent, { ...opts, seen })));
    expect(both.filter((v) => v.accepted)).toHaveLength(1);
    expect(await verifyFleetMessage(anchor, sent, { ...opts, seen })).toMatchObject({ accepted: false, check: "replay" });
  });

  it("reads a token for display, and nothing from what is not one", async () => {
    const drone = await vid();
    expect(peekToken(await tokenFor(drone, ["fleet:command"]))).toMatchObject({
      subject: drone.did,
      assurance: "verified",
      capabilities: ["fleet:command"],
    });
    expect(peekToken("not.a.token")).toBeNull();
  });
});

describe("a narrower command right", () => {
  it("lets a flight-only sender order a flight action but not anything else", async () => {
    const [pilot, drone] = [await vid(), await vid()];
    const token = await tokenFor(pilot, ["fleet:command.flight"]);
    const verify = async (action: string) => {
      const order = await signFleetMessage(pilot, {
        id: crypto.randomUUID(),
        messageType: "command",
        payload: { action, target: drone.did },
        sentAt: Date.now(),
        token,
      });
      return verifyFleetMessage(anchor, order, { ...opts, requirement: orderRequirements(action), audience: drone.did });
    };
    expect((await verify("land")).accepted).toBe(true);
    expect(await verify("payload")).toMatchObject({ accepted: false, check: "capability" });
  });
});

describe("orders are bound to their recipient", () => {
  it("refuses a genuine order replayed to a drone it was not addressed to", async () => {
    const [c2, target, other] = [await vid(), await vid(), await vid()];
    const order = await signFleetMessage(c2, {
      id: crypto.randomUUID(),
      messageType: "command",
      payload: { action: "patrol", target: target.did },
      sentAt: Date.now(),
      token: await tokenFor(c2, ["fleet:command"]),
    });
    const command = { ...opts, requirement: "fleet:command" };
    expect(await verifyFleetMessage(anchor, order, { ...command, audience: other.did })).toMatchObject({
      accepted: false,
      check: "audience",
    });
    expect((await verifyFleetMessage(anchor, order, { ...command, audience: target.did })).accepted).toBe(true);
  });
});

describe("ECW scenario data", () => {
  it("uses only valid capability names", () => {
    for (const entry of REGISTRY) expect(() => assertValidCapabilityName(entry.name)).not.toThrow();
    for (const action of DRONE_ACTIONS) expect(() => assertValidCapabilityName(action.capability)).not.toThrow();
  });

  it("grants every member only registry or built-in names", () => {
    const registry = new Set(REGISTRY.map((r) => r.name));
    for (const member of FLEET)
      for (const c of member.capabilities) expect(registry.has(c) || !c.includes(":")).toBe(true);
  });

  it("leaves each console drone with both granted and refused buttons", () => {
    for (const drone of CONSOLE_DRONES) {
      const spec = FLEET.find((m) => m.key === drone.key)!;
      const actions = actionsFor(drone.type);
      const granted = actions.filter((a) => spec.capabilities.includes(a.capability));
      expect(granted.length).toBeGreaterThan(2);
      expect(granted.length).toBeLessThan(actions.length);
    }
  });

  it("keeps the newcomer waiting for the officer", () => {
    expect(FLEET.find((m) => m.key === ENROLL_KEY)?.enroll).toBe(true);
    expect(FLEET.filter((m) => m.enroll)).toHaveLength(1);
  });

});
