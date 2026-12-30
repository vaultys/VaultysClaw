/**
 * Proving that whoever presents a WAG holds the VaultysID it names (docs/WAG_TOKENS.md §5).
 *
 * The proof has two halves. The SRP exchange shows the holder is there now. The statement below ties
 * that exchange to one exact WAG, one audience and, optionally, one temporary DPoP key. It is a packcert
 * and not Challenger metadata because the Go implementation refuses a challenge with signed metadata.
 */
import { VaultysId, crypto } from "@vaultys/id";
import { openCert, signCert } from "@vaultysclaw/policy";
import { CLOCK_SKEW, PROOF_LIFETIME } from "./constants";
import { WagError } from "./errors";
import type { WagClaims } from "./grant";
import { sha256Base64url, vidThumbprint } from "./vid";

export type Assurance = "vouched" | "verified";

export interface VaultysIdProofBody {
  type: "vaultysid_proof";
  v: 1;
  /** base64url SHA-256 of the WAG, exactly as sent. */
  assertionHash: string;
  /** base64url SHA-256 of the completed challenge. */
  challengeHash: string;
  /** The authorization server's issuer identifier. */
  aud: string;
  /** Thumbprint of the DPoP key to bind the access token to. */
  jkt?: string;
  /** Seconds since the epoch. */
  iat: number;
}

export interface SignProofInput {
  assertion: string;
  challenge: Uint8Array;
  audience: string;
  jkt?: string;
  now?: number;
}

export function signVaultysIdProof(holder: VaultysId, input: SignProofInput): Promise<string> {
  const body: VaultysIdProofBody = {
    type: "vaultysid_proof",
    v: 1,
    assertionHash: sha256Base64url(input.assertion),
    challengeHash: sha256Base64url(input.challenge),
    aud: input.audience,
    ...(input.jkt ? { jkt: input.jkt } : {}),
    iat: Math.floor((input.now ?? Date.now()) / 1000),
  };
  return signCert(holder, body);
}

export interface PresentedProof {
  /**
   * The identity that **completed the exchange with us**, from our own session state. Never one read
   * out of the request.
   */
  holder: VaultysId;
  /** The completed challenge of that same session. */
  challenge: Uint8Array;
  /** The signed statement. */
  statement: string;
}

/**
 * How much we know about the agent behind a verified WAG.
 *
 * A grant bound to a VaultysID is never downgraded: without a valid proof it is refused, since a thief
 * would otherwise simply leave the proof out.
 */
export function resolveAssurance(input: {
  assertion: string;
  claims: Pick<WagClaims, "vid">;
  /** Our issuer identifier. */
  audience: string;
  proof?: PresentedProof;
  now?: number;
}): { assurance: Assurance; vid?: string; jkt?: string } {
  const { claims, proof } = input;
  if (!claims.vid) {
    // Refused and not ignored: the presenter believes a key is protecting them, and none would be.
    if (proof) throw new WagError("proof_mismatch", "This grant is not bound to a VaultysID");
    return { assurance: "vouched" };
  }
  if (!proof) throw new WagError("proof_required", "This grant needs a VaultysID proof");
  if (vidThumbprint(proof.holder) !== claims.vid) {
    throw new WagError("wrong_holder", "The proof comes from another VaultysID");
  }

  const holder = VaultysId.fromId(crypto.Buffer.from(proof.holder.id)).toVersion(1);
  const body = openCert(holder, proof.statement) as Partial<VaultysIdProofBody> | null;
  if (!body || body.type !== "vaultysid_proof" || body.v !== 1 || typeof body.iat !== "number") {
    throw new WagError("proof_invalid", "The proof statement does not verify");
  }
  const now = (input.now ?? Date.now()) / 1000;
  if (!(Math.abs(now - body.iat) <= PROOF_LIFETIME + CLOCK_SKEW)) {
    throw new WagError("proof_expired", "The proof statement is too old");
  }
  if (body.assertionHash !== sha256Base64url(input.assertion)) {
    throw new WagError("proof_mismatch", "The proof is for another grant");
  }
  if (body.challengeHash !== sha256Base64url(proof.challenge)) {
    throw new WagError("proof_mismatch", "The proof is for another exchange");
  }
  if (body.aud !== input.audience) throw new WagError("proof_mismatch", "The proof is for another server");
  if (body.jkt !== undefined && (typeof body.jkt !== "string" || body.jkt === "")) {
    throw new WagError("proof_invalid", "Invalid DPoP key thumbprint");
  }
  return { assurance: "verified", vid: claims.vid, ...(body.jkt ? { jkt: body.jkt } : {}) };
}
