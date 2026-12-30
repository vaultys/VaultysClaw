# VaultysClaw v2 — Architecture and MVP

**Status:** proposal, 2026-12-01. Nothing built. Companion to
[`UNKERNEL_SANDBOX.md`](UNKERNEL_SANDBOX.md) (the sandbox runtime). If adopted, §4 supersedes the
grant format of [`BISCUIT_CERTIFICATES.md`](BISCUIT_CERTIFICATES.md) and of
[`CERTIFICATE_WEB_OF_TRUST.md`](CERTIFICATE_WEB_OF_TRUST.md) §3.2–3.3; the rest of those documents
(ledger, status, kill switches) stands.

**Amended by [`WAG_TOKENS.md`](WAG_TOKENS.md)**, which is the reference wherever it differs from §4:
tokens are signed with ES256 rather than EdDSA; the VaultysID is named by `cnf.vid`, and a token
carries `vid` or `jkt`, never both; `jkt` is a temporary key the VaultysID certifies, not the
runtime's own Ed25519 key; and agents identify themselves with a Workload Authorization Grant.

## 1. The problem, as a company has it

Almost every company running coding agents today looks the same, whatever its size: each employee
runs Claude Code, Codex or similar on their own machine, logged into a team seat or holding an API
key, with connectors (Gmail, Slack, GitHub, Drive) wired in through MCP. Every one of those
credentials sits in a file the agent can read, and every one of those connectors is reachable by
whatever text the agent last ingested.

A prompt injection in one email can therefore read the inbox and send it anywhere the agent can
reach — and the agent can reach everything the employee can.

VaultysClaw v2 replaces that setup **without changing the tools people use**, and makes the
improvement **measurable** from the first day.

## 2. Principles

1. **The agent holds no secrets.** Provider keys, seat tokens and connector tokens live outside
   the agent's reach and are added on the way out (§5).
2. **The agent has no unmediated way out.** It runs in a sandbox whose only exits are implemented
   by VaultysClaw (`UNKERNEL_SANDBOX.md` §3).
3. **Decisions come from signed grants**, verifiable offline, identical in TypeScript and Go,
   pinned by `conformance/`. No learned or heuristic blocking.
4. **Standard formats at the edges.** Grants are OAuth 2.1 access tokens; VaultysId adds
   proof-of-possession and encryption on top, and degrades to plain OAuth for verifiers that only
   know OAuth (§4).
5. **Every step of adoption moves a number** the customer can see (§7).
6. **Humans are Actors.** Approvals are signatures by a human's VaultysId, recorded in the ledger.

## 3. Components

```
┌──────────────────────────────── Control plane ─────────────────────────────────┐
│  OAuth 2.1 authorization server: token exchange (RFC 8693), RAR (RFC 9396),     │
│     sender-constrained JWT access tokens (RFC 9068 + cnf)                      │
│  Ledger: grants, revocation, kill switches, approvals (all signed)             │
│  Credential vault: upstream tokens, sealed to the runtime that may use them    │
│  LLM gateway: Model Registry → LiteLLM, provider keys added centrally          │
│  Rollout console: Discover → Enroll → Move → Close → Enforce, with metrics     │
└──────────▲──────────────────────────────────────────▲─────────────────────────┘
           │ grants, sealed credentials, status        │ inventory, coverage
           │ ▼ audit, holds                            │
┌──────────┴───────────────────────────┐     ┌─────────┴─────────────┐
│ Runtime  (`vaultysclaw`, per user)   │     │ Sensor (discovery)    │
│  VaultysId of the runtime Actor      │     │  harnesses running    │
│  enforcement point + credential      │     │  credentials on disk  │
│  routes + approval holds             │     │  (fingerprints only)  │
│  ┌──────── sandbox (unkernel) ────┐  │     └───────────────────────┘
│  │ claude / codex / openvscode    │  │
│  │ vaultysclaw-hooks (audit only) │  │
│  │ no secrets · no raw network    │  │
│  └────────────────────────────────┘  │
└──────────────────────────────────────┘
```

