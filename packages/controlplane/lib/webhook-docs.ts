/**
 * Webhook documentation data — the single source of truth for the admin webhook docs page.
 * Example payloads are produced by feeding representative sample data through the very same
 * builders used at the emission sites (`lib/webhook-payloads.ts`), so the documented shapes never
 * drift from what is actually delivered.
 */
import type { WebhookEventDef } from "@vaultysclaw/shared";
import { CONTROLPLANE_WEBHOOK_EVENTS } from "./webhook-events";
import {
  actorPayload,
  actorDeletedPayload,
  harnessConfigPayload,
  harnessCoverageDegradedPayload,
  harnessToolDeniedPayload,
  certificatePayload,
  customCapabilityPayload,
  modelPayload,
  proxyConfigPayload,
  workspacePayload,
  killSwitchPayload,
  externalAgentPayload,
  tokenRefusedPayload,
  trustedIssuerPayload,
} from "./webhook-payloads";

// ── Representative sample domain objects ────────────────────────────────────

const sampleActor = {
  did: "did:vaultys:0027e83f5d035a5dc5651126a10606f2f4d9701e",
  name: "research-assistant",
  kind: "openclaw",
  workspaceId: "ws_9f3a2b",
  registeredAt: "2026-07-16T09:20:00.000Z",
  lastSeen: "2026-07-16T09:25:00.000Z",
};

const sampleCertificate = {
  id: "cert_7c8d9e",
  agentDid: sampleActor.did,
  workspaceId: sampleActor.workspaceId,
  capabilities: ["file_access", "internet_access"],
  certFormat: "challenger",
  status: "active",
  issuedBy: "did:vaultys:0071ec50c977d4e05682764806c7fc03556de6af",
  issuedAt: "2026-07-16T09:24:00.000Z",
  expiresAt: "2027-07-16T09:24:00.000Z",
  revokedAt: null,
  revokedBy: null,
  revokedReason: null,
};

const sampleWorkspace = {
  id: "ws_9f3a2b",
  name: "Acme Research",
  slug: "acme-research",
  description: "Workspace for the research team",
  color: "#6366f1",
  isDefault: false,
  createdAt: "2026-07-16T09:00:00.000Z",
  // `null` on a trust override means "inherits the org-wide setting", which is
  // the common case — so the sample shows one pinned field and one inherited,
  // the shape a reader most needs to be able to tell apart.
  certFailMode: "open",
  certStapleTtlSeconds: null,
};

/** Shaped like `db/model.dao.ts`'s `SafeModel` — `workspaceAccess` rows and the
 *  `hasApiKey` flag included, `apiKeyEnc` absent, exactly as the emission sites see it. */
const sampleModel = {
  id: "mdl_4b2c1a",
  name: "GPT-4o",
  description: "General-purpose model for the research team",
  provider: "openai",
  modelId: "gpt-4o",
  baseUrl: "https://api.openai.com/v1",
  litellmModelName: "openai/gpt-4o",
  isActive: true,
  hasApiKey: true,
  workspaceAccess: [{ workspaceId: "ws_9f3a2b" }],
  createdBy: "did:vaultys:0071ec50c977d4e05682764806c7fc03556de6af",
  createdAt: "2026-07-16T09:10:00.000Z",
};

const sampleCustomCapability = {
  id: "cap_7d1e9f",
  name: "acme:invoice.approve",
  vendor: "acme",
  action: "invoice.approve",
  label: "Approve invoices",
  description: "Marks an invoice approved in the Acme ERP.",
  group: "Finance",
  createdBy: "did:vaultys:0071ec50c977d4e05682764806c7fc03556de6af",
  createdAt: "2026-07-16T09:15:00.000Z",
};

const sampleTrustedIssuer = {
  id: "iss_5e2d8c",
  name: "Acme agents",
  issuer: "https://agents.example.com",
  tenantClaimName: "organization_id",
  tenantClaimValue: "org_42",
  defaultCapabilities: ["api_call"],
  workspaceId: "ws_9f3a2b",
  maxAgents: 100,
  isActive: true,
};

// ── event type → example payload (mirrors the emission sites) ───────────────

