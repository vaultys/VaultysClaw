/** OAuth errors (RFC 6749 §5.2), and what we tell a caller about each refusal. */
import { WagError, type WagErrorCode } from "@vaultysclaw/wag";

export type OAuthErrorCode =
  | "invalid_request"
  | "invalid_client"
  | "invalid_grant"
  | "invalid_scope"
  | "invalid_target"
  | "unsupported_grant_type"
  | "temporarily_unavailable"
  | "server_error";

const STATUS: Partial<Record<OAuthErrorCode, number>> = {
  invalid_client: 401,
  temporarily_unavailable: 503,
  server_error: 500,
};

export class OAuthError extends Error {
  constructor(
    readonly code: OAuthErrorCode,
    /** Sent to the caller: says who must act, never what we trust. */
    description: string,
    /** For our log and events only. */
    readonly reason: string = code
  ) {
    super(description);
    this.name = "OAuthError";
  }

  get status(): number {
    return STATUS[this.code] ?? 400;
  }
}

/**
 * One text for every refusal made before a trusted signature has been checked. Telling "unknown issuer"
 * from "bad signature" would let anyone list the platforms we trust.
 */
const NOT_ACCEPTED =
  "This grant is not accepted here. The service's administrator must allow the platform that issued it.";

const DESCRIPTIONS: Partial<Record<WagErrorCode, string>> = {
  malformed:
    "The assertion is not a valid Workload Authorization Grant. The platform must fix it.",
  wrong_type:
    "The assertion is not a Workload Authorization Grant. The platform must fix it.",
  missing_claim: "The grant lacks a required claim. The platform must fix it.",
  wrong_audience:
    "The grant is for another service. The platform must request one for this issuer.",
  expired: "The grant has expired. The platform must issue a new one.",
  not_yet_valid:
    "The grant is not valid yet. The platform must check its clock.",
  lifetime_too_long:
    "The grant lives longer than this service accepts. The platform must shorten it.",
  proof_required:
    "This grant is bound to a VaultysID. The agent must prove it holds it.",
  proof_invalid: "The VaultysID proof does not verify.",
  proof_expired:
    "The VaultysID proof is too old. The agent must make a new one.",
  proof_mismatch: "The VaultysID proof was made for something else.",
  wrong_holder: "The VaultysID proof comes from another identity.",
  no_rights:
    "This agent holds no usable permission here. The service's administrator must grant one.",
};

export function toOAuthError(err: unknown): OAuthError {
  if (err instanceof OAuthError) return err;
  if (err instanceof WagError) {
    return new OAuthError(
      "invalid_grant",
      DESCRIPTIONS[err.code] ?? NOT_ACCEPTED,
      err.code
    );
  }
  return new OAuthError("server_error", "Internal error", "server_error");
}
