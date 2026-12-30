# packages/simulator

A fleet simulator: thousands of **real** Actors driven against a live control plane. Every member
is a `packages/sdk` `ActorRuntime` with its own VaultysId, so every connection is a genuine
Challenger handshake, every certificate is really issued and really verified, and every status
check is a signed round trip. A simulator that faked the protocol would only prove the simulator
works.

## The demo environment

The simulator runs against its **own** stack — a separate Postgres and control plane on separate
ports — never your dev database. A 7,000-Actor run must not be able to touch the database holding
your real Actors, and a demo reset should be as blunt as deleting a volume.

```bash
pnpm simulator:up        # database + migrations + build + control plane (3003 / ws 8083)
pnpm simulator:demo      # 2,000 estate + 5,000 agent Actors against it
pnpm simulator:down      # stop, keep the data
pnpm simulator:nuke      # stop and delete the volume
```

`docker/simulator.env` is the single source of truth for that environment's coordinates — the
compose file reads it and every `pnpm simulator:*` script sources it, so the ports cannot drift
apart. Committed on purpose: nothing in it is secret.

Three things about that environment are deliberate:

- **Production mode, not dev.** Next 16 refuses to start a second *dev* server for the same project
  directory (a lockfile, not a port clash), so a demo control plane could never run beside your
  `pnpm controlplane:dev`. Production mode takes no such lock, and its Next compilation doesn't
  compete for CPU with the thing being measured. Hence the build step in `simulator:up`.
- **No Redis, no Apprise.** With `REDIS_URL` unset the webhook producers are no-ops. A 7,000-Actor
  ramp would otherwise enqueue tens of thousands of jobs nothing consumes. The audit log still
  records everything — that write is inline, not queue-backed.
- **Postgres runs with `fsync=off`.** Correct *here* precisely because losing the whole volume
  costs nothing. Never do this to a database you care about.

## Getting into the console: `pnpm simulator admin`

The demo stack starts with an empty database, so there is nobody who can open the console to look
at the fleet the simulator just built. `simulator admin` mints one:

```bash
pnpm simulator admin --passphrase "at least eight chars" --name "Demo Admin"
```

It generates a VaultysID server-side, writes the human Actor and a standing
`admin_console_access` + `portal_access` grant into the ledger, and exports the key two ways:

- **a one-line browser-console snippet** (printed, and saved beside the backup) that loads the key
  straight into `localStorage`, and
- **the passphrase-encrypted backup file** `lib/identity-backup.ts` restores — the same format the
  console's own "Back up identities" writes.

For a fresh browser, the login page now offers **Use a saved or backed-up VaultysID**, which
reveals the identity picker and backup restore panel. Prefer restoring the encrypted backup
there; the console snippet remains an optional development shortcut. Alternatively, on a fresh
demo database, create the first admin directly through the login page's browser-identity option.

Nothing about the resulting Actor is special: it is an ordinary human holding an ordinary
certificate, and the browser signs in with the same Challenger exchange as always. What *is*
special is that this bypasses admin approval entirely — **only ever point it at a disposable
database.**

Two things it deliberately refuses to paper over: a `--email` already held by another human (every
run mints a *new* identity, so re-running with the same address collides on `User.email`, and a raw
P2002 from a nested create says nothing useful), and a control plane that has never started (no
`serverSecret` yet, so there is no key to sign a grant with).

`simulator reset` does not touch it — reset is scoped to the simulator's own name prefixes, so the
admin survives resetting the fleet, which is the whole point of having one.

## Commands

```bash
pnpm simulator run [options]     # bring a fleet up and keep it active
pnpm simulator approve           # approve every pending registration (bulk, via the database)
pnpm simulator people            # mint the human population and (re)assign ownership
pnpm simulator stats             # what the control plane currently holds
pnpm simulator reset             # delete simulated Actors, their people, and their identities
pnpm simulator admin             # mint an admin human + export its VaultysID (see above)
pnpm simulator --help
```

