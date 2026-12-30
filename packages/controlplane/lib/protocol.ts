/**
 * The connection protocol — deliberately smaller than
 * `@vaultysclaw/shared`'s `WSMessageType` union, which carries chat/workflow/
 * channel message types this rebuild cuts (docs/REBUILD_ARCHITECTURE.md §2).
 * This is the kind-agnostic core: identity, registration, and the
 * certificate/status protocol from docs/CERTIFICATE_WEB_OF_TRUST.md — nothing
 * kind-specific lives here (see §4.3's kind extensions).
 */

export type ProtocolMessageType =
  | "register"
  | "auth_challenge"
  | "auth_complete"
  | "auth_failed"
  | "registration_pending"
  | "heartbeat"
  | "pong"
  | "cert_status_request"
  | "cert_status_response"
  // The interactive issuance flow (trust doc §3.2b): a connected Actor
  // asks for capabilities with a plain message; once an admin approves, the
  // control plane proactively runs a service:"certificate" Challenger
  // exchange (cert_challenge, mirroring auth_challenge's mechanics exactly)
  // and delivers the result.
  | "capability_request"
  | "cert_challenge"
  | "cert_issued"
  | "cert_failed"
  | "capabilities_changed"
  | "capability_registry_changed"
  | "kill_switch"
  // A kind:"sensor" Actor's classified AI/agent process observations
  // (vaultysclaw-sensor/docs/vaultysclaw-integration.md §3) — the one
  // kind-specific message type in this file, because "report telemetry" has
  // no equivalent in the kind-agnostic core and doesn't warrant inventing
  // one just to avoid a single exception.
  | "sensor_telemetry"
  // Kind-specific configuration pushed down to a connected Actor
  // (docs/PROXY_ARCHITECTURE.md §12). Deliberately kind-*agnostic* in this
  // file even though `proxy` is its only consumer today: the payload is an
  // opaque `kindConfig` plus signed policy artefacts, which is the same shape
  // the `mcp` and `openclaw` kinds will want. A `proxy_config` message would
  // have been a kind-specific exception in a file whose stated rule is that
  // none belong here.
  | "actor_config"
  // An enforcing Actor renewing its grant. No payload; answered with an actor_config.
  | "actor_config_request"
  // A kind:"harness" Actor's tool-call decisions, recorded by vaultysclaw-hooks
  // (docs/HARNESS_HOOKS.md) and shipped by its agent. The second kind-specific
  // message, for the same reason as sensor_telemetry: an audit trail of what an
  // enforcing Actor decided has no kind-agnostic equivalent.
  | "hook_audit"
  | "hook_coverage"
  // Tokens for a connected Actor (docs/WAG_TOKENS.md §5.2). The connection is
  // already an authenticated exchange, so no second one is needed.
  | "wag_request"
  | "wag_issued"
  | "access_token_request"
  | "access_token_issued"
  | "token_failed"
  | "error";

export interface ProtocolMessage {
  messageId: string;
  type: ProtocolMessageType;
  payload: unknown;
  timestamp: string; // ISO 8601
}

/**
 * One capability an Actor's application declares it needs (docs/CUSTOM_CAPABILITIES.md).
 *
 * A **declaration**, not a request and certainly not a grant: the control plane records it so an
 * admin can see what an Actor wants — and, for a custom name that isn't in the registry yet,
 * create it — but nothing here makes a name grantable or grants it. That stays an admin action.
 */
export interface DeclaredCapability {
  name: string;
  label?: string;
  description?: string;
}

export interface RegisterPayload {
  name: string;
  /** Open-ended — "openclaw" | "mcp" | "sensor" | "device" | future kinds (§4.2, lib/actor-kinds.ts).
   *  Not human; humans onboard via login, not this handshake. Enforced, not merely documented:
   *  `isRegisterableKind` refuses a human-category kind at `handleRegister` and again at approval
   *  (see its doc comment for what a self-declared human would otherwise be exempt from). */
  kind: string;
  /** The Actor's whole capability manifest, if it has one. See {@link DeclaredCapability}. */
  declaredCapabilities?: DeclaredCapability[];
}

export interface AuthChallengePayload {
  sessionId: string;
  /** Base64-encoded Challenger certificate bytes, or "" for the server's opening message. */
  data: string;
}

export interface AuthCompletePayload {
  did: string;
}

export interface AuthFailedPayload {
  reason: string;
}

export interface RegistrationPendingPayload {
  registrationId: string;
  message: string;
}

