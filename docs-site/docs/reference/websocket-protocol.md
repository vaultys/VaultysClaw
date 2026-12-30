---
sidebar_position: 1
title: WebSocket protocol
description: Every message type an Actor exchanges with the control plane.
---

# WebSocket protocol

A small, closed message union. Unknown types are rejected rather than routed.

This is deliberately **not** a reuse of the older platform's message type union,
which still carries chat, workflow, and channel types this control plane does not
implement.

## Envelope

```ts
interface ProtocolMessage {
  messageId: string;
  type: ProtocolMessageType;
  payload: unknown;
  timestamp: string; // ISO 8601
}
```

## Message types

| Type | Direction | Purpose |
|---|---|---|
| `register` | Actor → CP | Announce a display name and kind — **not** an identity |
| `auth_challenge` | CP ↔ Actor | `Challenger` round, `service: "auth"` |
| `auth_complete` | CP → Actor | Identity proven, connection established |
| `auth_failed` | CP → Actor | Handshake rejected |
| `registration_pending` | CP → Actor | Unknown DID, awaiting admin approval |
| `heartbeat` / `pong` | Actor ↔ CP | Liveness |
| `capability_request` | Actor → CP | Request capabilities, initially or later |
| `cert_challenge` | CP ↔ Actor | `Challenger` round, `service: "certificate"` |
| `cert_issued` | CP → Actor | Certificate delivered |
| `cert_failed` | CP → Actor | Certificate exchange failed |
| `cert_status_request` | Any → CP | Ask whether a certificate is still good |
| `cert_status_response` | CP → Any | Signed status answer |
| `wag_request` / `wag_issued` | Actor → CP → Actor | A Workload Authorization Grant naming this Actor. See [Service tokens](../guides/service-tokens.md) |
| `access_token_request` / `access_token_issued` | Actor → CP → Actor | A grant and its proof, exchanged for an access token |
| `token_failed` | CP → Actor | Why either was refused. Like the answers, it names its request in `inReplyTo` |
| `actor_config` | CP → Actor | Kind-specific configuration push |
| `actor_config_request` | Actor → CP | Renew the grant in `actor_config`. No payload (`proxy` and `harness` kinds only) |
| `kill_switch` | CP → Actor | An emergency [kill switch](/docs/guides/kill-switch) covering this Actor was armed — pushed just before the socket is closed |
| `sensor_telemetry` | Actor → CP | Sensor workload observations |
| `hook_audit` | Actor → CP | A vaultysclaw-hooks host's tool-call decisions (`harness` kind only) |
| `hook_coverage` | Actor → CP | A vaultysclaw-hooks host's per-harness coverage (`harness` kind only) |
| `error` | CP → Actor | Protocol error |

## Registration

```ts
interface RegisterPayload {
  name: string;      // display label shown in the admin console
  version?: string;
  kind: string;      // open-ended: "openclaw" | "mcp" | "sensor" | "proxy" | "harness" | "device" | …
}
```

:::tip No DID, and no public key
A client **cannot assert who it is.** The registration payload carries only a
display name and a kind; the DID and public key are derived from the *completed
Challenger handshake* and persisted by the control plane from there.

This is a security property, not a detail of the encoding. A client that could
name its own DID at registration could claim to be an Actor whose key it does not
hold.
:::

`kind` is open-ended by design — a new kind requires no protocol change, and it
decides which capability allow-list an approval is filtered against. `human` is
not valid here; humans onboard through login.

## Authentication

The `Challenger` handshake, `service: "auth"`. The server opens with an empty
challenge; both sides exchange rounds until identity is proven.

```ts
interface AuthChallengePayload {
  sessionId: string;
  // Base64 Challenger certificate bytes, or "" for the server's opening message.
  data: string;
}
```

The **client is the initiator** (`pk1`) and creates the challenge with
`protocol: "p2p"`, `service: "auth"`. The server never speaks first on the socket
at all — see the traps below.

Handshake state is held **in memory per connection**, not round-tripped through a
database session row. This is a long-lived process, not a stateless function.

Outcomes:

- **Known Actor** → `auth_complete`, plus delivery of any approved-but-undelivered
  grant.
- **Unknown Actor** → `registration_pending`. The pending record is **reused**
  across reconnects, not duplicated.

## Certificate issuance

`capability_request` carries the requested set. It needs no signature of its own —
the connection already proved identity, and the message only needs to arrive over
that authenticated channel.

