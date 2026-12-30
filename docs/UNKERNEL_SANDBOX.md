# Sandbox Runtime on unkernel — Design Brief

**Status:** proposal, nothing built. Assessed 2026-12-01 against unkernel as published on npm at
that date (project created 2026-11-12, so every upstream claim below is to be re-checked at spike
time).

**Goal:** run an LLM harness (Claude Code, Codex, a custom agent loop…) *inside* a VaultysClaw-owned
Linux machine, so that every effect the process has on the outside world crosses a boundary the
VaultysClaw runtime implements and decides from the distributed certificates. The agent keeps a
normal Linux environment (shell, package manager, Node, Python); the host keeps the keys.

Working name: **`packages/sandbox`** (TypeScript, built on `@vaultysclaw/sdk`), with a CLI entry
`vaultysclaw run -- <harness>`.

## 1. Why this, and why now

The tiers as defined in `docs/HARNESS_SUPERVISOR.md`:

| Tier | Today | Gap |
|---|---|---|
| A — tool-call hooks | `vaultysclaw-hooks/`, six harnesses | Semantics without integrity: a `bash -c` child is invisible to it, and the harness can be told to uninstall it. |
| B — kernel sandbox | macOS seatbelt only (`sandbox-exec`, deprecated) | No Linux backend built, no Windows backend possible. |
| C — egress proxy | the sensor's tier-1 CONNECT proxy | Host:port only; the agent can ignore `HTTPS_PROXY`; and `HARNESS_HOOKS.md` §8 plans to drop it. |