/** Both cert-status payloads carry the signed token as-is — the server/requester decode it themselves. */
export interface CertStatusRequestPayload {
  certToken: string;
}

export interface CertStatusResponsePayload {
  certToken: string;
}

export interface ErrorPayload {
  reason: string;
}

/**
 * Kind-specific configuration for a connected Actor
 * (docs/PROXY_ARCHITECTURE.md §12). Pushed on connect and whenever the
 * Actor's `kindConfig`, certificates, its workspace's trust policy, or the
 * org-wide trust settings change.
 *
 * The two `*Token` fields are the load-bearing part, and they are tokens rather
 * than decoded objects on purpose: each is signed by the control plane and
 * verified offline by the recipient, so the transport carrying them never has to
 * be trusted. That is the correction to the superseded proxy implementation,
 * which wrote whatever arrived on the socket straight into its local database
 * and enforced it (§9).
 */
export interface ActorConfigPayload {
  /**
   * Opaque, kind-owned settings — schema belongs to the kind (§4.3 of the rebuild doc).
   *
   * **Unsigned.** Whoever can reach the socket chooses these bytes, so a recipient that acts on
   * them must not let them reduce what it enforces. Present for readability and for kinds that only
   * display their config; anything that *decides* on it should read {@link kindConfigToken}
   * instead, which carries the same object with a signature over it.
   */
  kindConfig: unknown;
  /**
   * The same settings as {@link kindConfig}, signed by the control plane and verifiable offline
   * against the recipient's pinned anchor — exactly like {@link grantToken} and
   * {@link ruleSetToken}.
   *
   * This exists because the unsigned field alone forces a recipient into an ugly compromise: a
   * pushed `mode: observe` is indistinguishable from an attacker's, so it can only ever be allowed
   * to *tighten* enforcement, and an admin cannot relax a host from the console at all. With a
   * signature the direction stops mattering — the message is an authenticated decision either way.
   *
   * Null only when the server identity is unavailable, which is a broken deployment rather than a
   * normal state; a recipient that requires signed configuration should say so loudly rather than
   * silently falling back to the unsigned copy.
   */
  kindConfigToken: string | null;
  /**
   * What an enforcing Actor (`proxy`, `harness`) may do: a host grant, `<access token>~<seal>`
   * (`packages/wag`'s `issueHostGrant`, docs/WAG_TOKENS.md §6.4). One without any right is how a
   * revocation arrives. Null for every other kind.
   */
  grantToken: string | null;
  /** A signed rule set (`lib/proxy-rules.ts`), or null when none is configured. */
  ruleSetToken: string | null;
  /**
   * The trust policy, resolved for this Actor.
   *
   * "Resolved" is the operative word, and it now covers two things. The Actor's workspace may
   * override either field of the org-wide policy, and `lib/trust-policy.ts` settles that before the
   * payload is built — a recipient has no vocabulary for workspaces and never learns one.
   *
   * And `maxStatusAgeSeconds` deliberately does **not** simply mirror
   * `trust.stapleTtlSeconds`. That setting's 0 means "force a live status query
   * every time" (trust doc §5.2) — the strictest choice available — and an
   * interception point deciding offline cannot perform a live query at all. So
   * the value is translated here rather than inherited, and 0 keeps its strict
   * meaning on the recipient: no cached status is acceptable. Negative is
   * unbounded, which has to be stated explicitly so it can never be reached by
   * omission.
   */
  trust: {
    failClosed: boolean;
    maxStatusAgeSeconds: number;
  };
}

/**
 * A plain, unsigned request — no signature needed since it only ever arrives
 * over an already-authenticated connection (trust doc §3.2b). Sent either
 * right after a fresh registration (while the connection is in the
 * "awaiting approval" phase) or by an already-connected, known Actor
 * asking for more.
 */
export interface CapabilityRequestPayload {
  requestedCapabilities: string[];
}

/** Mirrors AuthChallengePayload exactly — same mechanics, service:"certificate" instead of "auth". */
export interface CertChallengePayload {
  sessionId: string;
  data: string;
}