| Component | Role in v2 | From today |
|---|---|---|
| **Runtime** (`packages/cli`, new) | The product's centre: launches the sandbox, decides every exit, adds credentials, holds and releases outbound actions, reports audit. | New. Uses `@vaultysclaw/sdk` (`ActorRuntime`) and `@vaultysclaw/trust`. |
| **Control plane** | Becomes an OAuth authorization server in addition to the ledger; hosts the vault, the gateway and the rollout console. | Ledger, handshake, status protocol, kill switches, webhooks, Model Registry kept. |
| **Sensor** | Narrowed to discovery: which harnesses run, which credentials are on disk, which sessions are unmanaged. | Tier-1 proxy and supervisor become optional, then retire. |
| **`vaultysclaw-hooks`** | Runs *inside* the sandbox as the semantic audit layer (tool name, arguments, MCP tool). Not a boundary. | Unchanged code; new placement. |
| **`packages/policy`, `packages/trust`, `sdk-go`** | Grant format becomes JWT (§4); `resolvePermission` and `CertScope` semantics unchanged. | Format layer replaced, decision layer kept. |

## 4. Grants: OAuth tokens with a VaultysId layer

### 4.1 Format

A grant is a **JWT access token** (RFC 9068) signed by the control plane, with three additions,
each of which is an existing OAuth extension:

```jsonc
{
  "iss": "https://claw.example.com",
  "sub": "did:vaultys:<human>",                     // on whose behalf
  "act": { "sub": "did:vaultys:<agent runtime>" },  // who is acting (RFC 8693)
  "aud": "vaultysclaw:runtime",
  "iat": 1764590000, "exp": 1764590900, "jti": "…",
  "cnf": {
    "jkt": "<RFC 7638 thumbprint of the runtime's Ed25519 key>",
    "vid": "<VaultysId fingerprint>"                // VaultysClaw extension
  },
  "authorization_details": [                        // RFC 9396
    { "type": "vaultysclaw", "capability": "mail_read",  "resourcePattern": "gmail://label/support/*" },
    { "type": "vaultysclaw", "capability": "mail_send",  "resourcePattern": "mailto:*@example.com" },
    { "type": "vaultysclaw", "capability": "internet_access",
      "limits": { "allowedDomains": ["registry.npmjs.org", "pypi.org"] } }
  ],
  "vc_grant": "<ledger certificate id>",            // links to the ledger row and its status
  "vc_session_policy": { "taint": "external-content", "tainted_egress": "hold" }
}
```

- **`authorization_details`** carries exactly what `CertScope` and `ResourceLimits` carry today, so
  `resolvePermission` consumes it with an adapter, not a rewrite. The 37 permission vectors in
  `conformance/` keep their meaning.
- **`act`** is the delegation chain: agent acting for a human, nested `act` for agent-to-agent
  delegation. Obtained by token exchange at the control plane (online), never by holder-side
  attenuation (§4.4).
- **`cnf`** binds the token to the holder's key. A standard OAuth verifier ignores `vid`; a
  VaultysClaw verifier also requires a proof of possession by that VaultysId (§4.2).

Signature algorithm: **EdDSA (Ed25519)** for the control plane, so every JOSE library verifies it.
VaultysId-specific key types (hybrid Dilithium, FIDO2) live in the proof of possession, where
VaultysClaw controls the verifier, not in the token signature.

### 4.2 Proof of possession

- **On the control-plane WebSocket:** the Challenger session is the proof, as today.
- **Over HTTP** (runtime → gateway, runtime → MCP server that knows VaultysClaw): a DPoP-shaped proof
  (`htm`, `htu`, `iat`, `jti`, `ath` = hash of the token) signed with `signCert` by the VaultysId,
  in a `VaultysClaw-PoP` header. Any VaultysId key type works here.
- **To a plain OAuth resource server:** the token is presented as an ordinary bearer or DPoP token;
  only `iss`, `exp`, `aud` and `authorization_details` are checked there. This is the compatibility
  path, used only for low-risk audiences.

### 4.3 Encryption to the recipient

Anything that carries a secret travels as a **nested JWT: signed, then encrypted (JWE) to the
recipient's VaultysId**. VaultysId already has an X25519 key agreement key
(`X25519KeyAgreementKey2019` in `@vaultys/id`), so this is standard `ECDH-ES` over X25519
(RFC 8037), interoperable with any JOSE library.

