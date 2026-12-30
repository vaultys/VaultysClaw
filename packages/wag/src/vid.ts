/** The `vid` confirmation method (docs/WAG_TOKENS.md §4.1). */
import { VaultysId, crypto } from "@vaultys/id";
import { base64url } from "jose";

/** SHA-256 of `data`, base64url without padding. A string is hashed as UTF-8. */
export function sha256Base64url(data: Uint8Array | string): string {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return base64url.encode(new Uint8Array(crypto.hash("sha256", crypto.Buffer.from(bytes))));
}

/**
 * The thumbprint of a VaultysID: base64url(SHA-256(public id, version 1)).
 *
 * Works on a copy because `toVersion` mutates its receiver, and changing the version of the caller's
 * identity changes its DID.
 */
export function vidThumbprint(vid: VaultysId): string {
  const copy = VaultysId.fromId(crypto.Buffer.from(vid.id)).toVersion(1);
  return sha256Base64url(new Uint8Array(copy.id));
}
