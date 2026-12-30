/** Token requests over the runtime's own connection, against a mock control plane. */
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VaultysId } from "@vaultys/id";
import {
  generateSigningKey,
  resolveAssurance,
  signWag,
  vidThumbprint,
  verifyWag,
} from "@vaultysclaw/wag";
import { afterEach, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { ActorRuntime, envelope, Handshake, TokenSource } from "../src/index";

const CP = "https://cp.example";
let stop = () => {};
afterEach(() => stop());

it("asks for grants and tokens over its connection, with that connection as proof", async () => {
  const server = (await VaultysId.generateMachine()).toVersion(1);
  const key = await generateSigningKey("k");
  const wss = new WebSocketServer({ port: 0 });
  await new Promise((r) => wss.once("listening", r));
  wss.on("connection", (ws) => {
    const hs = new Handshake(server);
    let last = "";
    const send = (type: string, payload: unknown) =>
      ws.send(JSON.stringify(envelope(type as never, payload)));
    ws.on("message", async (raw) => {
      const { type, payload, messageId } = JSON.parse(String(raw));
      if (type === "register")
        return send("auth_challenge", { sessionId: "s", data: "" });
      if (type === "auth_challenge") {
        last = payload.data;
        const next = await hs.accept(last);
        if (next) send("auth_challenge", { sessionId: "s", data: next });
        if (hs.isComplete()) send("auth_complete", { did: hs.contactId().did });
      }
      if (type === "wag_request") {
        if (payload.audience === "https://hang.example") return ws.close();
        if (payload.audience) {
          return send("token_failed", {
            inReplyTo: messageId,
            error: "invalid_target",
            reason: "Unknown",
          });
        }
        const holder = hs.contactId().toVersion(1);
        const assertion = await signWag({
          issuer: CP,
          audience: CP,
          subject: holder.did,
          vid: vidThumbprint(holder),
          key: key.signing,
        });
        send("wag_issued", {
          inReplyTo: "someone-else",
          assertion: "wrong",
          expiresIn: 45,
        });
        send("wag_issued", { inReplyTo: messageId, assertion, expiresIn: 45 });
      }
      if (type === "access_token_request") {
        const { claims } = await verifyWag(payload.assertion, {
          registrations: [
            { id: "self", issuer: CP, keys: { keys: [key.publicJwk] } },
          ],
          audiences: [CP],
        });
        const { assurance, jkt } = resolveAssurance({
          assertion: payload.assertion,
          claims,
          audience: CP,
          proof: {
            holder: hs.contactId().toVersion(1),
            challenge: new Uint8Array(Buffer.from(last, "base64")),
            statement: payload.proof,
          },
        });
        send("access_token_issued", {
          inReplyTo: messageId,
          access_token: `${assurance} for ${payload.resource}`,
          token_type: jkt ? "DPoP" : "VaultysID",
          expires_in: 60,
        });
      }
    });
  });
  const actor = new ActorRuntime({
    name: "a",
    kind: "openclaw",
    controlPlaneWsUrl: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
    identityPath: join(mkdtempSync(join(tmpdir(), "sdk-tokens-")), "id"),
    autoReconnect: false,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  actor.on("error", () => {});
  stop = () => {
    void actor.stop();
    wss.close();
  };
  await expect(actor.requestGrant()).rejects.toThrow(/Not connected/);
  const connected = new Promise((r) => actor.once("connected", r));
  void actor.start();
  await connected;

  const source = new TokenSource(actor);
  const resource = "https://api.example";
  expect(await source.get({ resource })).toMatchObject({
    token: `verified for ${resource}`,
    type: "DPoP",
  });
  expect((await source.get({ resource, binding: "vaultysid" })).type).toBe(
    "VaultysID"
  );
  await expect(
    actor.requestGrant({ audience: "https://unknown.example" })
  ).rejects.toMatchObject({
    code: "invalid_target",
  });
  await expect(
    actor.requestGrant({ audience: "https://hang.example" })
  ).rejects.toThrow(/closed/);
});
