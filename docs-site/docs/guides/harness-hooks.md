---
sidebar_position: 12
title: Governing coding harnesses
description: Install vaultysclaw-hooks into Claude Code, Codex, Cursor, Gemini CLI, Copilot CLI and Cline, and refuse their tool calls from your certificates — on any OS.
---

# Governing coding harnesses

A coding harness — Claude Code, Codex, Cursor and the like — runs an agent that
reads files, writes them, runs commands and calls MCP servers on a developer's
machine. **vaultysclaw-hooks** decides every one of those tool calls from the
certificates you issued, and refuses the ones they do not cover.

It works by installing itself into each harness's **own hook system**, the
mechanism every major harness now ships for exactly this. There is no sandbox, no
long-running process on the decision path, and nothing OS-specific: one Go binary
on macOS, Linux and Windows.

:::info How it relates to the sensor's supervisor
The [sensor's `supervise` role](/docs/guides/sensors#upgrading-a-sensor-to-a-harness-supervisor)
wraps a harness in an OS sandbox — stronger, but macOS-only and one harness at a
time. vaultysclaw-hooks trades that kernel boundary for portability and breadth.
Both register as the [`harness` kind](/docs/architecture/agent-kinds#harness--supervised-coding-harness)
and share the same decision engine, so a grant or rule set written for one works
for the other.
:::

## What a hook can and cannot do

A pre-tool hook runs **before** the tool, receives its name and arguments, and
can refuse it. The refusal is real: the harness does not run the tool, and the
reason reaches the model, so the agent routes around it instead of retrying.

What a hook cannot do is stop an agent that sets out to escape it. It governs the
tools the harness offers — not a subprocess the agent starts by other means, and
not a harness configuration the agent itself is allowed to edit. Two things
narrow that gap:

- **Install at machine scope.** The hooks then live in each harness's
  administrator-managed location, which the governed user cannot edit.
- **The safety floor protects the gate itself.** Credentials directories and
  vaultysclaw-hooks' own policy files are refused to every tool, whatever the
  certificates say.

Where that is not enough, use the sensor's supervisor and its OS confinement.

## Install

```bash
vaultysclaw-hooks install --scope=machine   # needs administrator rights
vaultysclaw-hooks doctor --scope=machine
```

`install` registers a hook in every supported harness it knows, at the
administrator-managed location of each. `--vendor=cursor,codex` limits it to
some. `uninstall` removes exactly what `install` added and nothing an operator
wrote by hand.

`--scope=user` installs into the current user's own settings instead. It is for
trying the tool: **anything running as that user — including the agent — can
remove a user-scope hook.** The console labels a user-scope host accordingly.

A fresh install is in **observe** mode: every call is decided and recorded,
nothing is refused. That is deliberate. Watch what your agents actually do
before you start refusing it.

## Connect it to the control plane

```bash
vaultysclaw-hooks enroll --scope=machine \
  --url=wss://<control-plane-host>:8081 \
  --control-plane-id=<public key, base64>
vaultysclaw-hooks agent --scope=machine   # run as a service
```

The port is the control plane's WebSocket port (`CONTROLPLANE_WS_PORT`, 8081 by
default). The public key is under **Settings → Server identity → Public key
(base64)** in the console.

`enroll` pins the control plane's identity: everything the host later receives
is verified against it, offline. Re-enrolling against a different control plane
fails rather than silently re-pointing the host.

`agent` connects as a `harness` Actor. Approve its registration, then
**issue it a capability certificate** — approval alone grants nothing. From then
on the agent:

- **applies configuration pushes**, verifying every signed artefact before
  writing any of it — one bad token and nothing is applied;
- **refreshes its certificate's status**, with a signed request answered by a
  signed response, so a revocation or a [kill switch](/docs/guides/kill-switch)
  reaches the host within minutes rather than at the certificate's expiry;
- **ships the decision trail** and the host's coverage report to the console.

The agent is never on the decision path. If it stops, hooks keep deciding from
the last verified policy until the status bound you set runs out.

## Observe, then enforce

| Mode | What happens |
|---|---|
| `observe` | Every tool call is decided and recorded. **Nothing is refused.** The console shows what enforce mode *would* have refused. |
| `enforce` | A call no certificate covers is refused. A call that cannot be evaluated — an unreadable policy, a payload the hook cannot parse — is refused too. |

Switch modes from the Actor's page in the console; the change is pushed signed,
so it can move a host in either direction. An unsigned push can only make a host
stricter.

## Supported harnesses

Every harness exposes a different hook protocol with different blind spots.
vaultysclaw-hooks handles each one's protocol and **declares** what it cannot see,
so the console never calls a harness governed when it is not.

| Harness | Machine-scope location | What its hooks do not see |
|---|---|---|
| **Claude Code** | managed settings drop-in | — |
| **Codex** | `/etc/codex/hooks.json` | Input typed into an already-running interactive shell. At user scope, hooks run only after the user approves them in Codex. |
| **Cursor** | enterprise `hooks.json` | Web search, web fetch and codebase search. MCP calls on `cursor-agent` releases that do not fire `beforeMCPExecution`. |
| **Gemini CLI** | system `settings.json` | Anything in a folder Gemini does not trust — no hook runs there. A user can disable a hook by name. |
| **Copilot CLI** | `policy.d/` | MCP tools (their hook names are undocumented). At user scope, a repository can switch user hooks off. |
| **Cline** | *none exists* | Any failure lets the call through, any user can switch hooks off, and the CLI's `--yolo` mode runs no hooks. Install at user scope only. |

No adapter ever answers "allow". In several harnesses an explicit allow skips the
user's own approval prompt, so a call vaultysclaw-hooks does not object to goes
through the harness's normal approval flow, unchanged.

:::caution A hook that crashes or times out
Most harnesses let a call through when its hook process dies or exceeds its
timeout. vaultysclaw-hooks refuses on its own errors in enforce mode, but it
cannot answer once it is gone. Cursor is configured to refuse instead
(`failClosed`); Copilot refuses on a crash but not on a timeout.
:::

## Coverage

Every host reports, per harness, one of four levels. `doctor` prints the same
report the console shows.

| Level | Meaning |
|---|---|
| **Enforcing** | Every sensitive action reaches a decision hook, and refusals apply. |
| **Partial** | Refusals apply, but the harness's hooks do not see everything — the reasons say what. |
| **Observe only** | Hooked, but in observe mode. |
| **Ungoverned** | The harness is on the host and no working decision hook is. |

The Actor page shows each harness with its level and reasons, whether the host is
installed at machine scope, and the report's age — one older than 30 minutes is
marked **stale**, because a silent host is not the same as a governed one.

## Alerts

Two [webhook events](/docs/reference/webhook-events#proxy--harness) cover this
role, and reach [notification channels](/docs/guides/notification-channels) too:

- `harness.tool_denied` — a call was refused in enforce mode. At most 20 per
  report; the rest are counted, so an agent retrying in a loop cannot flood you.
- `harness.coverage_degraded` — a host became less governed: a harness dropped a
  level, enforce mode was switched off, or the hooks left machine scope.

## What the console records

Each decision: the harness, the tool, the capability and resource it mapped to,
the outcome and its reason. **Never** the tool's arguments, prompts or file
contents — the hook does not write them to its local trail, and the console
would not accept them.

It is the host's own account of itself, reported by software running on the
governed machine: useful for "what is my policy doing", not proof of it.