Useful flags: `--actors` / `--agents` (fleet size), `--humans` (the population that owns it),
`--rate` (ramp), `--reconnect-rate`, `--duration`, `--auto-approve`, `--status-refresh <ms>`,
`--url`, `--data-dir`.

## The fleet belongs to somebody

A fleet of 7,000 Actors owned by nobody is accurate about the database and useless as a picture of
an estate, because the question an admin actually arrives with is *whose agent is this*. It also
left `/admin/graph` drawing a field of unconnected dots and the actor detail page's "owner" row
permanently empty. So `run` (and `approve`, and `people`) now mints a population as well as a
fleet, and points every Actor at the person it belongs to via `Actor.ownerDid`.

```
pnpm simulator people                  # idempotent: safe to re-run, cheap when nothing changed
pnpm simulator run --humans 0          # opt out — a pure load test wants no population
pnpm simulator run --humans 300        # or size it yourself
```

**They are real identities, and they do not connect.** Each person is a VaultysId generated by the
same `loadOrCreateIdentity` the fleet uses, persisted at `<data-dir>/human-NNNNN/identity` in the
same format, holding a real control-plane-signed `portal_access` certificate. But `human` is the one
kind onboarded through *login* rather than the WS registration handshake
(`controlplane/lib/actor-kinds.ts`), so driving one over `ActorRuntime` would be simulating a path
that does not exist. They are written straight into the ledger — the same deliberate back door
`simulator admin` uses, and `grants.ts` is now the one place that does it for both.

Five things are load-bearing:

- **The count scales with the fleet** (`--humans`, default a fifth of `--actors` + `--agents`).
  Neither extreme shows anything: one person per Actor is a list, not an org, and ten people owning
  seven thousand things is not an org either. Around five owned Actors per person — a laptop, the
  machine a sensor runs on, a coding agent, an MCP server or two — is the shape of a real estate and
  the density at which the graph is still readable.
- **Assignment is by hash of the DID**, like `locations.ts`, so a given agent has the same owner on
  every run. Approval order is *not* stable — it is whatever order the pending queue came back in —
  so anything keyed on position would redraw the graph between runs.
- **Ownership is skewed, not uniform.** `hash % humanCount` gives everybody very nearly the same
  number of Actors, which no real estate looks like. `ownership.ts` raises the hash to a power so
  most people hold three to five things and the busiest holds about twenty. The exponent is tuned by
  what it produces: much higher and one person owns a hundred Actors, which reads as a bug in the
  generator rather than as a power user.
- **A `proxy` has no owner**, and that is a deliberate `Persona.ownedByHuman` decision rather than
  an oversight — the same judgement `locations.ts` makes about the map. A laptop, a sensor's machine
  and a coding agent all have somebody whose they are. An interception point sitting in front of
  many people's traffic does not, and naming one of them its owner would be a claim the real
  deployment never makes.
- **Assignment is a separate pass, not a field set during approval.** Approval only walks the
  *pending* queue, so a fleet approved by an earlier run — the normal case from the second run on —
  would never get an owner. A pass over everything also covers a fleet approved before this existed,
  which is the same problem `locations.ts` solved less completely by re-applying on update.

### Relationships inside each estate

Ownership alone draws one star per person. `links.ts` plans the `ActorLink` edges that give each
star structure, and `assignLinks` (in `db.ts`) writes them right after ownership, wherever
ownership runs:

- every `openclaw`/`mcp` agent **runs on** one host (`sensor` or `device`), preferring its owner's;
- every `openclaw` agent **uses tool** one `mcp` server, preferring its owner's;
- every host has **egress via** one `proxy`, when the fleet has any.

Link ids are deterministic (`sim-link-<hash>`), so a rerun creates nothing, and a simulator link the
plan no longer contains (because an owner changed) is removed. Links an operator adds in the console
have UUID ids and are never touched. They cascade away with their Actors on `reset`.

### Why the people have names and the fleet has prefixes

