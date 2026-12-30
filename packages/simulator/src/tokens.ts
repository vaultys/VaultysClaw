/**
 * The demonstrators' side of the control plane's tokens (docs/WAG_TOKENS.md): registering their mesh as a
 * service, reading the keys its members check tokens with, and keeping each member's token current.
 */
import type { PrismaClient } from "@prisma/client";
import type { VaultysId } from "@vaultys/id";
import { TokenRequestError, TokenSource, type ActorRuntime, type GrantProvider } from "@vaultysclaw/sdk";
import type { KeySet } from "@vaultysclaw/wag";
import { peekToken, type TokenAnchor } from "./ecw/mesh.js";

/** What an admin does under Integrations → Tokens → Services. Tokens are only issued for these. */
export async function registerService(db: PrismaClient, url: string, name: string, createdBy: string) {
  await db.tokenAudience.upsert({
    where: { url },
    create: { kind: "resource", name, url, createdBy },
    update: { name },
  });
}

/** Keys are read again this often, so a rotation is picked up without a restart. */
const KEYS_EVERY_MS = 60_000;

async function getJson(url: string): Promise<Record<string, unknown>> {
  const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(5_000) });
  if (!res.ok) throw new Error(`${url} a répondu ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

/** The control plane's published token keys. Read ahead of time, so checking a message calls nobody. */
export class TokenKeys {
  private keys: KeySet | null = null;
  private did: string | null = null;
  private readAt = 0;

  constructor(
    private readonly issuer: string,
    private readonly resource: string
  ) {}

  /** Call regularly. Keeps the previous keys when the control plane does not answer. */
  async refresh(): Promise<void> {
    if (Date.now() - this.readAt < KEYS_EVERY_MS) return;
    const metadata = await getJson(`${this.issuer}/.well-known/oauth-authorization-server`);
    if (metadata.issuer !== this.issuer) throw new Error(`${this.issuer} se présente sous un autre nom`);
    const { keys } = await getJson(String(metadata.jwks_uri));
    if (!Array.isArray(keys) || !keys.length) throw new Error("Le control plane ne publie aucune clé de jeton");
    this.keys = { keys };
    this.did = String(metadata.vaultysid_did);
    this.readAt = Date.now();
  }

  /** What `recipient` checks tokens against, or null until it has met the control plane these keys are from. */
  anchorFor(recipient: ActorRuntime): TokenAnchor | null {
    const met = recipient.controlPlaneIdentity();
    if (!this.keys || !met || met.did !== this.did) return null;
    return { issuer: this.issuer, keys: this.keys, resource: this.resource };
  }
}

/** A token this close to its end may expire on the way. */
const MARGIN_MS = 200;

/** One member's access token for the mesh, bound to its own VaultysID. */
export class MemberToken {
  /** The newest token obtained, expired or not — what an attacker holding this member keeps replaying. */
  last: string | null = null;
  /** Why the control plane refused the next one, while it does. */
  refusal: string | null = null;
  private readonly source: TokenSource;
  private pending = false;

  constructor(
    runtime: ActorRuntime,
    private readonly resource: string
  ) {
    this.source = new TokenSource(runtime);
  }

  /** Call regularly: the source decides when a new token is due. */
  async refresh(): Promise<void> {
    if (this.pending) return;
    this.pending = true;
    try {
      this.last = (await this.source.get({ resource: this.resource, binding: "vaultysid" })).token;
      this.refusal = null;
    } catch (err) {
      // Not connected, or suspended, or revoked: the member simply has no token to send.
      if (err instanceof TokenRequestError) this.refusal = err.message;
    } finally {
      this.pending = false;
    }
  }

  /** What an honest member attaches: a token that is still good, or nothing. */
  current(now = Date.now()): string | null {
    const view = peekToken(this.last);
    return view && view.expiresAt - now > MARGIN_MS ? this.last : null;
  }
}

/**
 * Present a grant at the control plane's token endpoint over HTTP, as whoever holds `prover`'s key — or
 * with no proof at all. This is exactly what a client does; the server cannot tell it is a demonstration.
 */
export async function presentGrant(
  issuer: string,
  resource: string,
  grant: string,
  prover: VaultysId | null
): Promise<{ accepted: boolean; detail: string }> {
  const holder: GrantProvider = {
    issuer,
    requestGrant: async () => grant,
    proofIdentity: () => prover,
  };
  try {
    const source = new TokenSource(holder, { allowLoopbackHttp: true });
    const lease = await source.get({ resource, binding: "vaultysid" });
    return { accepted: true, detail: `jeton « ${lease.type} » remis` };
  } catch (err) {
    if (err instanceof TokenRequestError) return { accepted: false, detail: `${err.code} — ${err.message}` };
    throw err;
  }
}
