/**
 * Webhook event catalog — the single source of truth shared by the control
 * plane (event enqueueing + settings UI) and the webhook-dispatcher service
 * (event delivery). Contains only types and constants; no Prisma / runtime deps
 * so it can be imported anywhere.
 *
 * Unlike notifications, webhooks have no per-user level/audience/channel: a
 * webhook subscription is org-global and simply lists the event types it wants.
 * Each event carries an explicitly-built, sanitized payload (never any secret,
 * password or key material) constructed at the domain emission site.
 */

/** Name of the BullMQ queue used for webhook jobs. */
export const WEBHOOK_QUEUE_NAME = "webhooks";

/**
 * Name of the BullMQ dead-letter queue. A webhook job that exhausts its retry
 * attempts is moved here (as a {@link DeadWebhookJob}) instead of being dropped,
 * so failed deliveries can be inspected and replayed.
 */
// BullMQ queue names may not contain ":" (reserved as its own key separator) — this was never
// actually validated until a real Queue was constructed with it for the first time, since
// index.ts's BullMQ/Prisma wiring is intentionally excluded from the unit tests (see that
// package's CLAUDE.md).
export const WEBHOOK_DLQ_NAME = "webhooks-dead";

export interface WebhookEventDef {
  /** Stable catalog key, e.g. "workspace.created". */
  type: string;
  /** Short UI label. */
  label: string;
  /** UI description shown when configuring a webhook. */
  description: string;
  /** UI grouping, e.g. "Workspaces", "Agents". */
  group: string;
}

/**
 * Payload placed on the BullMQ "webhooks" queue. `payload` is already sanitized
 * (built explicitly at the emission site — no sensitive fields). The dispatcher
 * fans it out to every active subscription whose `events` include `eventType`.
 */
export interface WebhookJob {
  eventType: string;
  /** Sanitized, event-specific data (the workspace, the agent, …). */
  payload: Record<string, unknown>;
  /** ISO 8601 timestamp of when the domain event occurred. */
  occurredAt: string;
}

/**
 * A webhook job that could not be delivered after exhausting all retry attempts.
 * Enqueued on the {@link WEBHOOK_DLQ_NAME} dead-letter queue for later inspection
 * or manual replay (re-enqueue the wrapped `job` on {@link WEBHOOK_QUEUE_NAME}).
 */
export interface DeadWebhookJob {
  /** The original job that failed. */
  job: WebhookJob;
  /** ISO 8601 timestamp of when it was dead-lettered. */
  failedAt: string;
  /** How many delivery attempts were made before giving up. */
  attemptsMade: number;
  /** Message of the last error that caused the final failure. */
  error: string;
  /**
   * Endpoint ids that DID succeed on an earlier attempt (and so were not retried
   * on the final one). A replay should skip these to avoid double-delivery.
   */
  deliveredEndpointIds: string[];
}

/**
 * The catalog. Extend this list to add new webhook events — the settings UI and
 * the dispatcher both derive from it.
 *
 * ⚠️ When you add/remove/change an event here you MUST also update its example
 * in `control-plane/lib/webhook-docs.ts` (`EXAMPLE_PAYLOADS`) so the
 * `/admin/webhooks/docs` reference stays correct — a missing entry documents an
 * empty `{}` payload. Full checklist: root CLAUDE.md → Webhooks.
 */