After an admin approves, the control plane proactively opens a second
`Challenger` exchange with `service: "certificate"`, mirroring `auth_challenge`'s
mechanics exactly. Completing it produces a natively dual-signed certificate.

```ts
interface CertIssuedPayload {
  certificate: string;
  capabilities: string[];  // plain, unsigned — see below
}
```

:::warning Why `capabilities` rides alongside rather than inside
The certificate for this exchange carries **no signed metadata**.

The Go `Challenger` implementation has a verification bug: its `Step2` and
`Finalize` reconstruct the signed payload with metadata hardcoded to empty rather
than what was actually received, so any non-empty signed metadata fails Go-side
re-verification — even though the TypeScript side signs and verifies it correctly.

Rather than depend on a fix landing in a pinned external dependency, `cert_issued`
carries the granted capabilities as a plain, unsigned field alongside the
certificate bytes. The certificate itself remains the authoritative, verifiable
artefact; this field is a convenience for the client, not a grant.
:::

**A zero-capability approval skips the exchange entirely** and is simply marked
delivered — there is nothing to certify. `auth_complete` is always sent *before*
that decision, so a client whose grant comes back empty is still told it is
connected.

## Status checks

Both messages carry a single signed token — the same signed envelope as a
grant, `base64(len | msgpack(body) | signature)`:

```ts
interface CertStatusRequestPayload  { certToken: string } // signed by the requester
interface CertStatusResponsePayload { certToken: string } // signed by the control plane

// The signed bodies:
interface CertStatusRequestBody {
  type: "cert_status_request";
  certId: string;
  requesterDid: string;
  nonce: string;
  issuedAt: number;          // ms since epoch
}

interface CertStatusResponseBody {
  type: "cert_status_response";
  certId: string;
  agentDid: string;
  status: "active" | "revoked" | "superseded" | "expired";
  capabilities: string[];    // what is still in force — may be narrower than the grant
  resourceLimits: ResourceLimits | null;
  scope: CertScope | null;
  checkedAt: number;         // ms since epoch, the control plane's clock
  expiresAt: number | null;
}
```

The request is verified against the key the connection authenticated with. The
response carries no nonce, so a client with one request in flight matches it to
that request — and should apply an unmatched but verified response anyway: it is
a signed statement about its own certificate, and ignoring it would mean
ignoring a revocation.

**Apply the capability list, not just the status.** Custom capabilities deleted
from the registry, and grants suspended by a [kill switch](/docs/guides/kill-switch)
(signed as `revoked`), reach a holder this way. A client should intersect it with
what its grant listed, so a status check can narrow a grant but never widen it.

Both SDKs speak this exchange: TypeScript (`signCertStatusRequestCert` /
`verifyCertStatusResponseCert`) and Go (`sdk-go/grant`'s `SignStatusRequest` /
`VerifyStatusResponse`), held to each other by conformance
fixtures in both directions.

The requester must be an authenticated Actor — never anonymous. Every request is
recorded as a status-check row and surfaces on the certificate's detail page.

The response is signed by the control plane, so it can be cached, forwarded, or
presented to a third party without that party reaching the control plane.

See [Trust verification](/docs/concepts/trust-verification).

## Configuration push

```ts
interface ActorConfigPayload {
  kindConfig: unknown;    // kind-specific
  grantToken: string | null;    // host grant, for enforcing kinds
  ruleSetToken: string | null;  // signed rule set, for enforcing kinds
  trust: { failClosed: boolean; maxStatusAgeSeconds: number };
}
```

One kind-agnostic message.

`grantToken` tells a host that enforces for itself (`proxy`, `harness`) what it may do now: an access token,
then `~`, then a seal by the control plane's VaultysID. Verify it offline with Go's `wag.VerifyHostGrant` or
TypeScript's `verifyHostGrant`. A grant without any right is a real answer: it is how a revocation arrives.
`null` says nothing, so erase nothing.

The signature that makes a rule set enforceable is
produced **at push time** — the stored copy is left unsigned on purpose, because a
stored signature would need regenerating on every edit and a stale one is
indistinguishable from a tampered one.

The `trust` block is **already resolved** for this Actor: its workspace may
override either trust-policy field, and the control plane settles that before
building the payload. A recipient has no vocabulary for workspaces and never
learns one. Saving a policy re-pushes this message to the affected connected
Actors, rather than waiting for their next reconnect.