const EXAMPLE_PAYLOADS: Record<string, Record<string, unknown>> = {
  "actor.registration_requested": {
    did: sampleActor.did,
    name: sampleActor.name,
    kind: sampleActor.kind,
    registrationId: "reg_3f4a5b",
  },
  "actor.approved": actorPayload(sampleActor),
  "actor.denied": { did: sampleActor.did, name: sampleActor.name, kind: sampleActor.kind },
  "actor.updated": actorPayload(sampleActor),
  "actor.deleted": actorDeletedPayload(
    { ...sampleActor, kind: "harness", name: "fx-macbook" },
    ["cert_9a1b2c3d", "cert_4e5f6a7b"]
  ),
  "harness.config_updated": harnessConfigPayload(
    { ...sampleActor, kind: "harness", name: "fx-macbook" },
    { resourceRules: [{ id: "deny-ssh", subject: "any", resources: ["file:///Users/fx/.ssh/*"], effect: "deny" }] },
    {
      mode: "explicit",
      sandbox: "require",
      maxStatusAgeSeconds: 3600,
      resourceRules: [
        { id: "deny-ssh", subject: "any", resources: ["file:///Users/fx/.ssh/*"], effect: "deny" },
        { id: "no-docker", subject: "any", resources: ["exec://docker"], effect: "deny" },
      ],
    }
  ),
  "harness.tool_denied": harnessToolDeniedPayload(
    { ...sampleActor, kind: "harness", name: "fx-macbook" },
    {
      eventId: "9f2c4e1a0b7d4c3e8a1f5b6c7d8e9f01",
      occurredAt: new Date("2026-11-12T09:41:07.000Z"),
      vendor: "cursor",
      tool: "Read",
      capability: "file_read",
      resource: "file:///Users/fx/.aws/credentials",
      reason: "refused: on the safety floor (/Users/fx/.aws)",
      floorRefused: true,
      ruleId: null,
      certId: null,
    },
    0
  ),
  "harness.coverage_degraded": harnessCoverageDegradedPayload(
    { ...sampleActor, kind: "harness", name: "fx-macbook" },
    {
      mode: "enforce",
      scope: "machine",
      tamperResistant: true,
      vendors: [
        { vendor: "claude-code", level: "enforcing", reasons: [] },
        { vendor: "cursor", level: "ungoverned", reasons: ["the decision hook is not installed; tool calls are only watched"] },
      ],
    },
    [
      {
        vendor: "cursor",
        from: "partial",
        to: "ungoverned",
        reasons: ["the decision hook is not installed; tool calls are only watched"],
      },
    ],
    []
  ),
  "proxy.config_updated": proxyConfigPayload(
    { ...sampleActor, kind: "proxy", name: "edge-proxy-paris" },
    { rules: [{ id: "deny-openai", subject: "any", hosts: [".openai.com"], effect: "deny" }] },
    {
      mode: "explicit",
      maxStatusAgeSeconds: 3600,
      rules: [
        { id: "deny-openai", subject: "any", hosts: [".openai.com"], effect: "deny" },
        {
          id: "allow-github",
          subject: "any",
          hosts: ["api.github.com"],
          ports: [443],
          effect: "allow",
        },
      ],
    }
  ),

  "human.invited": {
    name: "Alice Martin",
    email: "alice@example.com",
    workspaceId: sampleWorkspace.id,
    expiresAt: "2026-07-23T09:24:00.000Z",
    createdBy: sampleCertificate.issuedBy,
  },
  "human.invitation_redeemed": {
    ...actorPayload({ ...sampleActor, kind: "human", name: "Alice Martin" }),
    invitedBy: sampleCertificate.issuedBy,
  },

  "certificate.issued": certificatePayload(sampleCertificate),
  "certificate.revoked": certificatePayload({
    ...sampleCertificate,
    status: "revoked",
    revokedAt: "2026-07-17T10:00:00.000Z",
    revokedBy: "did:vaultys:0071ec50c977d4e05682764806c7fc03556de6af",
    revokedReason: "No longer needed",
  }),

  // No certificate fields here on purpose: a kill switch writes nothing to the
  // ledger, so there is no cert id or revocation reason to report. `affectedActors`
  // is how many *connected* Actors were cut off at arming time.
  "killswitch.armed": killSwitchPayload(
    {
      scopeType: "workspace",
      workspaceId: "default",
      reason: "Suspected credential compromise on the build fleet",
      armedBy: "did:vaultys:0071ec50c977d4e05682764806c7fc03556de6af",
      armedAt: "2026-07-17T10:00:00.000Z",
    },
    { workspaceName: "Default", affectedActors: 12 }
  ),
  "killswitch.disarmed": killSwitchPayload(
    {
      scopeType: "workspace",
      workspaceId: "default",
      reason: "Suspected credential compromise on the build fleet",
      armedBy: "did:vaultys:0071ec50c977d4e05682764806c7fc03556de6af",
      armedAt: "2026-07-17T10:00:00.000Z",
    },
    { workspaceName: "Default" }
  ),

  "issuer.trusted": trustedIssuerPayload(sampleTrustedIssuer),
  "issuer.removed": trustedIssuerPayload(sampleTrustedIssuer),
  "external_agent.admitted": externalAgentPayload(
    { did: "urn:wag:Kx3v0vWc7p0bqk1o4iB1l9n6X8y2T5uZr3sQeHdMfGg", name: "Invoice assistant", kind: "external" },
    sampleTrustedIssuer,
    "agent_01hq8z",
    ["api_call"]
  ),
  "external_agent.cap_reached": trustedIssuerPayload(sampleTrustedIssuer),
  "token.refused": tokenRefusedPayload({
    issuer: "https://agents.example.com",
    subject: "agent_01hq8z",
    resource: "https://api.example.com",
    reason: "proof_required",
  }),

  "workspace.created": workspacePayload({
    ...sampleWorkspace,
    certFailMode: null,
    certStapleTtlSeconds: null,
  }),
  // Also fired when a workspace's trust policy changes, where `changes` is the
  // interesting half: `from: null` means the field used to inherit the org setting.
  "workspace.updated": {
    ...workspacePayload(sampleWorkspace),
    changes: [{ field: "certFailMode", from: null, to: "open" }],
  },
  // Deletion reports what it cost: `affectedGrants` is how many active certificates were scoped to
  // the workspace and were therefore revoked, `unassignedActors` how many Actors lost their
  // assignment (none of them are deleted). Recorded before the row goes, so the workspace fields
  // are still the real ones.
  "workspace.deleted": {
    ...workspacePayload(sampleWorkspace),
    unassignedActors: 4,
    affectedGrants: 2,
  },

  "capability.created": customCapabilityPayload(sampleCustomCapability),
  "capability.updated": customCapabilityPayload({
    ...sampleCustomCapability,
    label: "Approve customer invoices",
  }),
  // Deletion reports what it cost: `affectedGrants` is how many active certificates carried the
  // name and therefore stopped resolving it. Nothing else about those certificates is included —
  // an external system that needs the list can read the audit log.
  "capability.deleted": {
    ...customCapabilityPayload(sampleCustomCapability),
    affectedGrants: 3,
  },
  "model.created": modelPayload(sampleModel),
  "model.updated": modelPayload({ ...sampleModel, isActive: false }),
  // Deletion sends the identifying fields only — by the time this fires the row is gone, so the
  // emission site has nothing else left to report (same convention as workspace.deleted).
  "model.deleted": {
    id: sampleModel.id,
    name: sampleModel.name,
    provider: sampleModel.provider,
    litellmModelName: sampleModel.litellmModelName,
  },
};

