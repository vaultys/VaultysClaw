/**
 * VaultysID exchanges started over HTTP (docs/WAG_TOKENS.md §5.1).
 *
 * In memory, like the WebSocket handshakes: a half-finished `Challenger` cannot be stored. An agent must
 * therefore finish on the instance it started on. On `globalThis` because Next.js may load this module
 * once per route.
 */
import { randomBytes } from "crypto";
import { Challenger, type VaultysId, crypto as vCrypto } from "@vaultys/id";
import { WAG_CHALLENGE_SERVICE } from "@vaultysclaw/wag";
import { ServerIdentityDAO } from "@/db";
import { OAuthError } from "./errors";

const Buf = vCrypto.Buffer;
export const SESSION_SECONDS = 30;
/** Each costs us a signature and some memory, and anyone may ask for one. */
const MAX_SESSIONS = 5_000;

interface Session {
  challenger: Challenger;
  expiresAt: number;
}
const store = globalThis as unknown as { __wagSessions?: Map<string, Session> };
const sessions = (store.__wagSessions ??= new Map());

/** Sessions all live equally long, so the oldest is always first in the map. */
function dropExpired(now: number): void {
  for (const [id, session] of sessions) {
    if (session.expiresAt > now) return;
    sessions.delete(id);
  }
}

function assertContext(challenger: Challenger): void {
  const { protocol, service } = challenger.getContext();
  if (
    challenger.hasFailed() ||
    protocol !== "p2p" ||
    service !== WAG_CHALLENGE_SERVICE
  ) {
    throw new OAuthError(
      "invalid_grant",
      "The VaultysID exchange failed",
      "exchange_failed"
    );
  }
}

async function advance(
  challenger: Challenger,
  message: Uint8Array
): Promise<void> {
  try {
    await challenger.update(Buf.from(message));
  } catch {
    throw new OAuthError(
      "invalid_grant",
      "The VaultysID exchange failed",
      "exchange_failed"
    );
  }
  assertContext(challenger);
}

export async function startSession(
  opening: Uint8Array
): Promise<{ session: string; challenge: Uint8Array }> {
  const now = Date.now();
  dropExpired(now);
  if (sessions.size >= MAX_SESSIONS) {
    throw new OAuthError(
      "temporarily_unavailable",
      "Too many exchanges in progress",
      "too_many_sessions"
    );
  }
  const challenger = new Challenger(
    await ServerIdentityDAO.getServerVaultysId()
  );
  await advance(challenger, opening);
  // A completed exchange as an opening would be somebody's old one.
  if (challenger.isComplete()) {
    throw new OAuthError(
      "invalid_grant",
      "The VaultysID exchange failed",
      "exchange_replayed"
    );
  }
  const session = randomBytes(32).toString("base64url");
  sessions.set(session, {
    challenger,
    expiresAt: now + SESSION_SECONDS * 1000,
  });
  return { session, challenge: new Uint8Array(challenger.getCertificate()) };
}

/** Finish an exchange. The session is spent whatever the outcome. */
export async function finishSession(
  session: string,
  completed: Uint8Array
): Promise<{ holder: VaultysId; challenge: Uint8Array }> {
  const found = sessions.get(session);
  sessions.delete(session);
  if (!found || found.expiresAt <= Date.now()) {
    throw new OAuthError(
      "invalid_grant",
      "Unknown or expired VaultysID session",
      "unknown_session"
    );
  }
  await advance(found.challenger, completed);
  if (!found.challenger.isComplete()) {
    throw new OAuthError(
      "invalid_grant",
      "The VaultysID exchange is not finished",
      "exchange_incomplete"
    );
  }
  return {
    holder: found.challenger.getContactId().toVersion(1),
    // What the client sent, and so what it hashed: another implementation may encode it differently.
    challenge: completed,
  };
}