[unkernel](https://github.com/pithings/unkernel) is the real Linux kernel compiled to WebAssembly,
running unmodified arm64 user programs, inside Node (or a browser), with no root, no VM software and
no kernel extension. What makes it fit is not that it is a sandbox — any VM is — but that **every
device the guest has is a JavaScript object the host supplies**:

- networking is off unless a backend is passed, and a backend is *any object with `connect` and
  `lookup`*;
- host files exist in the guest only as mounts of an `Fs` object the host implements;
- host programs exist in the guest only as `commands` the host registers;
- the machine can be snapshotted, stopped and resumed.

So one Node process gives tiers B and C on macOS, Linux and Windows alike, with the decision code
being `resolvePermission` from `@vaultysclaw/trust` — the same function, the same conformance
vectors. There is no syscall filter to get right per OS, because the guest has no syscalls that
reach the host.

Performance (CPU-bound guest code is several times slower than native; arm64 user space is
emulated, with a JIT) is accepted as a non-goal for now: a coding harness spends its time waiting
on the LLM, and upstream is improving quickly.

## 2. The decisive property: the guest never holds the provider key

A harness talks to its provider over HTTPS. Intercepting that at tier C means either seeing only
`api.anthropic.com:443`, or installing a CA and terminating TLS. unkernel offers a third way:
`fetchRoutes(inner, routes)` answers the guest's **plain-HTTP** requests to named hosts with a
host-side handler.

```
guest:  ANTHROPIC_BASE_URL=http://llm.vaultysclaw.internal   ANTHROPIC_API_KEY=sandbox-placeholder
          │  plain HTTP, never leaves the process
          ▼
host:   fetchRoutes handler  ── decide (model allow-list, budget, kill switch)
                             ── strip the placeholder, inject the real key
                             ── fetch("https://api.anthropic.com/…")  (or the Model Registry / LiteLLM)
                             ── audit request + response bodies
```

Consequences:

- **The key cannot be exfiltrated**, because it is never in the guest. Prompt injection that
  convinces the agent to `cat ~/.config/…` or `env | curl` finds a placeholder.
- **Full LLM visibility with no CA**: prompts, tool definitions, tool results and completions are
  seen in clear, which is what `PROXY_ARCHITECTURE.md` calls tier 2, without touching any trust
  store.
- **The real provider hosts are denied** by the network backend (§3.1), so the agent cannot bypass
  the route by changing the base URL.
- The handler is the natural place to reuse the control plane's Model Registry
  (`LITELLM_BASE_URL`): the sandbox may never hold a provider key either, only its certificate.

Harnesses that cannot be pointed at a custom base URL over plain HTTP need a fallback (a guest-side
CA, or a vsock-forwarded port). The spike must list which of the six supported harnesses accept it.

## 3. Interception points

### 3.1 Network — `internet_access`

A custom backend wraps `directBackend()`:

- **`lookup(name)`** returns a synthetic address from a private pool (the way `wispBackend` uses
  198.18.0.0/15) and records `address → name`. The host resolves nothing at this point.
- **`connect(address, port)`** recovers the name, then decides `internet_access` against the
  certificate's `ResourceLimits.allowedDomains` — exactly the tier-1 primitive
  (`vaultysclaw-sensor/internal/intercept/decide.go`), but on a socket the guest has no way around.
  Allowed: the host resolves and connects. Denied: the connection is refused (`ECONNREFUSED`), with
  an audit record carrying `GrantingCertID` / `RuleID` / `Reason`, as `Outcome` does.
- A literal IP connect with no recorded name is decided as such and denied unless explicitly
  allowed. UDP is off unless a later need appears.

Only host and port are visible for TLS traffic here, as at tier 1. The LLM route (§2) and package
mirrors (via `fetchRoutes`, which also lets an admin pin `deb.debian.org` / `dl-cdn.alpinelinux.org`
to an approved mirror) are where bodies are seen.

**Open check:** the exact `connect`/`lookup` signatures are not in the upstream docs; read them from
the package's `.d.mts` in the spike.

### 3.2 Files — `file_read` / `file_write`

The guest's root file system is the distro image under an overlay, kept in memory or on a sandbox
data disk; none of it is the host's. Host files appear only through mounts, and each mount is an
`Fs` wrapper that:

- maps the guest path to the host path and renders `file:///abs/host/path` with the same encoding as
  `sdk-go/toolgate`'s `FileURI` (to be ported, and pinned by a conformance case);
- decides `file_read` on `open` for read and `file_write` on any write or change method;
- forwards `onChange` events to the audit trail.

The workspace (`--mount .:/work`) is the common case; the safety floor of `sdk-go/toolgate` applies
to what may be mounted at all.

### 3.3 Brokered tools — `exec://` and custom capabilities

`commands` turns a host function into a guest executable. This is how the sandbox exposes anything
that must run on the host (a signer, a deploy CLI, an MCP server) without exposing the host: each
command is gated by its own capability (`system_command` on `exec://<name>`, or a custom
`vendor:action`), receives argv/env/stdio, and is audited. Nothing else on the host is executable.

### 3.4 Inside the guest — semantics, not integrity

Process execution inside the guest never crosses the boundary, and that is fine: it cannot affect
anything outside except through §3.1–3.3. For *visibility*:

- install `vaultysclaw-hooks` in the guest (it is a Go binary; cross-compile for `linux/arm64`) so
  the tool-call audit and the coverage indicator work unchanged. Guest root can disable it, so it is
  tier A — semantics and audit — while the boundary is the integrity layer. This is the
  `HARNESS_SUPERVISOR.md` split ("tier A is the only layer with semantics, tiers B and C the only
  ones with integrity") realised on every OS.
- optionally a small guest telemetry daemon (the kernel has `fanotify` and the proc connector)
  reporting over vsock. Telemetry only, for the same reason.

### 3.5 Kill switch and revocation

`lib/kill-switch.ts` suspends grants reversibly; unkernel can park a machine and resume it. So:

- a `cert_status_response` signed `revoked` because of a **kill switch** → `vm.snapshot()` and
  stop; resume from the snapshot when a later refresh is `active` again. The agent's work survives
  the emergency stop.
- a **real revocation** → snapshot kept as evidence, then stop, no resume.
- in both cases the network backend and LLM route start refusing *before* the snapshot completes,
  since they decide from the latest status anyway.

Snapshots contain the workspace and conversation, so they are stored encrypted (`lib/vault.ts`
pattern) and their retention is an admin setting.

### 3.6 Resource limits

`ResourceLimits` maps onto `createKernel({ mem })`, the CPU count, data-disk size, and an LLM token
budget enforced in the §2 handler.

## 4. Identity

The VaultysId belongs to the **sandbox runtime on the host**, never to the guest: the guest cannot
sign anything, so a compromised agent cannot impersonate its Actor or request its own status. The
runtime is an `ActorRuntime` from `@vaultysclaw/sdk`.

Open question: a new Actor kind (`sandbox`) or the existing `harness` kind with a field saying which
boundary enforced the decision. Leaning to `harness` plus a `boundary` field on `hook_audit`
records, because the admin's question ("what did this agent do") is the same either way, and the
console's per-harness coverage indicator can then show "hooks only" vs "hooks + sandbox".

## 5. Risks

- **Maturity.** Weeks old, no security review, no CVE history. The escape surface is the host-side
  JavaScript (9p server, network backends, block devices), the JIT that emits wasm, and the
  JavaScript engine. Mitigations: run the sandbox host as an unprivileged OS user; keep the
  seatbelt/`srt` paths as the hardened option; pin the unkernel version and review each upgrade's
  host-side diff.
- **License.** GPL-2.0-or-later unless a file states otherwise (there is a `LICENSE-MIT`; its scope
  is unconfirmed). Consumed unmodified as an npm dependency it is likely aggregation; shipping a
  modified kernel obliges source. Needs a decision before distribution.
- **Runtime requirements.** JSPI (`WebAssembly.Suspending`) in the Node version; one kernel per
  thread (one worker per sandbox); `stop()` is not a clean shutdown.
- **arm64 user space.** Native npm modules and binaries must exist for arm64 musl (Alpine) or arm64
  glibc (Debian). Most do.
- **Harness compatibility** with a plain-HTTP base URL (§2) — unverified per harness.

## 6. Phases

| Phase | Scope | Done when |
|---|---|---|
| 0 — spike | Boot Alpine from Node, `npm i -g @anthropic-ai/claude-code` in the guest, run it with the §2 route injecting a key. | A session completes a real task; the guest's environment and disk hold no key; timings recorded. Matrix of the six harnesses vs plain-HTTP base URL. |
| 1 — boundary | `packages/sandbox`: `ActorRuntime`, the §3.1 backend and §2 route deciding with `resolvePermission`, audit to the control plane. Observe and enforce modes, like `vaultysclaw-hooks`. | Allowed/denied destinations each produce a distinct, explained audit record; a curl to an unlisted host is refused. |
| 2 — files and tools | §3.2 mounts with `file_read`/`file_write`, §3.3 brokered commands. `FileURI` ported with a conformance case. | A write outside a granted path fails in the guest with `EACCES` and is audited. |
| 3 — lifecycle | §3.5 kill switch / revocation with encrypted snapshots; §3.6 limits. | Arming a workspace kill switch parks a running agent; disarming resumes it mid-task. |
| 4 — visibility | `vaultysclaw-hooks` inside the guest; coverage indicator shows the boundary; optional vsock telemetry. | The console shows tool calls and boundary decisions for one session on one timeline. |

## 7. Not in scope

- The browser build of unkernel. Interesting later (an agent sandbox in the admin console), not
  needed for enforcement.
- Learned / anomaly-based blocking. Decisions stay certificate-derived; see the eBPF-LSM note in the
  assessment that led to this brief (taint-then-allow-list is the useful idea, the classifier is
  not).