Every other database operation here is scoped by name prefix (`openclaw-`, `sensor-`, …) so a
developer's real agent in the same queue is never touched by a load test. That cannot work for
people: an ownership demo whose every owner is called "human-00042" answers "whose agent is this?"
with another question. So the population is scoped by a reserved email domain instead —
`@sim.invalid`, which RFC 2606 guarantees can never resolve — which leaves the *display* name free
to be an actual name, and is a stricter filter than a prefix besides. `reset` deletes on that
domain; the `simulator admin` human, which has no such address, survives it. The agents survive it
too: `ownerDid` is `onDelete: SetNull`, so removing the population unlinks the fleet rather than
deleting it.

The names come from disjoint French first/last pools (matching `locations.ts`'s regional network —
a map of Bpifrance offices whose owners are all called Smith reads as two demos stapled together).
Two details that are less arbitrary than they look, both found by looking at the output:

- **The surname strides by `FIRST_NAMES.length + 1`**, not once per pass through the first names.
  Ownership skews toward low indices, so the natural enumeration made every heavy owner on the graph
  a Martin. The stride visits every (first, last) pair exactly once before repeating only because it
  is coprime with the surname count — which is what the test pins.
- **The pools share no name.** Thomas, Vincent and Nicolas are common in both, and leaving them in
  both produced "Thomas Thomas". Substituting a surname fixes it; patching the output afterwards
  does not, because the pair it would move to is one another index legitimately owns.

## How it works

**Identities persist** (`--data-dir`, default `.simdata`, one directory per member). This is what
makes a rerun mean something: fresh keypairs every run would flood the control plane with new
registrations and make the second run indistinguishable from the first, so approvals could never be
demonstrated. With stable DIDs, run → approve → run again shows the same fleet coming back
certified.

**Personas, not uniform load** (`personas.ts`). A sensor is chatty and stateless; a device is
mostly idle on a flaky link; a proxy re-checks aggressively and never churns because it is
infrastructure. A control plane whose load is 90% sensor telemetry behaves very differently from
one whose load is agent capability checks, so modelling the mix is the difference between
load-testing the WebSocket accept path and exercising the system. Churn is modelled deliberately:
a fleet where nothing ever disconnects never exercises the reconnect path, which is where grant
re-delivery and status re-verification live.

**`db.ts` is the only file that touches the database**, and it is not reachable from `fleet.ts`.
Approval is an admin act that exists precisely so an Actor cannot grant itself anything — the
simulator stands in for the admin, not for a client. A simulator that could approve itself over the
wire would be evidence of a hole, not a convenience. Approvals are also **name-scoped**, so a
developer's real agent sitting in the same queue is never granted capabilities because a load test
ran.

Bulk approval must **create the `Actor` row**, not just flip the registration status — that is what
`approvePendingRegistration` does, and missing it produced a fleet that reconnected forever with a
growing pending queue and zero errors.

## A run checks the control plane is there first

`run` probes the WebSocket target before spawning anything. The control plane lives in its own
terminal (`simulator:up` stays in the foreground), so the ordinary mistake is starting a fleet
without it — and every Actor then fails independently, turning one missing process into thousands
of identical `ECONNREFUSED` lines that read like the simulator is broken. One probe up front turns
that into one sentence naming the command to run.

## Sensors get a place on the map

`locations.ts` gives every simulated **sensor** a location, so `/admin/map` has something to draw.
Only sensors: a sensor is a machine sitting somewhere physical, whereas an `openclaw` agent is a
process, and pinning one to a city would be inventing a fact.

The cities model Bpifrance's regional network — the Maisons-Alfort head office, the regional
offices across metropolitan France, and the overseas ones. **City-centre coordinates, not office
addresses**, and not maintained against anyone's actual site directory; the shape is what matters.
A fleet dense around Paris, spread thinly across the regions, with a handful of points 7,000 km
away in the Antilles, Guyane, La Réunion and Mayotte is what makes the map exercise clustering and
extent-fitting properly. A ring of pins around one city would not.

Two details that are load-bearing:

- **Assignment is by hash of the DID**, not round-robin, so a given sensor lands in the same city
  on every run even when the fleet size or approval order changes. A demo map that rearranges
  itself between runs is much harder to talk over.
- **Each point is jittered a few kilometres** around its city centre. Identical coordinates stack
  into a single pin that no amount of zooming separates — the map would show "12" forever.

Locations are applied on **update** as well as create, so re-running fills in a fleet that was
approved before this existed, rather than needing a reset.

## Ramp and reconnect rates are separate, and both matter

`--rate` bounds what the simulator *starts*; `--reconnect-rate` (default: half of `--rate`) bounds
what the control plane can *finish*, because a reconnect wave lands on a server still working
through the tail of the original ramp. Cycling the whole fleet after a bulk approval produced 11,846
`ETIMEDOUT`s; cycling only the members that actually need a grant, at half the rate, cut that to
2,413. `reconnectPending` does the latter.

The ramp itself exists because a stampede measures the wrong thing: thousands of simultaneous
WebSocket upgrades exhaust the accept backlog long before the control plane's real handshake
capacity is reached, and the resulting failures look like server bugs.

## Reading the report

Lifecycle counts (connecting / pending / connected / certified) are **derived** by counting
members, never incremented. They used to be counters, and every transition had to increment one
field and decrement another; miss one edge and the totals drift silently. Cumulative counters
(spawned, reconnects, status checks, telemetry, errors) stay counters.

Errors are **grouped** with the variable parts collapsed — 7,000 copies of one error is one bug,
and a per-actor log at fleet scale is both unreadable and its own bottleneck.

A member that **restored** a certificate from disk counts as certified even though no
`certificate` event fires (nothing was issued — the grant was collected on an earlier run). Missing
that undercounted every rerun by thousands.

## What it has found

Real bugs, in the control plane and in this package:

- **Phantom registrations**: `handleCapabilityRequest` only looked for a *pending* registration, so
  an Actor reconnecting to collect a grant an admin had just approved filed a redundant one — every
  simulated Actor ended a run with both an approved and a pending registration, doubling the
  approval queue.
- **The whole Scale section** of `packages/controlplane/CLAUDE.md`: the server identity being
  re-derived per handshake, the default 10-connection pool, and write amplification on the heartbeat
  and status-check paths. Handshake p50 went 3047 ms → 840 ms at 700 concurrent Actors.
- Its own bugs: handshake latency reported as 0 ms (only recorded on `connected`, but a first run is
  all `pending_approval`), and `\r` progress output turning a piped log into one unreadable line.

## Tests

`__tests__/` covers the pure logic — the fleet-composition mix, the report rendering, and the
ownership distribution. The last one is worth the space: `db.ts` writes whatever
`ownerIndexForDid` returns, so a bug there is not an exception but a graph that looks subtly wrong,
or an out-of-range index that becomes an owner DID pointing at nothing. Both are far cheaper to
catch here than in a 7,000-Actor run. Run: `pnpm --filter @vaultysclaw/simulator test`.

## Guided presenter

`pnpm demo` runs `src/guided/main.ts` at localhost:3011 against the isolated simulator.
See [GUIDED_DEMO.md](GUIDED_DEMO.md) for the six-step live walkthrough. Its only database writes
provision new demo workspaces and placement/ownership metadata. Approval and emergency controls
remain authenticated console operations. File effects are gated by the actual SDK decision.
Restart creates fresh identities and retains historical ledger data; never use the fleet reset
helper as an implicit shortcut here. Test the operation boundaries in `guided-checks.test.ts`.

## ECW demonstrator

`pnpm demo:ecw` runs `src/ecw/main.ts` at localhost:3012 against the isolated simulator — a fleet
view (`/`) and a drone console (`/drone`). See [ECW_DEMO.md](ECW_DEMO.md) for the talk track and the
security model it states. Unlike the guided presenter it approves its own `ecw-` registrations on
arrival — except a console drone's **renewed** identity (generation > 1, after "Réinitialiser"),
which stays pending for an administrator to approve in the console (`awaitsConsole`; the only
write is its `targetWorkspaceId`, which grants nothing). `/approve` is the stand shortcut for when no
admin is signed in, and the film's setup uses it. It also offers a stand shortcut for revocation (a
ledger write + audit entry); console revocation is observed the same way.