| What | Encrypted to | Why |
|---|---|---|
| Upstream credentials delivered by the vault (§5) | the runtime's VaultysId | Only that runtime, on that machine, can use them; a copy in a log or a proxy is inert. |
| Grants | the runtime's VaultysId | Defence in depth; the grant already requires possession, so encryption mainly keeps `authorization_details` out of logs. |
| Approvals pushed to a human's device | the human's VaultysId | The held payload (an email body, say) is itself sensitive. |

Grants are **never** handed into the sandbox. The agent sees neither grants nor credentials.

### 4.4 Lifetime, revocation, kill switches

- Grant tokens are short-lived (≈15 minutes) and refreshed by the runtime over the authenticated
  WebSocket. Refresh consults the ledger, the kill switch (`lib/kill-switch.ts`) and the custom
  capability registry — the same checks `handleCertStatusRequest` makes today.
- Revocation: the ledger row is revoked; the next refresh fails; the runtime is also pushed a
  signed status so it stops before expiry.
- Kill switch: refresh is refused while armed; the runtime snapshots and parks the sandbox
  (`UNKERNEL_SANDBOX.md` §3.5) and resumes when disarmed.
- `CertificateStatus` stays the four-value union. Humans stay exempt from kill switches.

**Consequence accepted:** no offline delegation. Biscuit's holder-side attenuation is given up in
exchange for OAuth compatibility; agents are online, and an online token exchange is also where
delegation gets audited.

## 5. Credentials: the agent holds none

| Credential | Where it lives | Where it is added |
|---|---|---|
| LLM provider key (API) | Control plane, Model Registry (encrypted, `lib/vault.ts`) | The LLM gateway (LiteLLM). Laptops never see it. |
| LLM seat token (Team/Enterprise OAuth login) | Vault, sealed to the user's runtime | The runtime's LLM route, as an `Authorization` header. *Check vendor terms first; the gateway path avoids the question.* |
| Connector tokens (Gmail, Slack, GitHub, Drive, remote MCP) | Vault, sealed to the runtime | The runtime's credential routes: the guest calls `http://<service>.vaultysclaw.internal`, the runtime decides, adds the token, forwards. |
| Git | as connector | `git config url."http://github.vaultysclaw.internal/".insteadOf https://github.com/` in the guest. |

The runtime keeps credentials **in memory only**, decrypted from the sealed copy on start. `adopt`
(§7, step 3) imports existing on-disk credentials into the vault and removes them from the disk.

## 6. Exfiltration model

Sandboxing removes *covert* exits: raw sockets, DNS tunnelling (the guest's resolver never reaches a
real one; names are resolved only after the allow-list passes), and any write to an authenticated
service (the guest has no tokens). What remains are *legitimate* exits, and the design closes them in
layers:

1. **Every exit is a host route.** Authenticated writes go through a credential route; anonymous
   writes are prevented by keeping the network allow-list to read-only destinations (mirrors,
   docs). The runtime therefore sees every way out.
2. **Scoped grants.** `mail_send` on `mailto:*@example.com`, `mail_read` on chosen labels,
   `mcp://github/create_issue` on private repos only. Plain `authorization_details`.
3. **Session taint.** When a route serves untrusted content into the session — mail from an
   external sender, a fetched page, an issue by an outsider — the session is tainted for its
   lifetime. A tainted session may only write to internal destinations; any other outbound action
   is **held**, not dropped. A new session starts clean. Deterministic, per the grant's
   `vc_session_policy`.
4. **Signed approvals.** A held action is shown to its owner with the actual payload (recipient,
   body, attachments), in the console or pushed through Apprise. Approving is a signature by the
   human's VaultysId, recorded in the ledger. Rejecting or timing out returns a reasoned error to the
   agent.
5. **One Actor per job.** The inbox agent and the coding agent are distinct Actors with distinct
   grants; an injection is bounded by one grant.
6. *(Later)* **Quarantined reader** for the most sensitive inboxes: a second model reduces raw mail
   to structured fields, and the main agent never sees the raw text.

Also required: the IDE web UI served from the sandbox (`UNKERNEL_SANDBOX.md`, graphical mode) gets a
strict Content-Security-Policy, or markdown images become an exit through the host browser.

