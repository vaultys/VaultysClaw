# WAG Tokens with a VaultysID Proof — Design

**Status:** the token library (`packages/wag`, `sdk-go/wag`), the control plane (`lib/oauth/`), token
exchange, both SDKs, the demonstrators, the sensor and the hooks all use it. Pinned to
[`draft-carleton-workload-authz-grant-02`](https://www.ietf.org/archive/id/draft-carleton-workload-authz-grant-02.txt)
(2 November 2026), an individual Internet-Draft that may change or be withdrawn.

**Supersedes** [`BISCUIT_CERTIFICATES.md`](BISCUIT_CERTIFICATES.md) and amends
[`ARCHITECTURE_V2.md`](ARCHITECTURE_V2.md) §4. The ledger, status protocol, trust policy and kill
switches of [`CERTIFICATE_WEB_OF_TRUST.md`](CERTIFICATE_WEB_OF_TRUST.md) stand.

## 1. Summary

The **Workload Authorization Grant** (WAG) is a short JWT, signed by an agent platform, that names
one agent. The agent exchanges it at a service's OAuth token endpoint for an access token.

VaultysClaw takes both sides of that exchange and adds the piece the draft leaves open:

- **Issuer** (the draft's Workload Identity Provider): signs WAGs naming our Actors.
- **Authorization server**: accepts WAGs from our issuer and from other platforms, and returns
  access tokens whose rights come from the ledger.
- **VaultysID proof**: the agent proves it holds the key the WAG names. Without this, a WAG is a
  bearer token. The draft lists proof of possession as an open issue (§9).

A WAG says *who*. The ledger says *what is allowed*. The VaultysID proof says *it is really them*.

## 2. Scope

| Changes | Stays |
|---|---|
| Format an Actor presents to a peer, an API or a third party | The `CapabilityCertificate` ledger and its four-value `CertificateStatus` |
| How a peer verifies it offline: a JWT against a pinned key set | `resolvePermission` and `conformance/permission-vectors.json` |
| How external agents enter the system | The Challenger `auth` handshake and the Pending queue for direct connections |
| | Kill switches, trust policy, the custom capability registry |
| | Signed rule sets and `kindConfig` |

**Terminology.** "SRP" here is VaultysID's *Signing Remote Protocol*, the mutual `Challenger`
exchange. It is not the password protocol of RFC 2945.

**Humans never get a WAG.** The draft covers workloads acting on their own behalf. A human (the
bank's treasurer, the drone pilot) receives an access token directly from their authenticated
VaultysID session (§6.3).

## 3. Flow

```
 Actor                    Control plane: issuer              Control plane: AS          Peer / API
   |--- wag_request ------------>|                                  |                       |
   |<-- WAG (cnf.vid) -----------|                                  |                       |
   |--- SRP init ------------------------------------------------->|                       |
   |<-- SRP response (AS proves its own VaultysID) ----------------|                       |
   |--- /token: WAG + SRP completion + signed proof -------------->|  ledger, kill switch   |
   |<-- access token (short, bound to a key) ----------------------|                       |
   |--- request + access token + per-request proof --------------------------------------->|
   |                                                               verified offline         |
```

At a third-party server that knows nothing of VaultysID, the SRP steps are absent and the exchange
is a plain WAG.

## 4. The WAG we issue

```jsonc
// header
{ "typ": "oauth-wag+jwt", "alg": "ES256", "kid": "…" }
// claims
{
  "iss": "https://claw.example.com",     // the deployment's issuer URL
  "sub": "did:vaultys:…",                // opaque, never reassigned
  "aud": "https://auth.service.example", // the target AS's issuer, single value
  "iat": 1798500000, "exp": 1798500045, "jti": "…",
  "scope": "tickets:read",               // optional, a request rather than a right
  "nickname": "Agent Paiements",         // display only
  "cnf": { "vid": "<base64url SHA-256>" }
}
```

- **Lifetime:** at most 45 seconds, like Anthropic's.
- **Issuance rules:** only to an authenticated, non-human Actor with at least one active
  certificate and no kill switch over it, and only for an audience an admin has registered.
- **Algorithm:** ES256, because that is what Anthropic signs with and Go's standard library
  verifies it. The key is a dedicated issuer key, **not** the control plane's VaultysID:
  `signChallenge` signs `sha256("VAULTYS_SIGN" ‖ data)`, which no JOSE library can verify.

### 4.1 The `vid` confirmation method

RFC 7800 lets a specification define new members of `cnf`, and requires a recipient to ignore
members it does not understand. We define one:

> **`vid`**: the base64url encoding, without padding, of the SHA-256 digest of the holder's
> complete public VaultysID in its version 1 serialisation (`vid.toVersion(1).id`).

- It hashes the full public identity because a `did:vaultys:` contains a *truncated* SHA-224.
- The version is fixed because the version byte is part of the bytes: hashing a version 0 id gives
  a different value for the same person.
- `cnf` must represent a single key, so a token carries `vid` **or** `jkt`, never both.

Appendix A holds the text for a companion Internet-Draft.

## 5. Proving the VaultysID

### 5.1 SRP at the token endpoint

1. The agent creates a challenge with `service: "wag"` and posts it to
   `vaultysid_challenge_endpoint`. The AS answers with a session id and its half of the exchange.
   The agent checks the AS's VaultysID against its pinned anchor, so authentication is mutual.
2. The agent posts the token request with three extra parameters:

| Parameter | Content |
|---|---|
| `vaultysid_session` | the session id |
| `vaultysid_challenge` | the completed Challenger certificate |
| `vaultysid_proof` | the signed statement below |

```ts
// signCert(agentVid, body): the existing packcert envelope, readable from Go today
interface VaultysIdProofBody {
  type: "vaultysid_proof";
  v: 1;
  assertionHash: string;     // base64url SHA-256 of the WAG, as sent
  challengeHash: string;     // base64url SHA-256 of the completed challenge
  aud: string;               // the AS's issuer
  jkt?: string;              // the temporary DPoP key to bind the access token to
  iat: number;
}
```

A session is single-use and expires after 30 seconds. The distinct service name stops an `auth` or
`certificate` exchange from being replayed here.

**Why a separate statement.** Challenger metadata would be the natural place for these hashes, but
`lib/protocol.ts` records that the Go implementation rejects a challenge whose signed metadata is
not empty. `signCert` already works in both languages.

### 5.2 On the control-plane WebSocket

The connection is already an SRP session. The Actor sends `access_token_request` with only the
WAG and the signed statement, whose `challengeHash` covers the `auth` exchange of that connection.
`wag_request` obtains the WAG on the same connection.

In both cases `challengeHash` covers the completed challenge exactly as the client last sent it.

### 5.3 Binding the access token

| Use | `cnf` | Proof on each request |
|---|---|---|
| HTTP | `jkt`: a temporary key the VaultysID vouched for in `vaultysid_proof` | standard DPoP (RFC 9449), which any library can check |
| Peer messages (drones, bank) | `vid` | the message itself, signed by the VaultysID |
| Third party without either | none | none; plain bearer |

DPoP needs a key that signs raw JWS. A VaultysID cannot, for the reason given in §4, so it certifies
a temporary one instead.

### 5.4 Assurance

| Level | Meaning |
|---|---|
| `vouched` | A trusted issuer named this agent |
| `verified` | The agent also proved its VaultysID through §5.1 or §5.2 |

A WAG that carries `cnf.vid` but arrives **without** a valid proof is refused by our AS, not
downgraded: otherwise a thief would simply omit the proof. A WAG with no `cnf.vid` can only ever be
`vouched`.

A registry entry can be marked **requires verified**. Such a capability is filtered out for a
`vouched` agent at issuance, whatever its certificate says.

Claude Managed Agents are `vouched`. The platform calls the token endpoint itself, and its grant
has [no field for a customer key](https://platform.claude.com/docs/en/managed-agents/accept-workload-authorization-grants).

## 6. The access token

A JWT access token (RFC 9068), header `typ: "at+jwt"`, ES256.

```jsonc
{
  "iss": "https://claw.example.com",
  "sub": "did:vaultys:…",
  "client_id": "did:vaultys:…",          // RFC 9068 requires it; equal to sub, no other meaning
  "aud": "https://api.example.com/payments",
  "iat": 1798500001, "exp": 1798500301, "jti": "…",
  "scope": "paiement:preparer",
  "authorization_details": [
    { "type": "vaultysclaw_grant", "cert_id": "…",
      "capabilities": ["paiement:preparer"],
      "issued_at_ms": 1798400000000, "expires_at_ms": null }
      // plus, only when set: "scope", "resource_limits", "used_count"
  ],
  "cnf": { "vid": "…" },
  "vaultys": { "assurance": "verified", "workspace": "banque-paiements" }
}
```

### 6.1 From the ledger to the token

For each of the Actor's certificates:

1. `resolveCertStatus` (`lib/kill-switch.ts`) gives the effective status and capabilities. It is
   the same function `cert_status_response` uses, so revocation, suspension and deleted
   capabilities need no second implementation.
2. Capabilities that require `verified` are removed if the assurance is lower.
3. Whatever remains becomes one `vaultysclaw_grant` entry. The adapter turns entries back into
   `CapabilityCertificateLite` for `resolvePermission`.

Certificate times inside an entry are in milliseconds, like the ledger's, and named so; the token's own
`iat` and `exp` are in seconds.

Rules that are easy to get wrong:

- **`scope` lists only capabilities held without a constraint**: no resource, use limit or
  `resourceLimits`. A standard server reads `scope` and nothing else. Listing a capability limited to
  one folder there would widen it to everything.
- **`exp` never exceeds** the earliest `expiresAt` among the certificates used. Token times are whole
  seconds, so a certificate in its last partial second is left out: early by under a second, never late.
- **An unknown field in one of our entries refuses the token.** A constraint a verifier cannot read is
  one it would not apply. So a new kind of constraint must reach verifiers before issuers.
- **`admin_console_access` never appears in a token.** The console reads the ledger.

If nothing remains, the request fails; an empty token is never issued.

### 6.2 Lifetime and revocation

Revocation is bounded by token lifetime: the AS refuses to renew and the last token expires. There
is no refresh token, as the draft requires.

| `stapleTtlSeconds` (existing setting) | Access token lifetime |
|---|---|
| positive | that value, capped at 300 s |
| negative (unbounded) | 300 s |
| `0` (always check live) | 300 s, issued only for audiences registered as using introspection |

**`0` is the default**, so a new installation issues no offline token until an admin raises it.

The demonstrators keep 6 seconds.

### 6.3 Humans

A human's authenticated session requests an access token directly: same format, `assurance:
"verified"`, no WAG (`POST /oauth/session`). Humans remain exempt from kill switches.

### 6.4 Hosts that enforce for themselves

The interception proxy, the harness supervisor and `vaultysclaw-hooks` call no service: they decide on
their own machine, often offline. They receive a **host grant** in `actor_config.grantToken`:

```
<access token>~<seal>
```

The token is the one of §6 with `iss` the control plane's DID, and `sub` and `aud` both the host's DID. The seal is
`signCert(controlPlaneVid, { type: "host_grant", v: 1, sub, tokenHash, keys, issuedAt })`, where `keys` is
the JWK Set the token verifies against and `issuedAt` is in milliseconds.

- **The seal replaces a key set the host has no trusted way to fetch.** Its only anchor is the pinned
  VaultysID. The seal covers the exact token, so a leaked ES256 key gives a host no right.
- **It carries the newest effective certificate only.** Issuing a narrower certificate narrows the host,
  as before. If the newest has nothing left, neither has the host.
- **It may be empty**, unlike an access token. That is how a revocation or a kill switch lands at once.
- **`issuedAt` is the freshness** that `maxStatusAgeSeconds` is measured against, and orders two pushes: an
  older one never replaces a newer one.
- **The host renews it** with `actor_config_request`, every third of `maxStatusAgeSeconds`, between 15 s and
  5 min.
- **It expires after a year.** That is not the revocation bound. With the default `maxStatusAgeSeconds` of
  `-1`, a host cut off from the control plane keeps its last rights for that year, less if its certificate
  expires first. Set a positive value to shorten it.

A proxy with no control-plane connection reads the grant from a file. Copy it from the Actor's page
(*Provision by file*) after every change, a revocation included.

## 7. Accepting other platforms

### 7.1 Trusted issuers

An admin registers an issuer once. Checks on each WAG, in order:

1. `typ` is `oauth-wag+jwt`.
2. `iss` equals a registered issuer exactly, together with its distinguishing claim if it has one.
   At most one registration can match: the database refuses duplicates, the console refuses overlaps, and
   a grant that still matches two is refused.
3. The signature verifies under a key of **that registration**. `alg` must match the key; `none`
   and HMAC are refused. Keys or key URLs inside the token are never used.
4. `aud` is our issuer, as a string or a one-element array. Anthropic sends an array.
5. `exp`, `iat` and, when present, `nbf`, within a few seconds of skew.
6. `(registration, jti)` has not been seen. The draft leaves this optional; we require it, and
   store it in Postgres because Redis is optional here.
7. `resource` is a registered service. `scope`, if present, can only narrow.

Only then is the grant marked as used, so neither a thief nor a mistake can use it up.

Key fetching is HTTPS only, refuses private addresses, follows no redirect, and uses a
metadata document only if its `issuer` is identical to the registered one.

### 7.2 First contact

The draft forbids requiring per-agent registration. So an unknown agent from a trusted issuer is
admitted at once, with that issuer's **default profile**:

- an Actor is created with kind `external` and a synthetic identifier,
  `urn:wag:<base64url SHA-256(JSON [iss, customer claim, sub])>`;
- a normal ledger certificate is issued from the profile, so this agent can be inspected, narrowed
  or revoked like any other;
- each registration has a cap on new agents. Beyond it, the request fails and an event is raised.

A revoked agent stays revoked: its Actor exists, so the profile is not applied again. A deleted one stays
out too, even if its platform is removed and trusted again, until an admin allows it. An empty
profile is valid, and means "admit nobody until an admin grants something".

`nickname` is stored for display, truncated to 64 characters, marked as platform-provided, and never
used in a decision.

### 7.3 Connecting existing token systems

| You have | You use |
|---|---|
| A service whose AS accepts WAG | the SDK's token source: WAG out, access token back, renewed before expiry |
| An API or MCP server to protect | Node or Go middleware, pointed at our issuer URL |
| A gateway that validates JWTs | our JWKS; the tokens are standard RFC 9068 |
| A gateway that calls back | introspection (RFC 7662), which also covers `stapleTtlSeconds: 0` |
| Kubernetes, GitHub Actions or another OIDC issuer | token exchange (RFC 8693): their token in, a WAG out |

How to use each is in `docs-site/docs/guides/service-tokens.md`.

**Token exchange** is off until an admin maps an OIDC issuer and subject to one Actor, exactly: no
wildcards. The incoming token must name us as its only audience and live at most 24 hours. The result is a
WAG of ours without `cnf.vid`, which our token endpoint takes as `vouched`, and only while the mapping
exists. It is the only way such a WAG comes to be.

**The middleware** accepts a DPoP-bound token with its proof, or a plain bearer one. It refuses a token
bound to a VaultysID, which plain HTTP cannot prove. It checks a proof against the resource's registered
origin, never the request's `Host`. It remembers proofs in memory, so behind several instances one proof
could work once on each during its 30 seconds.

**The token source** sends a token only to the resource's own origin and follows no redirect. Over HTTP it
checks the server's VaultysID against a pinned one, else against the server's metadata.

## 8. HTTP surface

| Path | Purpose |
|---|---|
| `/.well-known/oauth-authorization-server` | AS metadata (RFC 8414), including `authorization_grant_profiles_supported` |
| `/.well-known/openid-configuration` | issuer metadata, the form Anthropic reads |
| `/.well-known/jwks.json` | public keys |
| `POST /oauth/token` | JWT bearer grant; token exchange (RFC 8693) |
| `POST /oauth/vaultysid/challenge` | §5.1 step 1 |
| `POST /oauth/introspect` | authenticated services only |
| `POST /oauth/session` | a signed-in human's access token (JSON body) |

Metadata adds `vaultysid_challenge_endpoint` and `vaultysid_did`.

Errors use the standard OAuth codes. `error_description` says who must act, the service's admin or
the platform, without revealing which issuers are trusted.

**HTTPS.** The draft requires an `https` issuer. Local stacks run on `http://localhost`, so the
library accepts that only for a loopback host and only with an explicit option, never by default.

**Keys** are stored encrypted (`lib/vault.ts`). A new key is published ten minutes before it is used, and
the old one for an hour after. After a leak, an admin replaces all keys at once.

**In the console.** *Integrations → Token issuers* holds trusted platforms, with a guided setup for Claude,
workload mappings and our signing keys. *Connected services* holds audiences and the last tokens issued. The
token inspector runs the same checks on a pasted token and shows each result, including what the endpoints
hide from callers, such as a paused platform. An Actor's page starts with who issued it, whether it proved a
key and what it may do; its certificates list the tokens made from them.

## 9. Code layout

| Where | What |
|---|---|
| `packages/wag` (new, pure) | WAG and access-token sign and verify, `cnf.vid`, proof statement, DPoP, ledger adapter. Depends on `jose`, `@vaultys/id`, `policy`, `trust` |
| `sdk-go/wag` (new) | verify access tokens and proofs, sign proofs. ES256 only, standard library crypto. Issuing tokens and verifying WAGs stay in TypeScript |
| `packages/controlplane/lib/oauth/` | issuer, AS, key rotation, key fetching, admission |
| `packages/controlplane/lib/actor-config.ts` | host grants (§6.4); `sdk-go/wag/host.go` reads them |
| `packages/sdk` | `TokenSource`, and `TokenGuard` under `@vaultysclaw/sdk/protect` |
| `sdk-go/tokens` | the same in Go: `Source`, `Workload`, `Guard` |

Everything tied to the draft stays inside `packages/wag`, so a new revision touches one package.

New tables: `TrustedIssuer`, `ExternalIdentity` (unique on issuer, customer claim and subject), `UsedAssertion`
(unique on issuer and `jti`, purged after expiry), `TokenAudience`, `SigningKey`, `IssuedToken`
(metadata only, never the token), `WorkloadIdentity` (unique on issuer and subject).

New events, each following the six steps in the root `CLAUDE.md`: `issuer.trusted`,
`issuer.removed`, `external_agent.admitted`, `external_agent.cap_reached`, `token.refused`.
Successful issuance is recorded in `IssuedToken` only: at a 6-second lifetime, one event per token
would flood the audit log.

## 10. Conformance

`conformance/wag-fixture.json`, generated by TypeScript and verified by Go, with one Go-signed
proof verified by TypeScript. Negative cases:

- wrong `typ`, `aud`, issuer or key; `alg: none`; expired; reused `jti`;
- WAG with `cnf.vid` and no proof, or a proof by another VaultysID;
- proof for another WAG, another challenge or another audience;
- version 0 id hashed instead of version 1;
- a scoped capability appearing in `scope`;
- an Ed25519 and a hybrid post-quantum holder;
- a host grant altered, sealed by another control plane, or carrying the seal of another token.

Both sides must return the same error code, not merely refuse. Checks that only the authorization server
makes (WAGs, proofs) are covered in `packages/wag/__tests__`, since Go does not implement them. Refusing
a reused `jti` needs storage and belongs to the control plane.

**Hybrid post-quantum holders are verified in TypeScript only.** The Go VaultysID package has no
Dilithium: it parses such an id, then panics on its signature. `sdk-go/wag` refuses these identities with
`unsupported_identity`, as it does hardware ones.

An equivalence suite runs `permission-vectors.json` through *ledger → token → adapter →
`resolvePermission`* and expects the same decisions.

## 11. Threats

| Attack | Outcome |
|---|---|
| Stolen WAG with `cnf.vid`, used at our AS | Refused: no VaultysID key |
| Stolen WAG used at a third party unaware of `vid` | **Works** until it expires (45 s) or its `jti` is spent there |
| Stolen access token | Useless without the bound key; usable only if issued as plain bearer |
| Stolen VaultysID key | Works within that Actor's rights until revoked, plus one token lifetime |
| Forged token | Refused: not signed by the pinned key |
| Issuer key leaked | Attacker can mint **access tokens** for anyone, but no host grant (§6.4). Rotate and re-pin |
| Old host grant replayed | Refused by a host holding a newer one |
| Compromised external platform | Can name any agent it likes, within its default profile and cap |
| Stolen or misused workload token | Works as that Actor until it expires, `vouched` only. Removing the mapping stops it |
| Workload name taken over (a GitHub repository renamed, then recreated by someone else) | **Works** if the mapped subject has only names. Include `repository_id` |
| Flood of new agents | Stopped by the cap |

## 12. Migration

1. Tokens are added next to today's formats. Nothing is removed.
2. Demonstrators switch (done): `ecw/mesh.ts` replaced the staple with an access token. The checks map
   as follows.

| With a staple | With tokens |
|---|---|
| `proof-signature` | token signature |
| `proof-subject` | `cnf.vid` matches the message's signer |
| `proof-age` | `exp` |
| `status` | gone: a revoked Actor gets no new token |
| `capability` | `resolvePermission` over the token's grants |

3. `actor_config.grantToken` carries a host grant (done). The sensor and `vaultysclaw-hooks` no longer read
   the signed certificate it used to be, nor `status.token`.
4. Rule sets, `kindConfig` and certificate statuses keep their signed envelope. So does the ledger:
   `certFormat` still says how a certificate was signed, but no host reads one.

**Upgrade the control plane first, then the hosts.**

- An old host refuses every push and keeps its last policy until it is upgraded. Old hooks still learn of a
  revocation, through their status check; an old supervisor does not, as before.
- An upgraded host cannot use the file it finds. The supervisor starts without rights and the hooks refuse in
  enforce mode, until the first connection replaces it, normally within seconds.
- An offline proxy needs its new grant file before it is upgraded, or it does not start.
- An upgraded host facing an old control plane gets no usable grant, and its log says so.

Two behaviours change. Approving a registration is now enough, without issuing a second certificate. And
since certificates born of an approval now count, revoking the newest one leaves the approval's in force:
revoke both to cut a host off.

## 13. Decisions

| Decision | Why |
|---|---|
| New external agents are admitted automatically | The draft requires it; profile, cap and ledger row bound it |
| `cnf.vid` without a proof is refused, never downgraded | Otherwise the proof is optional for an attacker |
| No holder-side delegation | Accepted in `ARCHITECTURE_V2.md` §4.4; Biscuit is dropped with it |
| One string, `token~seal`, for hosts | It fits the existing field and file, and needs no key set to distribute |
| An agent keeps the same `sub` (its DID) at every service | Every service can verify the VaultysID. Accepted cost: services that compare notes can link one agent's activity |
| Signed with ES256 | Interoperability. The token is not post-quantum; a hybrid VaultysID protects the proof only |

## 14. Open questions

- **Hybrid holders in Go.** A Go service cannot recognise them until the Go VaultysID package supports
  Dilithium.
- **Draft changes.** If the working group adopts another proof of possession, `vid` should become a
  second option next to it.

## Appendix A. Text for a companion draft

> **JWT Confirmation Method registration**
>
> - Confirmation Method Value: `vid`
> - Confirmation Method Description: VaultysID SHA-256 Thumbprint
> - Change Controller: Vaultys
> - Specification Document: Section 4.1 of this document
>
> **OAuth Parameters registration** (token request): `vaultysid_session`, `vaultysid_challenge`,
> `vaultysid_proof`.
>
> **OAuth Authorization Server Metadata registration**: `vaultysid_challenge_endpoint`,
> `vaultysid_did`.

Nothing has been submitted to the IETF or IANA. Until it is, these names are private ones.