`trust.failClosed` is translated from the resolved fail mode. `maxStatusAgeSeconds`
is **not** a copy of the staple TTL: the enforcing kinds (`proxy`, `harness`) carry
their own number, because an offline decider cannot perform the live query that a
staple TTL of `0` describes. Every other kind does inherit the resolved TTL, where
`0` keeps its strict meaning and unbounded must be written as a negative. See
[why](/docs/concepts/trust-verification#trust-policy-fail-mode-and-staple-ttl).

## Kill switch

```ts
interface KillSwitchPayload {
  scope: "global" | "workspace";
  workspaceId?: string;
  reason: string;     // the admin's reason, verbatim — log it
  armedAt: string;
}
```

Advisory, like every other push in this protocol. What actually stops a
cooperating holder is that its certificates now answer `revoked` on any status
check, and that its handshake is refused until the switch is disarmed. Expect the
socket to close right after this message; reconnect with your normal backoff —
recovery is automatic once an admin disarms.

## Sensor telemetry

Classified workload observations from a `sensor` Actor. The device DID is always
**the connection's own authenticated identity**, never a client-claimed field on
the envelope.

Observations upsert by device and workload fingerprint — current state, not an
append-only log. Host metadata from the batch merges into the Actor's
`kindConfig`; kind-specific fields do not get their own columns.

## Hook audit and coverage

Two messages a [vaultysclaw-hooks](/docs/guides/harness-hooks) agent sends. Both
are accepted only from an authenticated Actor of kind `harness`, attributed to
the connection's own DID, and **displayed, never decided on**: they are the
host's account of itself.

```ts
interface HookAuditPayload { events: unknown[] }   // ≤ 500 per message
type HookCoveragePayload = {
  mode: "enforce" | "observe";
  scope: "machine" | "user";
  tamperResistant: boolean;
  vendors: { vendor: string; level: "enforcing" | "partial" | "observe" | "ungoverned";
             found: boolean; reasons?: string[] }[];
};
```

`hook_audit` events are the host's spool lines, each with a client-generated `id`.
Delivery is at least once; the control plane stores `(actorDid, id)` uniquely, so
a re-sent batch is absorbed. Each event is validated on arrival — unknown fields
dropped, strings clipped, future timestamps clamped — and never carries tool
arguments, prompts or file contents.

`hook_coverage` replaces the previous report. An unrecognised level is stored as
`ungoverned`, and tamper resistance is only recorded at machine scope. A report
worse than the previous one raises
[`harness.coverage_degraded`](/docs/reference/webhook-events#proxy--harness);
a newly stored enforce-mode refusal raises `harness.tool_denied`.

## Integration traps

Each of these has caused a real bug in a client. Both SDKs handle them; a
hand-rolled client must too.

| # | Fact | Consequence |
|---|---|---|
| 1 | The server sends **nothing** on socket open | Send `register` unprompted. Waiting for a greeting hangs forever. |
| 2 | `register` carries `{name, version, kind}` | No DID, no public key — identity is derived from the handshake, never self-asserted. |
| 3 | The client is the Challenger **initiator** on both exchanges | `createChallenge("p2p", "auth", 0)`, then a **fresh** challenger with `("p2p", "certificate", 0)`. The server hard-rejects any other service string. |
| 4 | The certificate round is **server-initiated** with `data: ""` | The client builds its challenger in response and replies on the same `sessionId`. |
| 5 | On reconnect, `auth_complete` arrives **before** the final `auth_challenge` | Do not tear down the challenger on `auth_complete`. Once it is complete, **ignore** any trailing round — feeding it to `update()` throws. |
| 6 | `registration_pending` is **not terminal** | `auth_complete` arrives later, out of band, on admin approval. Hold the socket open. |
| 7 | Granted capabilities come from `cert_issued.capabilities` | Never from certificate metadata — see the warning above. |
| 8 | `challenger.update()` **throws** | Checking `hasFailed()` alone does not catch everything. |
| 9 | Two challengers live concurrently | Auth session and certificate session, keyed by distinct `sessionId`s. |
| 10 | `auth_complete` carries `{ did }` only | No agent id, no capabilities. |

## Transport

WebSocket is the default. PeerJS/WebRTC is supported for the human login flow and
shaped for but not yet implemented for Actors.

Transport is not part of an Actor's identity, and must not be part of its
authorisation either. Any transport, once identity is proven, still passes the same
ledger check.