export const WEBHOOK_EVENTS: WebhookEventDef[] = [
  // ── Authentication ────────────────────────────────────────────────────────
  {
    type: "user.login",
    label: "User signed in",
    description: "A user successfully signed in.",
    group: "Authentication",
  },
  {
    type: "user.logout",
    label: "User signed out",
    description: "A user signed out.",
    group: "Authentication",
  },
  // ── Users ─────────────────────────────────────────────────────────────────
  {
    type: "user.created",
    label: "User created",
    description: "A new user account was created.",
    group: "Users",
  },
  {
    type: "user.updated",
    label: "User updated",
    description: "A user account was modified.",
    group: "Users",
  },
  {
    type: "user.deleted",
    label: "User deleted",
    description: "A user account was deleted.",
    group: "Users",
  },
  {
    type: "user.joined",
    label: "User joined",
    description: "A user completed onboarding and joined the organization.",
    group: "Users",
  },
  // ── Agents ────────────────────────────────────────────────────────────────
  {
    type: "agent.approval_requested",
    label: "Agent approval requested",
    description: "An agent registered and is awaiting admin approval.",
    group: "Agents",
  },
  {
    type: "agent.created",
    label: "Agent created",
    description: "An agent was approved and created.",
    group: "Agents",
  },
  {
    type: "agent.updated",
    label: "Agent updated",
    description: "An agent's configuration was modified.",
    group: "Agents",
  },
  {
    type: "agent.deleted",
    label: "Agent deleted",
    description: "An agent was deleted.",
    group: "Agents",
  },
  // ── Workspaces ────────────────────────────────────────────────────────────
  {
    type: "workspace.created",
    label: "Workspace created",
    description: "A workspace was created.",
    group: "Workspaces",
  },
  {
    type: "workspace.updated",
    label: "Workspace updated",
    description: "A workspace was modified.",
    group: "Workspaces",
  },
  {
    type: "workspace.deleted",
    label: "Workspace deleted",
    description: "A workspace was deleted.",
    group: "Workspaces",
  },
  // ── Models ────────────────────────────────────────────────────────────────
  {
    type: "model.created",
    label: "Model created",
    description: "A model was added to the registry.",
    group: "Models",
  },
  {
    type: "model.updated",
    label: "Model updated",
    description: "A model in the registry was modified.",
    group: "Models",
  },
  {
    type: "model.deleted",
    label: "Model deleted",
    description: "A model was removed from the registry.",
    group: "Models",
  },
  // ── Knowledge ─────────────────────────────────────────────────────────────
  {
    type: "capability.created",
    label: "Custom capability created",
    description: "An admin added a `vendor:action` capability to the registry, making it grantable.",
    group: "Capabilities",
  },
  {
    type: "capability.updated",
    label: "Custom capability updated",
    description: "A registry entry's label, description or group changed. The name itself is immutable.",
    group: "Capabilities",
  },
  {
    type: "capability.deleted",
    label: "Custom capability deleted",
    description:
      "A registry entry was removed. This is a mass revoke: every certificate carrying the name stops resolving it. The payload reports how many grants were affected.",
    group: "Capabilities",
  },
  {
    type: "knowledge.created",
    label: "Knowledge created",
    description: "A knowledge source was added.",
    group: "Knowledge",
  },
  {
    type: "knowledge.deleted",
    label: "Knowledge deleted",
    description: "A knowledge source was removed.",
    group: "Knowledge",
  },
  // ── Skills ────────────────────────────────────────────────────────────────
  {
    type: "skill.created",
    label: "Skill created",
    description: "A skill was added to the org library.",
    group: "Skills",
  },
  {
    type: "skill.updated",
    label: "Skill updated",
    description: "A skill in the org library was modified.",
    group: "Skills",
  },
  {
    type: "skill.deleted",
    label: "Skill deleted",
    description: "A skill was removed from the org library.",
    group: "Skills",
  },
  // ── Workflows ─────────────────────────────────────────────────────────────
  {
    type: "workflow.succeeded",
    label: "Workflow succeeded",
    description: "A workflow run completed successfully.",
    group: "Workflows",
  },
  {
    type: "workflow.failed",
    label: "Workflow failed",
    description: "A workflow run failed.",
    group: "Workflows",
  },
  // ── Actors (packages/controlplane's Actor model — replaces Agent/SensorDevice,
  // docs/REBUILD_ARCHITECTURE.md §4) ──────────────────────────────────────────
  {
    type: "actor.registration_requested",
    label: "Actor registration requested",
    description: "An Actor (human, openclaw, mcp, or sensor) connected and is awaiting admin approval.",
    group: "Actors",
  },
  {
    type: "actor.approved",
    label: "Actor approved",
    description: "An Actor's registration was approved.",
    group: "Actors",
  },
  {
    type: "actor.denied",
    label: "Actor denied",
    description: "An Actor's registration was denied.",
    group: "Actors",
  },
  {
    type: "actor.updated",
    label: "Actor updated",
    description: "An Actor's name, workspace, or profile was modified.",
    group: "Actors",
  },
  {
    // Deliberately separate from actor.updated rather than folded into it: this
    // one changes what traffic a `kind: "proxy"` Actor refuses. An operator who
    // wants to be alerted when *enforcement* changes is a different subscriber
    // from one watching renames and workspace moves, and conflating them would
    // bury a rule change in routine profile churn.
    type: "proxy.config_updated",
    label: "Proxy configuration updated",
    description:
      "An interception point's enforcement configuration changed — its rules, mode, or certificate-status bound.",
    group: "Actors",
  },
  {
    // Separate from actor.updated because it is not an edit: the Actor is gone,
    // and anything watching an estate needs to distinguish "renamed" from
    // "removed". Carries the certificates that were revoked on the way out —
    // those rows cascade away with the Actor, so this payload is the only
    // surviving record of what was destroyed.
    type: "actor.deleted",
    label: "Actor deleted",
    description:
      "An Actor was removed. Its active certificates were revoked first, and the ids of those certificates are in the payload.",
    group: "Actors",
  },
  {
    // The harness twin of proxy.config_updated, and separate from it for the
    // same reason that one is separate from actor.updated: an operator alerted
    // when enforcement changes on a *developer's laptop* is often not the one
    // watching a server-side proxy, and the blast radius of the two is different
    // enough that one subscription for both would bury the interesting one.
    type: "harness.config_updated",
    label: "Harness supervision updated",
    description:
      "A harness supervisor's enforcement configuration changed — its mode, OS confinement, resource rules, or certificate-status bound.",
    group: "Actors",
  },
  {
    // Raised by the host, not by an admin: a vaultysclaw-hooks agent reporting
    // that its hook refused a tool call in enforce mode (docs/HARNESS_HOOKS.md).
    // Observe-mode "would refuse" records never raise it — they refused nothing.
    type: "harness.tool_denied",
    label: "Harness tool call refused",
    description:
      "A coding harness governed by vaultysclaw-hooks refused a tool call in enforce mode — by the safety floor, a signed rule, or because no certificate granted it.",
    group: "Actors",
  },
  {
    // The console must never say "enforcing" for a harness that is not; this is
    // the push version of that rule, for whoever is not looking at the console.
    type: "harness.coverage_degraded",
    label: "Harness coverage degraded",
    description:
      "A vaultysclaw-hooks host reported that a coding harness became less governed: a lower coverage level, enforce mode switched to observe, or hooks no longer installed at machine scope.",
    group: "Actors",
  },
  {
    type: "human.invited",
    label: "Human invited",
    description: "An admin created a single-use invite link for a human to onboard directly.",
    group: "Actors",
  },
  {
    type: "human.invitation_redeemed",
    label: "Human invitation redeemed",
    description: "A human completed onboarding by redeeming an invite link.",
    group: "Actors",
  },
  // ── Certificates (the CapabilityCertificate ledger,
  // docs/CERTIFICATE_WEB_OF_TRUST.md) ─────────────────────────────────────────
  {
    type: "certificate.issued",
    label: "Certificate issued",
    description: "A capability certificate was issued to an Actor.",
    group: "Certificates",
  },
  {
    type: "certificate.revoked",
    label: "Certificate revoked",
    description: "A capability certificate was revoked.",
    group: "Certificates",
  },
  // ── Kill switches (the reversible, emergency counterpart to revocation —
  // packages/controlplane/lib/kill-switch.ts) ─────────────────────────────────
  {
    type: "killswitch.armed",
    label: "Kill switch armed",
    description:
      "An emergency kill switch was armed, suspending every certificate it covers org-wide or for one workspace. No certificate is revoked — the suspension is computed and reversible.",
    group: "Kill Switch",
  },
  {
    type: "killswitch.disarmed",
    label: "Kill switch disarmed",
    description:
      "An emergency kill switch was disarmed; the certificates it covered authorize again, with no re-issuance.",
    group: "Kill Switch",
  },
  // ── Tokens (docs/WAG_TOKENS.md). A token that is issued raises no event: at a
  // lifetime of seconds that would be one per agent every few seconds ─────────
  {
    type: "issuer.trusted",
    label: "Agent platform trusted",
    description: "An admin allowed an external agent platform to introduce its agents.",
    group: "Tokens",
  },
  {
    type: "issuer.removed",
    label: "Agent platform removed",
    description: "An admin removed a trusted agent platform. Its agents can obtain no new token.",
    group: "Tokens",
  },
  {
    type: "external_agent.admitted",
    label: "External agent admitted",
    description:
      "An agent of a trusted platform was seen for the first time and received that platform's default capabilities.",
    group: "Tokens",
  },
  {
    type: "external_agent.cap_reached",
    label: "External agent limit reached",
    description:
      "A trusted platform introduced more agents than allowed; new ones are refused. Raised at most once an hour per platform.",
    group: "Tokens",
  },
  {
    type: "token.refused",
    label: "Token refused",
    description:
      "An agent presented an authentic grant but was refused a token, for example without a valid VaultysID proof. Repeats are grouped.",
    group: "Tokens",
  },
];

/** Look up an event definition by its type key. */
export function getWebhookEvent(type: string): WebhookEventDef | undefined {
  return WEBHOOK_EVENTS.find((e) => e.type === type);
}

/** All event type keys, in catalog order. */
export function webhookEventTypes(): string[] {
  return WEBHOOK_EVENTS.map((e) => e.type);
}