export interface WebhookEventDoc extends WebhookEventDef {
  /** Full example request body ({ event, occurredAt, data }). */
  exampleBody: string;
}

/** Build the documented events, grouped by catalog group, with example bodies — restricted to
 *  the groups this package's Actor/Certificate/Workspace domain actually covers
 *  (`CONTROLPLANE_WEBHOOK_EVENTS`). */
export function buildWebhookEventDocs(): { group: string; events: WebhookEventDoc[] }[] {
  const groups: { group: string; events: WebhookEventDoc[] }[] = [];
  for (const def of CONTROLPLANE_WEBHOOK_EVENTS) {
    const data = EXAMPLE_PAYLOADS[def.type] ?? {};
    const exampleBody = JSON.stringify(
      { event: def.type, occurredAt: "2026-07-16T09:24:00.000Z", data },
      null,
      2
    );
    let g = groups.find((x) => x.group === def.group);
    if (!g) {
      g = { group: def.group, events: [] };
      groups.push(g);
    }
    g.events.push({ ...def, exampleBody });
  }
  return groups;
}

/** Outgoing HTTP headers documentation. */
export const WEBHOOK_HEADERS: { name: string; description: string }[] = [
  { name: "X-VaultysClaw-Event", description: "The event type, e.g. workspace.created." },
  { name: "X-VaultysClaw-Delivery", description: "Unique UUID for this delivery attempt." },
  { name: "X-VaultysClaw-Timestamp", description: "Milliseconds-epoch timestamp used in the signature." },
  {
    name: "X-VaultysClaw-Signature",
    description: "sha256=<hex HMAC-SHA256 of `${timestamp}.${rawBody}` with your signing secret>.",
  },
];

/** Node.js verification snippet shown in the docs. */
export const VERIFY_SNIPPET_NODE = `import crypto from "node:crypto";

// In your webhook handler — verify BEFORE parsing/trusting the body.
function verify(rawBody, headers, secret) {
  const ts = headers["x-vaultysclaw-timestamp"];
  const signature = headers["x-vaultysclaw-signature"];
  const expected =
    "sha256=" +
    crypto.createHmac("sha256", secret).update(\`\${ts}.\${rawBody}\`).digest("hex");
  // constant-time compare
  return (
    signature &&
    expected.length === signature.length &&
    crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature))
  );
}`;
