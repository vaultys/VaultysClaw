/**
 * The fleet mesh: how one member proves to another that a message is from it *and* that it is
 * still allowed to send it. Pure — the transport is `main.ts`'s in-memory radio.
 *
 * A message is signed with the sender's own VaultysId and carries the sender's current access token
 * (docs/WAG_TOKENS.md §6), bound to that same VaultysId by `cnf.vid`. A recipient accepts it only if
 * every check below passes, using nothing but the control plane's published token keys: no shared
 * fleet secret, and no call home on the hot path. That is what makes revocation reach a peer that
 * never talks to the control plane about the sender — and what bounds it: a revoked sender gets no
 * new token, and is believed until its last one expires.
 */
import { VaultysId } from "@vaultys/id";
import { decodeCertUnsafe, openCert, signCert, type AgentCapability } from "@vaultysclaw/policy";
import { resolvePermission } from "@vaultysclaw/trust";
import {
  assertVidHolder,
  generateSigningKey,
  issueAccessToken,
  verifyAccessToken,
  vidThumbprint,
  WagError,
  type AccessToken,
  type KeySet,
} from "@vaultysclaw/wag";

export interface FleetMessageBody {
  type: "fleet_msg";
  id: string;
  from: string;
  /** The sender's public VaultysId, base64 — what the signature is checked against, and what the
   *  `from` DID must derive from. */
  publicId: string;
  messageType: string;
  payload: Record<string, unknown>;
  sentAt: number;
  /** The sender's access token. Useless to anyone who cannot also sign as this sender. */
  token: string | null;
}

export type CheckName =
  | "signature"
  | "identity"
  | "freshness"
  | "replay"
  | "audience"
  | "token"
  | "token-signature"
  | "token-holder"
  | "token-age"
  | "capability";

export interface Verdict {
  accepted: boolean;
  /** The check that decided — the failing one, or "capability" when everything passed. */
  check: CheckName;
  reason: string;
  from?: string;
  messageType?: string;
}

export async function signFleetMessage(
  vid: VaultysId,
  input: Omit<FleetMessageBody, "type" | "publicId" | "from"> & { from?: string }
): Promise<string> {
  const body: FleetMessageBody = {
    type: "fleet_msg",
    id: input.id,
    from: input.from ?? vid.did,
    publicId: Buffer.from(vid.id).toString("base64"),
    messageType: input.messageType,
    payload: input.payload,
    sentAt: input.sentAt,
    token: input.token,
  };
  return signCert(vid, body);
}

/** What a recipient trusts: whose tokens, signed with which keys, and for which service. */
export interface TokenAnchor {
  issuer: string;
  keys: KeySet;
  /** The mesh's own resource URL: a token issued for another service is refused here. */
  resource: string;
}

export interface VerifyOptions {
  /** The capability the sender must hold for this message — or a list, any one of which will do. */
  requirement: string | readonly string[];
  /** How old a message may be before it counts as a replay. */
  maxMessageAgeMs: number;
  now?: number;
  /** The recipient's own DID, for messages that name one (`payload.target`, as orders do). Without
   *  it, a genuine order captured on its way to one drone is a valid order for every other drone
   *  until it ages out. */
  audience?: string;
  /** Message ids this recipient has already accepted — an exact replay inside the window. */
  seen?: { has(id: string): boolean; add(id: string): unknown };
}

const deny = (check: CheckName, reason: string, extra: Partial<Verdict> = {}): Verdict => ({
  accepted: false,
  check,
  reason,
  ...extra,
});

function denyToken(err: WagError, extra: Partial<Verdict>): Verdict {
  switch (err.code) {
    case "expired":
      return deny("token-age", "Jeton expiré — refus par défaut", extra);
    case "wrong_holder":
      return deny("token-holder", "Jeton appartenant à un autre acteur", extra);
    case "bad_signature":
    case "unknown_key":
    case "untrusted_issuer":
      return deny("token-signature", "Jeton falsifié : non signé par le plan de contrôle", extra);
    default:
      return deny("token", `Jeton refusé (${err.code})`, extra);
  }
}

