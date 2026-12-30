/**
 * Why a token or a proof was refused. A closed list, shared with `sdk-go/wag` through
 * `conformance/wag-fixture.json`: callers map these to an OAuth error or an audit entry, so the two
 * sides must agree on the code and not only on the refusal.
 */
export type WagErrorCode =
  | "malformed"
  | "wrong_type"
  | "unsupported_algorithm"
  | "unknown_key"
  | "bad_signature"
  | "missing_claim"
  | "untrusted_issuer"
  | "ambiguous_issuer"
  | "wrong_audience"
  | "expired"
  | "not_yet_valid"
  | "lifetime_too_long"
  | "proof_required"
  | "proof_invalid"
  | "proof_expired"
  | "proof_mismatch"
  | "wrong_holder"
  | "no_rights";

export class WagError extends Error {
  constructor(
    readonly code: WagErrorCode,
    message: string
  ) {
    super(message);
    this.name = "WagError";
  }
}
