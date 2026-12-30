/**
 * Custom Next.js server — combines HTTP (Next.js pages/API, including the
 * VaultysId QR login flow) and the WebSocket connection lifecycle for
 * Actors in one process, on separate ports, mirroring
 * packages/control-plane's server.ts pattern.
 */
import "./lib/webrtc-polyfill";
import { createServer } from "node:http";
import { parse } from "node:url";
import next from "next";
import { WebSocketServer } from "ws";
import pino from "pino";
import { ServerIdentityDAO, WorkspaceDAO } from "./db";
import { ControlPlaneWSServer, setWSServerInstance } from "./lib/ws-server";
import { ensureBootstrapToken } from "./lib/bootstrap-token";
import { getOAuthConfig } from "./lib/oauth/config";
import { toOAuthError } from "./lib/oauth/errors";
import { ensureSigningKey } from "./lib/oauth/signing-keys";
import { UserLoginChannel } from "./lib/user-login-channel";

const logger = pino({ name: "controlplane" });

const dev = process.env.NODE_ENV !== "production";
const PORT = process.env.CONTROLPLANE_PORT ? parseInt(process.env.CONTROLPLANE_PORT, 10) : 3001;
const WS_PORT = process.env.CONTROLPLANE_WS_PORT ? parseInt(process.env.CONTROLPLANE_WS_PORT, 10) : 8081;

const app = next({ dev, port: PORT });
const handle = app.getRequestHandler();

async function main() {
  await app.prepare();

  await ServerIdentityDAO.ensureServerIdentity();
  await ensureSigningKey();
  try {
    logger.info({ issuer: getOAuthConfig().issuer }, "Token issuer ready");
  } catch (err) {
    logger.warn(
      { reason: toOAuthError(err).reason },
      "Tokens are off: APP_URL must be a bare https origin (for a local stack, set WAG_ALLOW_LOOPBACK_HTTP=1)"
    );
  }
  const workspace = await WorkspaceDAO.ensureDefault();
  logger.info({ workspace: workspace.slug }, "Default workspace ready");

  // No human yet: the first one to register becomes admin, so registration needs the setup token
  // (lib/bootstrap-token.ts). Printed once, here, and nowhere else.
  const setupUrl = await ensureBootstrapToken(
    await UserLoginChannel.hasAnyHuman(),
    process.env.APP_URL || process.env.NEXTAUTH_URL || `http://localhost:${PORT}`
  );
  if (setupUrl) {
    logger.warn(
      { setupUrl },
      "No administrator yet — open this one-time setup URL to register the first admin. It changes on every restart until an admin exists."
    );
  }

  const httpServer = createServer((req, res) => {
    handle(req, res, parse(req.url!, true)).catch((err) => {
      logger.error({ err }, "Error handling HTTP request");
      res.statusCode = 500;
      res.end("internal server error");
    });
  });
  const wss = new WebSocketServer({ port: WS_PORT });
  setWSServerInstance(new ControlPlaneWSServer(wss));
  logger.info({ port: WS_PORT }, "Control plane WebSocket server listening");

  httpServer.listen(PORT, () => {
    logger.info({ port: PORT }, "HTTP server listening");
    // Plain text, not a pino line: the one thing a developer looks for in the dev terminal —
    // more so now that every git worktree runs on its own ports (scripts/worktree.mjs).
    const slot = process.env.VAULTYSCLAW_SLOT ? ` — worktree slot ${process.env.VAULTYSCLAW_SLOT}` : "";
    process.stdout.write(
      `\n  ▸ VaultysClaw control plane ready${slot}\n` +
        `    console    http://localhost:${PORT}\n` +
        `    websocket  ws://localhost:${WS_PORT}\n\n`
    );
  });
}

main().catch((err) => {
  logger.error({ err }, "Fatal startup error");
  process.exit(1);
});