export interface CertIssuedPayload {
  certId: string;
  /** Base64 Challenger certificate bytes — the agent's own copy of what was just issued. */
  certificate: string;
  /**
   * The capabilities actually granted — a plain field, not read back out of the certificate's own
   * signed metadata. `github.com/vaultys/vaultysid/go`'s Challenger (vaultysclaw-sensor's client)
   * has a verification bug: `Step2`/`Finalize` reconstruct the "unsigned challenge" they check a
   * peer's signature against with metadata hardcoded to empty, instead of the metadata that was
   * actually received — any certificate whose signed metadata is non-empty fails Go-side
   * verification with "invalid signature", even though the TS side (both signing it and
   * independently re-verifying it later, e.g. the certificate detail page) is completely correct.
   * Rather than depending on every Challenger implementation handling metadata identically, the
   * certificate itself carries no metadata for this exchange — it proves mutual live presence only,
   * not *what* was granted; this field is the actual, load-bearing answer to that question.
   */
  capabilities: string[];
}

export interface CertFailedPayload {
  reason: string;
}

export interface CapabilitiesChangedPayload {
  reason: "certificate_issued" | "certificate_revoked" | "capability_deleted" | "admin_update";
  certIds?: string[];
}

/**
 * An emergency kill switch was armed and this Actor falls under it
 * (`lib/kill-switch.ts`). Pushed just before the control plane closes the
 * socket, so the holder stops authorizing immediately rather than waiting for
 * its next status refresh.
 *
 * Advisory, like every other push in this protocol: what actually stops a
 * cooperating holder is that its certificates now resolve as `revoked` on any
 * status check, and that the handshake is refused until the switch is disarmed.
 */
export interface KillSwitchPayload {
  scope: "global" | "workspace";
  workspaceId?: string;
  /** The admin's reason, verbatim — surfaced in the client's own logs. */
  reason: string;
  armedAt: string;
}

/** Ask for a Workload Authorization Grant naming this Actor. */
export interface WagRequestPayload {
  /** Where it will be used. Omit for this control plane's own token endpoint. */
  audience?: string;
  /** Space-separated. Can only narrow what the Actor holds. */
  scope?: string;
}

export interface WagIssuedPayload {
  /** `messageId` of the request, as an Actor may have several under way. */
  inReplyTo: string;
  assertion: string;
  expiresIn: number;
}

/** Exchange a grant for an access token, on the strength of this connection's own handshake. */
export interface AccessTokenRequestPayload {
  assertion: string;
  /**
   * `signVaultysIdProof` (or Go's `SignProof`) over the assertion and the **completed `auth` challenge of
   * this connection**, as last sent by the client, for the control plane's issuer URL.
   */
  proof: string;
  /** The registered URL of the service the token is for. */
  resource: string;
  scope?: string;
}

/** The token response of RFC 6749 §5.1. */
export interface AccessTokenIssuedPayload {
  inReplyTo: string;
  access_token: string;
  token_type: string;
  expires_in: number;
  scope?: string;
}

/** Either request was refused. `error` is an OAuth error code. */
export interface TokenFailedPayload {
  inReplyTo: string;
  error: string;
  reason: string;
}

export interface CapabilityRegistryChangedPayload {
  reason: "capability_created" | "capability_deleted" | "capability_updated";
  capability?: string;
}

/** Mirrors vaultysclaw-sensor's `internal/telemetry.Event`/`Workload`/`Device`/`ProcessInfo`
 *  structs field-for-field (JSON tag names) — see that repo for the authoritative shape. */
export interface SensorTelemetryEvent {
  schemaVersion: number;
  type: string;
  timestamp: string;
  device: { id: string; hostname: string; os: string };
  workload: {
    fingerprint: string;
    process: { name: string; pid: number; executable?: string; command?: string; user?: string };
    provider?: string;
    model?: string;
    aiConfidence: number;
    agentConfidence: number;
    reasons: string[];
    isMcp?: boolean;
    mcpServers?: string[];
    isLocalRuntime?: boolean;
    identityEvidence?: string;
  };
}

export interface SensorTelemetryPayload {
  events: SensorTelemetryEvent[];
}

/**
 * Mirrors sdk-go/vconn's `HookAuditPayload`. Each event is one vaultysclaw-hooks
 * spool line, forwarded verbatim by its agent, so the shape is validated on
 * arrival (`lib/hook-audit.ts`) rather than trusted: it comes from a process
 * running as the governed user, on the governed machine.
 */
export interface HookAuditPayload {
  events: unknown[];
}

/**
 * A vaultysclaw-hooks host's coverage report: per harness, whether it is
 * enforcing, partial, observe-only or ungoverned (vaultysclaw-hooks'
 * `internal/coverage`). Like the audit, a claim by the governed host — validated
 * on arrival by `parseHookCoverage`, displayed, never decided on.
 */
export type HookCoveragePayload = unknown;