export async function verifyFleetMessage(
  anchor: TokenAnchor,
  message: string,
  opts: VerifyOptions
): Promise<Verdict> {
  const now = opts.now ?? Date.now();
  const claimed = decodeCertUnsafe(message) as Partial<FleetMessageBody> | null;
  if (!claimed || claimed.type !== "fleet_msg" || typeof claimed.publicId !== "string") {
    return deny("signature", "Message illisible");
  }
  let sender: VaultysId;
  try {
    sender = VaultysId.fromId(Buffer.from(claimed.publicId, "base64") as never).toVersion(1);
  } catch {
    return deny("signature", "Clé publique de l'émetteur invalide");
  }
  const body = openCert(sender, message) as FleetMessageBody | null;
  if (!body) return deny("signature", "Signature invalide");
  const extra = { from: body.from, messageType: body.messageType };

  if (sender.did !== body.from) {
    return deny("identity", "Usurpation d'identité : la signature n'est pas celle de l'émetteur annoncé", extra);
  }
  if (now - body.sentAt > opts.maxMessageAgeMs || body.sentAt - now > opts.maxMessageAgeMs) {
    return deny("freshness", "Message rejoué ou hors délai", extra);
  }
  const replayed = () => deny("replay", "Message déjà reçu (rejeu)", extra);
  if (opts.seen?.has(body.id)) return replayed();
  if (opts.audience && body.payload?.target !== opts.audience) {
    return deny("audience", "Ordre destiné à un autre acteur (rejeu détourné)", extra);
  }
  if (!body.token) return deny("token", "Aucun jeton d'accès joint", extra);

  let token: AccessToken;
  try {
    token = await verifyAccessToken(body.token, {
      keys: anchor.keys,
      issuer: anchor.issuer,
      audience: anchor.resource,
      now,
    });
    assertVidHolder(token, sender);
  } catch (err) {
    if (err instanceof WagError) return denyToken(err, extra);
    throw err;
  }
  const accepted = typeof opts.requirement === "string" ? [opts.requirement] : opts.requirement;
  const allowed = accepted.some(
    (capability) => resolvePermission({ capability: capability as AgentCapability }, token.certificates, now).allowed
  );
  if (!allowed) {
    const names = accepted.map((r) => `« ${r} »`).join(" ou ");
    return deny("capability", `Non autorisé : ${names} absent du jeton`, extra);
  }
  // Again, and with nothing awaited before `add`: two copies may have been verified side by side.
  if (opts.seen?.has(body.id)) return replayed();
  opts.seen?.add(body.id);
  return { accepted: true, check: "capability", reason: "Accepté", ...extra };
}

export interface TokenView {
  subject: string;
  assurance: string;
  /** Milliseconds since the epoch. */
  issuedAt: number;
  expiresAt: number;
  capabilities: string[];
}

/** Read a token without verifying it — display only, never a decision. */
export function peekToken(token: string | null): TokenView | null {
  if (!token) return null;
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    return {
      subject: claims.sub,
      assurance: claims.vaultys.assurance,
      issuedAt: claims.iat * 1000,
      expiresAt: claims.exp * 1000,
      capabilities: claims.authorization_details.flatMap((g: { capabilities: string[] }) => g.capabilities),
    };
  } catch {
    return null;
  }
}

/**
 * What an attacker holding the drone's key — but not the control plane's — can produce: a well-formed
 * token granting itself whatever it likes, bound to the key it does hold and naming the control plane's
 * own signing key, but signed with another. Exists to be refused.
 */
export async function forgeToken(
  anchor: TokenAnchor,
  holder: VaultysId,
  capabilities: string[]
): Promise<string> {
  const { signing } = await generateSigningKey(anchor.keys.keys[0]?.kid ?? "forged");
  const { token } = await issueAccessToken({
    issuer: anchor.issuer,
    subject: holder.did,
    audience: anchor.resource,
    key: signing,
    assurance: "verified",
    confirmation: { vid: vidThumbprint(holder) },
    certificates: [
      {
        id: "forged",
        agentDid: holder.did,
        capabilities: capabilities as AgentCapability[],
        status: "active",
        issuedAt: Date.now() - 1000,
        expiresAt: null,
      },
    ],
    lifetimeSeconds: 300,
  });
  return token;
}
