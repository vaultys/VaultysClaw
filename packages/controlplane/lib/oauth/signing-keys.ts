/**
 * The keys that sign our WAGs and access tokens.
 *
 * There is no "current" flag to get out of step: everything follows from `activeFrom`. A key is published
 * as soon as it exists, signs from `activeFrom` until the next key takes over, and stays published for a
 * while after, so that no verifier ever meets a token whose key it cannot find.
 */
import { randomUUID } from "crypto";
import type { SigningKey as SigningKeyRow } from "@prisma/client";
import {
  generateSigningKey,
  importSigningKey,
  type KeySet,
  type SigningKey,
} from "@vaultysclaw/wag";
import { SigningKeyDAO } from "@/db";
import { decryptSecret, encryptSecret } from "@/lib/vault";
import { OAuthError } from "./errors";

/** How long a verifier may cache our key set. */
export const JWKS_MAX_AGE_SECONDS = 300;
/** A new key is published this long before it signs: longer than the cache above. */
export const PUBLISH_BEFORE_MS = 10 * 60_000;
/** A replaced key stays published this long: longer than any token it signed. */
export const PUBLISH_AFTER_MS = 60 * 60_000;

type KeyTimes = Pick<SigningKeyRow, "kid" | "activeFrom">;

/** Pure. `rows` in the DAO's order, oldest first. */
export function keyRoles<T extends KeyTimes>(rows: readonly T[], now: number) {
  const active = rows.filter((r) => r.activeFrom.getTime() <= now);
  const current = active.at(-1) ?? null;
  const retired = rows.filter((_, i) => {
    const next = rows[i + 1];
    return (
      next !== undefined && next.activeFrom.getTime() + PUBLISH_AFTER_MS <= now
    );
  });
  return {
    current,
    upcoming: rows.filter((r) => r.activeFrom.getTime() > now),
    published: rows.filter((r) => !retired.includes(r)),
    retired,
  };
}

const CACHE_TTL_MS = 5_000;
let cache: { rows: SigningKeyRow[]; at: number } | null = null;
let imported: { kid: string; key: Promise<SigningKey> } | null = null;

async function rows(): Promise<SigningKeyRow[]> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.rows;
  const loaded = await SigningKeyDAO.list();
  cache = { rows: loaded, at: Date.now() };
  return loaded;
}

function changed(): void {
  cache = null;
  imported = null;
}

async function newKey(activeFrom: Date, createdBy: string | null) {
  const { privateJwk, publicJwk } = await generateSigningKey(randomUUID());
  return {
    kid: publicJwk.kid as string,
    publicJwk: publicJwk as never,
    privateKeyEnc: await encryptSecret(JSON.stringify(privateJwk)),
    activeFrom,
    createdBy,
  };
}

/** Called once at boot. Two instances racing here make two keys, both valid and both published. */
export async function ensureSigningKey(): Promise<void> {
  if ((await SigningKeyDAO.list()).length > 0) return;
  await SigningKeyDAO.create(await newKey(new Date(), null));
  changed();
}

export async function getSigningKey(): Promise<SigningKey> {
  const { current } = keyRoles(await rows(), Date.now());
  if (!current)
    throw new OAuthError(
      "temporarily_unavailable",
      "No signing key",
      "no_signing_key"
    );
  if (imported?.kid !== current.kid) {
    const key = decryptSecret(current.privateKeyEnc).then((jwk) =>
      importSigningKey(JSON.parse(jwk))
    );
    const entry = { kid: current.kid, key };
    imported = entry;
    // A failure must not stick for as long as the key does.
    key.catch(() => {
      if (imported === entry) imported = null;
    });
  }
  return imported!.key;
}

/** What we publish, and what we check our own tokens with. */
export async function getPublicKeys(): Promise<KeySet> {
  const { published } = keyRoles(await rows(), Date.now());
  return { keys: published.map((r) => r.publicJwk as KeySet["keys"][number]) };
}

/** Routine rotation: the new key is published now and signs in ten minutes. */
export async function rotateSigningKey(
  createdBy: string
): Promise<{ kid: string; activeFrom: Date }> {
  const { upcoming, retired } = keyRoles(
    await SigningKeyDAO.list(),
    Date.now()
  );
  if (upcoming.length > 0)
    throw new Error("A new key is already published and about to take over");
  const key = await newKey(new Date(Date.now() + PUBLISH_BEFORE_MS), createdBy);
  await SigningKeyDAO.create(key);
  await SigningKeyDAO.deleteMany(retired.map((r) => r.kid));
  changed();
  return { kid: key.kid, activeFrom: key.activeFrom };
}

/**
 * For a leaked key: drop every key and sign with a new one at once.
 *
 * Tokens in flight stop verifying here now, and elsewhere once caches of our key set expire. Verifiers
 * that pinned a copy of the key set must be given the new one.
 */
export async function replaceSigningKeys(
  createdBy: string
): Promise<{ kid: string }> {
  const key = await newKey(new Date(), createdBy);
  await SigningKeyDAO.replaceAll(key);
  changed();
  return { kid: key.kid };
}