- **Peers decide, the presenter never does.** `mesh.ts` is the whole fleet protocol: a message is
  signed with the sender's own key and carries its access token, bound to that key (`cnf.vid`). The
  recipient checks both offline, with the token keys `TokenKeys` (`src/tokens.ts`) read ahead of time —
  used only if the control plane publishing them is the one from the recipient's *own* handshake.
  `ecw-mesh.test.ts` pins every refusal. Verification is async: keep the replay check and the `seen.add`
  with nothing awaited between them.
- **The compromised drone attaches its last token and keeps asking for another**, which is refused. So
  isolation lands at most one token life (6 s, the workspace's `certStapleTtlSeconds`) after revocation
  and not instantly. Shortening it shortens that window; showing it is the point of the countdown.
- **"Voler le WAG" (`/steal`) uses the real token endpoint** (`presentGrant`): the drone's genuine grant,
  presented bare and then with the thief's own VaultysID, is refused; the drone then spends the same one.
- **The fleet view is three.js (`fleet3d.js`), served from `node_modules` by the presenter**
  (`/vendor/three/…`, limited to `build/` and `examples/jsm/`): the page's CSP allows no CDN, and a
  stand cannot count on the venue's network. It only listens to the `fleet-state` event the page
  already polls for; it never decides anything. The first state only primes the seen-link set, so
  opening the page does not replay a volley of messages that happened before it loaded.
- **Motion is replayed ~0.9 s in the past** (`INTERP_DELAY`): each engine keeps its last server
  positions and is drawn on a Catmull-Rom curve through them, with a speed limit so a jump
  (take-off, return to base) becomes a flight. Chasing each poll as it arrived made every drone
  jerk at the poll rate. The page polls every 400 ms so the buffer always brackets the drawn time.
- **`/?debug` exposes the scene** (`window.__ecw`: `THREE`, `camera`, `controls`, `entities`) so a
  model can be framed by hand from the console — the only way to look closely at one engine, since
  the camera controls only orbit the whole theatre or follow RAPACE-07.
- **The terrain is a pure function** (`terrainHeight`, seeded value noise): ground engines, markers,
  the geofence curtain and the attacker's mast all sample it, so nothing floats or sinks.
- **An order passes two decisions.** The sender must hold the right to *give* it
  (`orderRequirements`: `fleet:command` for anything, `fleet:command.flight` for take-off, patrol
  and landing only), then the drone must hold the right to *do* it. The required right is read from
  the order's own payload, which is safe because the signature over it is checked first.
- **`/enrolement` is the CIM onboarding page** (`enrolment.html`, `/cim/*` routes). The card is a
  real VaultysID (`.simdata/ecw/cim-g<gen>/`, a new generation per start and per "Nouvelle carte");
  the validator (the `officier` human, Cne Bernard) must hold `VALIDATE_RIGHT`
  (`mission:enrol.validate`, granted as a standing grant), signs a validation statement checked
  with `openCert`, then an Invitation `createdBy` the validator is redeemed by the card over
  `@vaultys/channel-browser` — the same path as the pilot's tablet. Only the card, the reader and
  the PIN are simulated; nothing writes a certificate by hand.
- **The field pilot is a human Actor who does not connect.** Humans onboard through login, never the
  WS handshake, so the person is written into the ledger like the simulator's population
  (`upsertPeople`, `@sim.invalid`), and the radio is spoken by the `pilote` terminal — a `device`
  whose `ownerDid` is that human. Driving a `kind: "human"` over `ActorRuntime` would be simulating a
  path the control plane refuses.
- **Two console drones, one state each** (`DroneConsole` in `main.ts`): RAPACE-07 (air) and UGV-01
  (ground) each have their own mode, last decision, captured order, revocation and isolation, and
  their own renewable identity generation (`generations.json`). Requests act on the drone they name
  (`key`) or on the selected one (`/select`); the fleet view highlights the selected one. Buttons
  come from `actionsFor(type)`, so a ground drone never offers "Décoller".
- **Mission prep enrols for real.** The newcomer (`ENROLL_KEY`, RAPACE-09) registers like any member
  but `approvePending` skips it until the officer clicks; the certificate then arrives over the
  normal `cert_challenge` exchange. The person is enrolled through a genuine `Invitation` row
  (random token, only its sha256 stored) redeemed by the control plane's own `/invite/<token>` page —
  the demonstrator only watches the row for `redeemedAt`. Both are signed off by a fictional officer
  human (`OFFICER`), so the ledger names who approved, even with no console admin.
- **Two kinds of compromise are modelled, deliberately different.** The radio attacker cannot sign
  as the C2, so orders die at the first check. The compromised drone holds its own key, so the fleet
  believes it within its rights until revocation — the demo shows that instead of hiding it.

## Bank demonstrator

`pnpm demo:bank` runs `src/bank/main.ts` at localhost:3014 against the isolated simulator — a flow
view (`/`) and a seven-scene presenter console (`/console`). See [BANK_DEMO.md](BANK_DEMO.md) for the
French talk track (innovation/IT audience; the e-mail prompt injection is the climax). It follows
the ECW demonstrator's model — `bank-` registrations approved on arrival via `approvePending`, a
stand-shortcut revocation, the same `mesh.ts` signing/verification — with these differences:

- **The scenario is data** (`scenario.ts`): the custom-capability registry, the members, the
  e-mails, the injection plan, the shadow-AI discovery. Amount and beneficiary rules are expressed
  as *separate capabilities* (`paiement:preparer.gros`, `paiement:beneficiaire.nouveau`) chosen by
  `submissionRequirements`, so the gateway's decision is still a plain capability check on a
  verified token.
- **The LLM obeys on purpose.** The injection scene replays `INJECTION_PLAN` as the hijacked agent's
  intent; every step is then a real signed message or a real local certificate check. A demo where
  the model resisted would be demonstrating the model.
- **The kill switch is armed in the console only.** The presenter just polls `KillSwitch` rows
  (`/ks/test` runs one Paiements and one Risques exchange). Writing the row from here would skip the
  console's push (`notifyKillSwitchArmed`), so suspension would land on the next status refresh
  instead — a different demo.
- **Claude Code is a `harness` member started on demand** (`onDemand`), not approved until
  "Mettre sous contrôle". Its decisions are capability checks plus the `sdk-go/toolgate` floor
  mirrored in `FLOOR`/`onFloor`, because an approval cannot set a per-path scope today; the console
  says so. Its `hook_audit` / `hook_coverage` and the sensor's `sensor_telemetry` go over the real
  WS protocol (the SDK's message-type union does not list the hook types yet, hence the `as never`).
- **Every runtime has an `error` listener** that logs and `dropConnection()`s. Without it, a
  `cert_challenge` racing an approval's reconnect (seen on the harness after a restart) emitted an
  unhandled `error` and killed the whole stand.
- **The shadow-AI counters stay honest**: governing Claude Code is "1/3 sous contrôle", not "0
  secrets" — the discovered secrets live outside the toolgate floor, and Codex and the MCP server
  remain ungoverned.
- **Scene 7's agent is the one client that is not an `ActorRuntime`.** It belongs to a simulated platform
  (a `TrustedIssuer` with static keys, renewed by `startAuditor`), signs WAGs without a VaultysID, and
  calls `/api/*` on the presenter, which `TokenGuard` protects like any real service. Every `paiement:*`
  entry is `requiresVerified`, so the control plane leaves it out of this agent's token even when a
  certificate grants it — that refusal is the scene. `/api/*` is routed before the demo-token check.