Not solved, and said so in the product: leaks to a wrong *internal* recipient (detectable, not
preventable); data hidden in legitimate output that later becomes public (tainted sessions' commits
can be flagged); approval fatigue (prefer narrow grants to frequent holds); the LLM provider sees all
context (contractual; set retention on the gateway).

## 7. Adoption, as the console's backbone

The console is reorganised around five steps. Each has a view, a metric, and a webhook event so the
customer's own tooling can track it.

| Step | What the customer does | Console view | Metric |
|---|---|---|---|
| **1. Discover** | Deploy the sensor (MDM). | Per person: harnesses seen, credentials found on disk (path + fingerprint, never the value), MCP servers configured. | **Credentials reachable by agents** — the baseline. Unmanaged agent sessions. |
| **2. Enroll** | Employees run `vaultysclaw enroll`; their runtime becomes an Actor owned by their human Actor. | Funnel: discovered → enrolled → first sandboxed session. | % of agent sessions running in the sandbox. |
| **3. Move** | `vaultysclaw adopt` imports found credentials into the vault and deletes them from disk; LLM traffic moves to the gateway. | Per credential: found → adopted → removed. | Credentials reachable → **0**. |
| **4. Close** | Revoke personal keys at the providers; restrict provider APIs to the gateway at the firewall. | Reappearing credentials, unmanaged sessions, direct provider traffic. | Regressions per week. |
| **5. Enforce** | Switch Actors from observe to enforce; define grants per job. | Denials, holds, approvals, tainted sessions; kill switch. | Outbound actions held/denied; median approval time; time to suspend every agent. |

The **posture summary** at the top of the console is these five numbers, with their value at
step 1 kept as the reference.

New webhook events (each following the six-step rule in `CLAUDE.md`): `discovery.credential_found`,
`discovery.unmanaged_session`, `credential.adopted`, `sandbox.egress_denied`, `sandbox.egress_held`,
`approval.granted`, `approval.rejected`.

## 8. MVP

**Definition:** a company can install it on top of its existing Claude Code / Codex deployment in a
day, and show a before/after on the posture summary within a week.

| # | Deliverable | Notes |
|---|---|---|
| 1 | **Discovery** in the sensor: known config locations (`~/.claude*`, `~/.codex/`, MCP configs, `.env` in workspaces), harness processes, unmanaged sessions. Fingerprints only. | Step 1 baseline. |
| 2 | **Runtime** (`packages/cli`): `enroll`, `adopt`, `run claude`, `run codex` in unkernel behind a `SandboxBackend` interface. Network allow-list; LLM through the gateway; GitHub credential route. | Steps 2–3. |
| 3 | **Grant format v2**: JWT + `cnf` + `authorization_details` + `act`, JWE sealing to VaultysId. TS (`packages/policy`) and Go (`sdk-go`), new `conformance/` fixtures verified by both. | Replaces packcert issuance; existing permission vectors keep passing. |
| 4 | **Gmail, end to end**: credential route, scoped `mail_read` / `mail_send`, session taint, holds, approval signed by the human. | The demo: an injected email tries to send data out; the console shows the held message. |
| 5 | **Rollout console**: the five views and the posture summary. | Step 4–5 views can be thin. |

**Out of the MVP:** graphical / IDE mode, the in-browser workspace, harnesses beyond Claude Code and
Codex, Slack/Drive routes, quarantined reader, offline delegation, retiring the tier-1 proxy and
supervisor (they keep working in the meantime).

**Suggested order:** 3 (format — everything depends on it) → 2 (runtime with an observe mode, so it
can ship early) → 1 → 4 → 5. The spike in `UNKERNEL_SANDBOX.md` §6 phase 0 runs first and decides
whether unkernel is the default backend.

## 9. Migration from today

| Today | v2 |
|---|---|
| packcert grants, Biscuit draft | JWT grants (§4). Existing certificates honoured until expiry; issuance switches. |
| Challenger handshake, ledger, `cert_status_response` | Kept. Status signing becomes the refresh path. |
| Kill switches, trust policy, custom capabilities registry | Kept, consulted at refresh. |
| Sensor tier-1 proxy, supervisor tier A/B | Kept during MVP; retired once the runtime covers the same harnesses. |
| `vaultysclaw-hooks` on the host | Moves inside the sandbox; host mode stays for machines without the runtime. |
| Console sections (actors, certificates, workspaces, kill switch, integrations…) | Kept, regrouped under the five steps; Actors and grants remain the detail views. |

Not a rewrite: the runtime and the authorization server are the new core, and existing parts move
onto them one at a time.

## 10. Repository layout

The repository is reorganised by role — what is deployed, what is a library, what is Go, what is
development tooling — so the new core (runtime + sandbox) has an obvious home.

```
apps/                         deployables
  control-plane/              ← packages/controlplane  (+ lib/oauth, lib/vault, lib/rollout)
  dispatcher/                 ← packages/webhook-dispatcher
  runtime/                    NEW — the `vaultysclaw` CLI: enroll, adopt, run
  docs/                       ← docs-site
packages/                     TypeScript libraries
  policy/                     grant format v2 (JWT, cnf, JWE sealing), capability grammar, resource URIs
  trust/                      resolvePermission — unchanged
  sdk/                        ActorRuntime — unchanged
  sandbox/                    NEW — SandboxBackend, unkernel backend, network backend, credential
                              routes, mounts, taint + holds
  shared/                     webhook event catalog (+ v2 events)
go/                           one go.work
  sdk/                        ← sdk-go
  sensor/                     ← vaultysclaw-sensor (narrowed to discovery over time)
  hooks/                      ← vaultysclaw-hooks (also built for linux/arm64, the sandbox guest)
conformance/                  unchanged; gains grant-v2 fixtures
tools/                        development only, never shipped
  simulator/                  ← packages/simulator
  videos/                     ← packages/videos
deploy/                       ← docker/
docs/
  architecture/               this document, UNKERNEL_SANDBOX, HARNESS_HOOKS, PROXY_ARCHITECTURE…
  decisions/                  short decision records (e.g. Biscuit superseded by OAuth grants)
  archive/                    design history that no longer describes the code
```

Rules:

- **`packages/sandbox` is the library, `apps/runtime` the CLI**, so every enforcement decision is
  testable without booting a CLI; only `apps/` performs I/O, as `policy`/`trust` already require.
- **Token signing, verification and sealing live in `packages/policy`** (pure). The authorization
  server's endpoints, the vault's storage and the rollout views live in `apps/control-plane/lib/`.
- **npm package names do not change** (`@vaultysclaw/policy`, `trust`, `sdk`, `shared`); only
  directories move. The Go module paths do change with the move (`…/sdk-go` → `…/go/sdk`), in the
  same PR.

Migration, each step its own PR:

1. **Cleanup** — remove dead tests and stale config, archive obsolete docs. No behaviour change.
2. **Move only** — `git mv` into the layout above; update `pnpm-workspace.yaml`, `turbo.json`, root
   scripts, Dockerfiles and compose files, Go import paths, CI, and the `CLAUDE.md` tables. Done when
   every suite (including both halves of `conformance/`) passes unchanged.
3. **Scaffold** — empty `packages/sandbox` and `apps/runtime`, wired into turbo and CI.
4. **MVP features**, in the order of §8.

A tree-wide move conflicts with nearly every open branch: land in-flight branches first, and merge
step 2 quickly.

## 11. Risks and open questions

- **unkernel maturity** (weeks old, unaudited host-side code). Mitigated by `SandboxBackend`
  (container / bubblewrap backend for Linux servers) and by keeping the existing tiers alive.
- **Vendor terms** for seat tokens added by a local process; the gateway path avoids it for API
  customers.
- **Which harnesses accept a plain-HTTP base URL** — to be listed by the spike.
- **Grant lifetime vs. control-plane availability**: 15-minute tokens mean an unreachable control
  plane stops agents after 15 minutes. Is fail-closed the right default for every customer, or a
  per-workspace setting?
- **Central vs. on-runtime use of connector tokens**: MVP adds them on the runtime; a fully central
  broker (laptop holds nothing even in memory) is stronger but puts the control plane in the data
  path.
- **`mailto:` and `gmail://` resource schemes** are new; they need entries in the resource grammar
  and conformance cases on both sides.
- **License** of unkernel (GPL-2.0-or-later) before distribution.
