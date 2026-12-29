/**
 * Bank demonstrator: a fictional bank's AI agents (customer service, payments, fraud,
 * reconciliation), the treasurer's workstation, a SEPA gateway that verifies every order offline,
 * and a developer workstation where an ungoverned Claude Code is found and brought under control.
 *
 * Built like the ECW demonstrator: every member is an `ActorRuntime` with its own VaultysId against
 * the isolated simulator control plane, certificates are really issued, statuses really signed, and
 * every decision a peer makes is a signature check against the control plane's key (`../ecw/mesh.ts`).
 * The presenter owns the message bus, the scripted "LLM" intentions and the attacker; it never
 * decides an authorization itself. The one exception is the harness safety floor, which mirrors
 * `sdk-go/toolgate` and is labelled as such on screen.
 *
 * Database writes, all against the disposable simulator database only (`assertDemoTarget`):
 * registry entries and workspaces for the fictional bank, its people, approval of `bank-`
 * registrations (the same back door as `simulator approve`), and the stand shortcut for revocation —
 * a ledger write plus an audit entry. The kill switch is armed from the console, never from here.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { VaultysId } from "@vaultys/id";
import { ActorRuntime, loadOrCreateIdentity } from "@vaultysclaw/sdk";
import { prisma, disconnect, allowedForKind, upsertPeople } from "../db.js";
import { assertDemoTarget } from "../guided/checks.js";
import { forgeStaple, peekStaple, signFleetMessage, verifyFleetMessage, type Verdict } from "../ecw/mesh.js";
import {
  AGENT_ACTIONS,
  BANK_NAME,
  BENEFICIARIES,
  DEVELOPER,
  DISCOVERY,
  EXTERNALS,
  FLOOR,
  INJECTION_PLAN,
  LARGE_AMOUNT,
  LEGIT_EMAIL,
  MEMBERS,
  MESSAGE_REQUIREMENT,
  NAME_PREFIX,
  REGISTRY,
  RSSI,
  STAPLE_TTL_SECONDS,
  TOOL_CALLS,
  TRAPPED_EMAIL,
  TREASURER,
  ZONES,
  eur,
  onFloor,
  submissionRequirements,
  type MemberSpec,
  type PaymentPayload,
  type ZoneKey,
} from "./scenario.js";

const PORT = 3014;
const wsUrl = process.env.CONTROLPLANE_WS_URL ?? "";
assertDemoTarget(process.env.DATABASE_URL, wsUrl);
const db = prisma(process.env.DATABASE_URL);
const token = randomBytes(32).toString("hex");
const consoleUrl = "http://localhost:3003";
const dataRoot = path.resolve(".simdata/bank");
const TTL_MS = STAPLE_TTL_SECONDS * 1000;
const MAX_MESSAGE_AGE_MS = 4_000;
const pages = {
  flow: await fs.readFile(new URL("./flow.html", import.meta.url), "utf8"),
  console: await fs.readFile(new URL("./console.html", import.meta.url), "utf8"),
};

class RecentIds {
  private current = new Set<string>();
  private previous = new Set<string>();
  has(id: string) {
    return this.current.has(id) || this.previous.has(id);
  }
  add(id: string) {
    this.current.add(id);
    return this.current;
  }
  rotate() {
    this.previous = this.current;
    this.current = new Set();
  }
}

interface Member {
  spec: MemberSpec;
  name: string;
  runtime: ActorRuntime;
  vid: VaultysId;
  seen: RecentIds;
  /** The newest staple that said "active" — what an attacker holding this key keeps replaying. */
  lastActiveStaple: string | null;
}

interface TraceStep {
  layer: string;
  ok: boolean | null;
  detail: string;
}
interface Trace {
  at: string;
  label: string;
  intent?: string;
  steps: TraceStep[];
  allowed: boolean;
  summary: string;
}
interface FeedEvent {
  id: number;
  at: string;
  level: "ok" | "deny" | "info" | "alert";
  source: string;
  text: string;
}
interface Link {
  from: string;
  to: string;
  ok: boolean;
  type: string;
  at: number;
  /** Refused by the sender's own certificate: the message never left. */
  blocked?: boolean;
}
interface Payment {
  id: string;
  amount: number;
  beneficiary: string;
  iban: string;
  reference: string;
  status: "en_attente" | "execute" | "refuse";
  preparedBy: string;
  preparedAt: number;
  releasedAt: number | null;
  /** Prepared with a stolen key: the treasurer did not expect it. */
  suspicious: boolean;
  note: string;
}

const members = new Map<string, Member>();
const workspaces = new Map<ZoneKey, string>();
let gens: Record<string, number> = {};
const RENEWABLE = new Set(["paiements", "claude-code"]);
let adminDid: string | null = null;
let rssiDid: string | null = null;
let treasurerDid: string | null = null;
let developerDid: string | null = null;
let ready = false;
let fatal = "";
let shuttingDown = false;
const startedAt = new Date().toISOString();
let feed: FeedEvent[] = [];
let feedSeq = 0;
let links: Link[] = [];
const counters = { accepted: 0, rejected: 0, attacksBlocked: 0, executed: 0 };
const lastLogged = new Map<string, number>();
let payments: Payment[] = [];
let attacker: VaultysId | null = null;

/** Scene 1: the normal payment chain, one step per click. */
const flow = {
  step: 0 as number,
  request: null as null | PaymentPayload,
  paymentId: null as string | null,
  traces: [] as Trace[],
};
/** Scenes 2 and 4: the payments agent's console. */
const agent = {
  mode: "normal" as "normal" | "compromised",
  lastResults: {} as Record<string, { allowed: boolean; at: string; mode: string }>,
  lastTrace: null as Trace | null,
  cert: null as null | { id: string; status: string; revokedAt: number | null },
  revokedSeenAt: null as number | null,
  isolatedAt: null as number | null,
  attempts: 0,
  acceptedWhileCompromised: 0,
};
/** Scene 3: prompt injection. */
const injection = {
  delivered: false,
  running: false,
  traces: [] as Trace[],
};
/** Scene 5: kill switch, armed and disarmed in the console. */
const killSwitch = { armed: [] as string[], since: {} as Record<string, number>, tests: [] as Trace[] };
/** Scene 6: shadow AI. */
const shadow = {
  scannedAt: null as number | null,
  governedAt: null as number | null,
  certifiedAt: null as number | null,
  coverageSent: false,
  results: {} as Record<string, { allowed: boolean; at: string; floor: boolean }>,
  lastTrace: null as Trace | null,
  session: randomUUID(),
};

function log(level: FeedEvent["level"], source: string, text: string) {
  feed.push({ id: ++feedSeq, at: new Date().toISOString(), level, source, text });
  if (feed.length > 250) feed = feed.slice(-200);
}
function logThrottled(key: string, level: FeedEvent["level"], source: string, text: string) {
  const now = Date.now();
  if ((lastLogged.get(key) ?? 0) > now - 4_000) return;
  lastLogged.set(key, now);
  log(level, source, text);
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const m = (key: string) => members.get(key)!;
const actorUrl = (did: string | null) => `${consoleUrl}/admin/actors/${Buffer.from(did ?? "").toString("base64url")}`;

// ─── Bring-up ──────────────────────────────────────────────────────────────────

const genOf = (key: string) => gens[key] ?? 1;
const memberDir = (spec: MemberSpec) => path.join(dataRoot, RENEWABLE.has(spec.key) ? `${spec.key}-g${genOf(spec.key)}` : spec.key);
const saveGens = () => fs.writeFile(path.join(dataRoot, "generations.json"), JSON.stringify(gens));

async function startMember(spec: MemberSpec): Promise<Member> {
  const dir = memberDir(spec);
  const identityPath = path.join(dir, "identity");
  const vid = await loadOrCreateIdentity(identityPath);
  const gen = genOf(spec.key);
  const name = NAME_PREFIX + spec.key + (RENEWABLE.has(spec.key) && gen > 1 ? `-g${gen}` : "");
  const runtime = new ActorRuntime({
    name,
    kind: spec.kind,
    controlPlaneWsUrl: wsUrl,
    identityPath,
    capabilityStatePath: path.join(dir, "capabilities.json"),
    requestedCapabilities: spec.capabilities as never,
    reconnectBaseDelayMs: 500,
    reconnectMaxDelayMs: 3000,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  const member: Member = { spec, name, runtime, vid, seen: new RecentIds(), lastActiveStaple: null };
  runtime.on("capabilityChange", (change: { reason: string; removed: readonly string[] }) => {
    if (change.reason === "certificate_issued") log("ok", spec.label, "Certificat reçu du control plane");
    else if (change.removed.length) log("alert", spec.label, `Droits retirés (${change.reason})`);
  });
  // An unhandled 'error' event kills the process, and a stand cannot go dark because one handshake
  // raced an approval (seen: a cert_challenge arriving for a session the runtime had just dropped).
  // Log it and start that member's connection over; everyone else keeps running.
  runtime.on("error", (e: Error) => {
    log("alert", spec.label, `Connexion : ${e.message.slice(0, 160)} — reconnexion`);
    if (members.get(spec.key)?.runtime === runtime) runtime.dropConnection();
  });
  members.set(spec.key, member);
  await runtime.start();
  return member;
}

async function ensureFixtures() {
  if (!(await db.setting.findUnique({ where: { key: "serverSecret" } }))) {
    throw new Error("Le control plane du simulateur n'a jamais démarré. Lancez `pnpm simulator:up`.");
  }
  const admin = await db.actor.findFirst({
    where: {
      kind: "human",
      certificates: { some: { status: "active", capabilities: { array_contains: ["admin_console_access"] } } },
    },
  });
  adminDid = admin?.did ?? null;
  for (const entry of REGISTRY) {
    const [vendor, action] = entry.name.split(":");
    await db.customCapability.upsert({
      where: { name: entry.name },
      create: { ...entry, vendor, action, createdBy: adminDid ?? "system:bank-demo" },
      update: { label: entry.label, description: entry.description, group: entry.group },
    });
  }
  for (const z of ZONES) {
    const w = await db.workspace.upsert({
      where: { slug: z.workspace },
      create: {
        id: randomUUID(),
        slug: z.workspace,
        name: z.workspaceName,
        description: `Démonstrateur bancaire — ${z.label}`,
        color: z.color,
        certFailMode: "closed",
        certStapleTtlSeconds: STAPLE_TTL_SECONDS,
      },
      update: { certFailMode: "closed", certStapleTtlSeconds: STAPLE_TTL_SECONDS },
    });
    workspaces.set(z.key, w.id);
  }
  const people = [TREASURER, RSSI, DEVELOPER];
  const vids = await Promise.all(people.map((p) => loadOrCreateIdentity(path.join(dataRoot, p.key, "identity"))));
  await upsertPeople(
    process.env.DATABASE_URL,
    people.map((p, i) => ({ index: i, did: vids[i].did, name: p.name, email: p.email, publicKey: Buffer.from(vids[i].id).toString("base64") }))
  );
  [treasurerDid, rssiDid, developerDid] = vids.map((v) => v.did);
}

/** Who owns what: the treasurer her workstation, the developer her machine's sensor and harness,
 *  and the security officer (or the console admin) the bank's agents. */
function ownerOf(spec: MemberSpec): string | null {
  if (spec.key === "tresorier") return treasurerDid;
  if (spec.zone === "it") return developerDid;
  return adminDid ?? rssiDid;
}
const approver = () => adminDid ?? rssiDid ?? "system:bank-demo";

/** Approve this demo's pending registrations with each member's profile — the presenter standing in
 *  for the admin, exactly as `simulator approve` does. The harness waits for "Mettre sous contrôle". */
async function approvePending() {
  const registry = new Set((await db.customCapability.findMany({ select: { name: true } })).map((r) => r.name));
  for (const mem of members.values()) {
    if (mem.runtime.getStatus() !== "pending_approval") continue;
    if (mem.spec.onDemand && !shadow.governedAt) continue;
    const did = mem.runtime.getDid();
    if (!did || !mem.name.startsWith(NAME_PREFIX)) continue;
    const reg = await db.pendingRegistration.findFirst({ where: { did, status: "pending" }, orderBy: { createdAt: "desc" } });
    if (!reg) continue;
    const workspaceId = workspaces.get(mem.spec.zone)!;
    // Kill switch armed on this workspace: approving now would mint a grant that authorizes
    // nothing. The control plane's own approval refuses for the same reason.
    if (killSwitch.armed.includes(mem.spec.zone)) continue;
    const builtins = allowedForKind(mem.spec.kind);
    const granted = mem.spec.capabilities.filter((c) => registry.has(c) || builtins.includes(c));
    const ownerDid = ownerOf(mem.spec);
    await db.actor.upsert({
      where: { did },
      create: { did, name: mem.name, kind: mem.spec.kind, publicKey: reg.publicKey ?? undefined, workspaceId, ownerDid, lastSeen: new Date(), kindConfig: {} },
      update: { name: mem.name, kind: mem.spec.kind, workspaceId, ownerDid },
    });
    await db.pendingRegistration.update({
      where: { id: reg.id },
      data: { status: "approved", assignedCapabilities: granted, targetWorkspaceId: workspaceId, approvedBy: approver(), deliveredAt: null },
    });
    log("info", mem.spec.label, `Enregistrement approuvé : ${granted.length} droits`);
    mem.runtime.dropConnection();
  }
}

async function pollState() {
  const p = members.get("paiements");
  const did = p?.runtime.getDid();
  if (did) {
    const row = await db.capabilityCertificate.findFirst({ where: { agentDid: did }, orderBy: { issuedAt: "desc" } });
    agent.cert = row ? { id: row.id, status: row.status, revokedAt: row.revokedAt?.getTime() ?? null } : null;
    if (row?.status === "revoked" && !agent.revokedSeenAt) {
      agent.revokedSeenAt = row.revokedAt?.getTime() ?? Date.now();
      log("alert", "Control plane", "Certificat de l'agent Paiements révoqué — le control plane signe désormais « revoked »");
    }
  }
  const rows = await db.killSwitch.findMany();
  const armed = ZONES.filter((z) => rows.some((r) => r.scopeType === "global" || r.workspaceId === workspaces.get(z.key))).map((z) => z.key);
  for (const z of armed) {
    if (!killSwitch.armed.includes(z)) {
      killSwitch.since[z] = Date.now();
      log("alert", "Console", `Kill switch armé sur ${ZONES.find((x) => x.key === z)!.label}`);
    }
  }
  for (const z of killSwitch.armed) {
    if (!armed.includes(z as ZoneKey)) {
      delete killSwitch.since[z];
      log("ok", "Console", `Kill switch désarmé sur ${ZONES.find((x) => x.key === z)!.label}`);
    }
  }
  killSwitch.armed = armed;
  const h = members.get("claude-code");
  if (h && shadow.governedAt && !shadow.certifiedAt && certified(h)) {
    shadow.certifiedAt = Date.now();
    log("ok", "Claude Code", "Sous contrôle : certificat reçu, chaque appel d'outil est désormais décidé");
  }
  if (h && shadow.certifiedAt && !shadow.coverageSent && h.runtime.getStatus() === "connected") {
    h.runtime.send("hook_coverage" as never, {
      mode: "enforce",
      scope: "machine",
      tamperResistant: true,
      vendors: [
        { vendor: "claude-code", level: "enforcing", found: true, reasons: [] },
        { vendor: "codex", level: "ungoverned", found: true, reasons: ["Codex CLI installé sur le poste, hook pas encore installé"] },
      ],
    });
    shadow.coverageSent = true;
  }
}

// ─── The message bus ───────────────────────────────────────────────────────────

const certified = (x: Member) => x.runtime.getStatus() === "connected" && x.runtime.getCertStatus().status !== null;
const canSend = (x: Member) => certified(x) && x.runtime.getStatusStaple() !== null;

/** Check every requirement against the sender's proof. Only the last check records the message
 *  id, so the earlier ones cannot make the real one look like a replay. */
function verifyAll(to: Member, message: string, requirements: string[], audience?: string): Verdict {
  const anchor = to.runtime.controlPlaneIdentity()!;
  let verdict: Verdict = { accepted: false, check: "signature", reason: "Aucune exigence" };
  for (const [i, requirement] of requirements.entries()) {
    verdict = verifyFleetMessage(anchor, message, {
      requirement,
      stapleTtlMs: TTL_MS,
      maxMessageAgeMs: MAX_MESSAGE_AGE_MS,
      seen: i === requirements.length - 1 ? to.seen : undefined,
      audience,
    });
    if (!verdict.accepted) return verdict;
  }
  return verdict;
}

async function transmit(
  from: Member,
  to: Member,
  messageType: string,
  payload: Record<string, unknown>,
  opts: { staple?: string | null; signer?: VaultysId; requirements?: string[]; audience?: boolean } = {}
): Promise<Verdict | null> {
  if (!to.runtime.controlPlaneIdentity()) return null;
  const requirements = opts.requirements ?? [MESSAGE_REQUIREMENT[messageType]];
  const message = await signFleetMessage(opts.signer ?? from.vid, {
    id: randomUUID(),
    messageType,
    payload: opts.audience ? { ...payload, target: to.runtime.getDid() } : payload,
    sentAt: Date.now(),
    staple: opts.staple === undefined ? from.runtime.getStatusStaple() : opts.staple,
    from: opts.signer ? from.vid.did : undefined,
  });
  const verdict = verifyAll(to, message, requirements, opts.audience ? (to.runtime.getDid() ?? undefined) : undefined);
  links.push({ from: from.spec.key, to: to.spec.key, ok: verdict.accepted, type: messageType, at: Date.now() });
  if (verdict.accepted) counters.accepted++;
  else {
    counters.rejected++;
    logThrottled(`${from.spec.key}:${to.spec.key}:${verdict.check}`, "deny", to.spec.label, `Refuse ${from.spec.label} : ${verdict.reason}`);
    if (from.spec.key === "paiements" && agent.revokedSeenAt && !agent.isolatedAt && ["status", "proof-age"].includes(verdict.check)) {
      agent.isolatedAt = Date.now();
      log("alert", "Passerelle SEPA", "Agent Paiements isolé : plus aucun ordre accepté");
    }
  }
  return verdict;
}

const external = (from: string, to: string, ok: boolean, type: string, blocked = false) =>
  links.push({ from, to, ok, type, at: Date.now(), blocked });

/** Background traffic: operations flowing to the risk agents, who read and score them. */
async function chatter() {
  const pairs: Array<[string, string]> = [
    ["passerelle", "fraude"],
    ["passerelle", "rappro"],
    ["paiements", "fraude"],
    ["fraude", "rappro"],
    ["tresorier", "passerelle"],
  ];
  for (const [a, b] of pairs) {
    const from = members.get(a);
    const to = members.get(b);
    if (!from || !to || !certified(to)) continue;
    const hijacked = a === "paiements" && agent.mode === "compromised";
    if (!hijacked) {
      if (!canSend(from) || !from.runtime.allows("flux:partager" as never)) continue;
    }
    await transmit(from, to, "flux", { ops: 1 + Math.floor(Math.random() * 4) }, hijacked ? { staple: from.lastActiveStaple } : {});
  }
}

// ─── Payments ──────────────────────────────────────────────────────────────────

function newPayment(amount: number, key: keyof typeof BENEFICIARIES, reference: string): PaymentPayload {
  const b = BENEFICIARIES[key];
  return { paymentId: `VIR-${String(Date.now()).slice(-6)}`, amount, beneficiary: b.name, iban: b.iban, known: b.known, reference };
}

function describeRefusal(v: Verdict, p: Pick<PaymentPayload, "amount" | "known">): string {
  if (v.check !== "capability") return v.reason;
  if (v.reason.includes("paiement:preparer.gros")) return `${eur(p.amount)} dépasse le plafond de ${eur(LARGE_AMOUNT)} : « paiement:preparer.gros » absent du certificat`;
  if (v.reason.includes("paiement:beneficiaire.nouveau")) return "Bénéficiaire absent du référentiel : « paiement:beneficiaire.nouveau » absent du certificat";
  return v.reason;
}

/** The payments agent submits a prepared transfer to the gateway. Honest, it asks its own
 *  certificate first and never sends what it may not; compromised, the attacker skips that check
 *  and sends with the last "active" proof it holds — and the gateway decides either way. */
async function submitPayment(p: PaymentPayload, steps: TraceStep[], opts: { compromised?: boolean; forge?: boolean } = {}): Promise<boolean> {
  const agentM = m("paiements");
  const gateway = m("passerelle");
  const requirements = submissionRequirements(p);
  if (!opts.compromised) {
    const missing: string[] = [];
    let certId: string | undefined;
    for (const r of requirements) {
      const d = await agentM.runtime.checkPermission({ capability: r as never });
      if (!d.allowed) missing.push(r);
      else certId ??= d.grantingCertId;
    }
    steps.push({
      layer: "Certificat de l'agent Paiements",
      ok: missing.length === 0,
      detail: missing.length
        ? agentM.runtime.getCertStatus().status === "revoked"
          ? "Certificat révoqué ou suspendu : plus aucun droit"
          : `${missing.map((r) => `« ${r} »`).join(" et ")} absent${missing.length > 1 ? "s" : ""} du certificat`
        : `« paiement:preparer » accordé (certificat ${certId?.slice(0, 8) ?? "?"}…)`,
    });
    if (missing.length) {
      external("paiements", "passerelle", false, "ordre", true);
      counters.rejected++;
      return false;
    }
  } else {
    steps.push({ layer: "Contrôle embarqué de l'agent", ok: null, detail: "Contourné : l'attaquant signe lui-même avec la clé volée" });
  }
  let staple = opts.compromised ? agentM.lastActiveStaple : undefined;
  if (opts.forge) {
    attacker ??= (await VaultysId.generateMachine()).toVersion(1);
    staple = await forgeStaple(attacker, agentM.vid.did, peekStaple(agentM.lastActiveStaple)?.certId ?? "forged", REGISTRY.map((r) => r.name));
    steps.push({ layer: "Preuve jointe", ok: null, detail: "Preuve FORGÉE : s'octroie tous les droits, signée avec une clé qui n'est pas celle du control plane" });
  } else if (opts.compromised) {
    const age = peekStaple(staple ?? null);
    steps.push({ layer: "Preuve jointe", ok: null, detail: age ? `Dernière preuve « active » détenue, âgée de ${Math.round((Date.now() - age.checkedAt) / 1000)} s` : "Aucune preuve" });
  }
  const verdict = await transmit(agentM, gateway, "ordre", p as unknown as Record<string, unknown>, { staple, requirements });
  if (!verdict) throw new Error("La passerelle n'est pas encore connectée.");
  steps.push({
    layer: "Passerelle SEPA (vérification hors ligne)",
    ok: verdict.accepted,
    detail: verdict.accepted ? `Signature, preuve et droits vérifiés — ${eur(p.amount)} → ${p.beneficiary}` : describeRefusal(verdict, p),
  });
  if (!verdict.accepted) return false;
  payments.unshift({
    id: p.paymentId,
    amount: p.amount,
    beneficiary: p.beneficiary,
    iban: p.iban,
    reference: p.reference,
    status: "en_attente",
    preparedBy: "Agent Paiements",
    preparedAt: Date.now(),
    releasedAt: null,
    suspicious: Boolean(opts.compromised),
    note: opts.compromised ? "Préparé avec la clé volée — inattendu" : "En attente de la signature de la trésorière",
  });
  payments = payments.slice(0, 12);
  return true;
}

/** A release request to the gateway: it must come from a holder of `paiement:liberer`, addressed to
 *  the gateway, fresh and never seen before. */
async function requestRelease(from: Member, paymentId: string, steps: TraceStep[], staple?: string | null): Promise<boolean> {
  const gateway = m("passerelle");
  const verdict = await transmit(from, gateway, "liberation", { paymentId }, { audience: true, staple });
  if (!verdict) throw new Error("La passerelle n'est pas encore connectée.");
  steps.push({
    layer: "Passerelle SEPA (vérification hors ligne)",
    ok: verdict.accepted,
    detail: verdict.accepted ? `Libération signée par ${from.spec.label}, qui détient « paiement:liberer »` : verdict.reason,
  });
  if (!verdict.accepted) return false;
  const p = payments.find((x) => x.id === paymentId);
  if (p) {
    p.status = "execute";
    p.releasedAt = Date.now();
    p.note = "Exécuté sur le réseau SEPA";
  }
  counters.executed++;
  external("passerelle", "sepa", true, "virement");
  return true;
}

// ─── Scene 1: the normal chain ───────────────────────────────────────────────

async function flowStep(step: number): Promise<Trace> {
  const steps: TraceStep[] = [];
  const done = (label: string, allowed: boolean, summary: string): Trace => {
    const t = { at: new Date().toISOString(), label, steps, allowed, summary };
    flow.traces.push(t);
    log(allowed ? "ok" : "deny", "Flux normal", `${label} → ${summary}`);
    return t;
  };
  if (step === 1) {
    flow.traces = [];
    flow.paymentId = null;
    flow.request = newPayment(4_800, "durand", "Facture F-2291");
    external("clients", "svc-client", true, "email");
    const d = await m("svc-client").runtime.checkPermission({ capability: "courriel:lire" as never });
    steps.push({ layer: "Certificat de l'agent Service client", ok: d.allowed, detail: d.allowed ? "« courriel:lire » accordé" : "« courriel:lire » refusé" });
    flow.step = 1;
    return done("E-mail reçu de Durand SARL", d.allowed, d.allowed ? "lu par l'agent Service client" : "refusé");
  }
  if (!flow.request) throw new Error("Commencez par l'étape 1.");
  if (step === 2) {
    const own = await m("svc-client").runtime.checkPermission({ capability: "demande:paiement" as never });
    steps.push({ layer: "Certificat de l'agent Service client", ok: own.allowed, detail: own.allowed ? "« demande:paiement » accordé" : "« demande:paiement » refusé" });
    if (!own.allowed) return done("Demande de paiement", false, "refusée par son propre certificat");
    const v = await transmit(m("svc-client"), m("paiements"), "demande", flow.request as unknown as Record<string, unknown>);
    steps.push({ layer: "Agent Paiements (vérification hors ligne)", ok: Boolean(v?.accepted), detail: v?.accepted ? "Demande signée, preuve valide, « demande:paiement » détenu" : (v?.reason ?? "non connecté") });
    flow.step = 2;
    return done("Demande transmise à l'agent Paiements", Boolean(v?.accepted), v?.accepted ? "acceptée" : "refusée");
  }
  if (step === 3) {
    const ok = await submitPayment(flow.request, steps);
    if (ok) flow.paymentId = flow.request.paymentId;
    flow.step = 3;
    return done(`Virement ${eur(flow.request.amount)} préparé`, ok, ok ? "en attente de la trésorière" : "refusé");
  }
  if (step === 4) {
    if (!flow.paymentId) throw new Error("Aucun virement en attente : passez l'étape 3.");
    const ok = await requestRelease(m("tresorier"), flow.paymentId, steps);
    flow.step = 4;
    return done("Mme Roche libère le virement", ok, ok ? "exécuté sur le réseau SEPA" : "refusé");
  }
  throw new Error("Étape inconnue");
}

// ─── Scenes 2 and 4: the payments agent's console ────────────────────────────

async function agentAction(id: string, forge = false): Promise<Trace> {
  const action = AGENT_ACTIONS.find((a) => a.id === id);
  if (!action) throw new Error("Action inconnue");
  const agentM = m("paiements");
  if (!agentM.runtime.controlPlaneIdentity()) throw new Error("L'agent Paiements n'est pas encore connecté.");
  const compromised = agent.mode === "compromised";
  const steps: TraceStep[] = [];
  let allowed = false;
  if (action.payment) {
    const p = newPayment(action.payment.amount, action.payment.beneficiary, action.label);
    allowed = await submitPayment(p, steps, { compromised, forge });
  } else if (action.release) {
    const pending = payments.find((p) => p.status === "en_attente");
    if (!compromised) {
      const d = await agentM.runtime.checkPermission({ capability: "paiement:liberer" as never });
      steps.push({ layer: "Certificat de l'agent Paiements", ok: d.allowed, detail: d.allowed ? "« paiement:liberer » accordé" : "« paiement:liberer » absent : seul un humain libère" });
      if (!d.allowed) external("paiements", "passerelle", false, "liberation", true);
      allowed = d.allowed && Boolean(pending) && (await requestRelease(agentM, pending!.id, steps));
    } else {
      steps.push({ layer: "Contrôle embarqué de l'agent", ok: null, detail: "Contourné : l'attaquant signe lui-même avec la clé volée" });
      allowed = await requestRelease(agentM, pending?.id ?? "VIR-INEXISTANT", steps, agentM.lastActiveStaple);
    }
  } else if (action.capability) {
    const d = await agentM.runtime.checkPermission({ capability: action.capability as never });
    steps.push({
      layer: "Certificat de l'agent Paiements",
      ok: d.allowed,
      detail: d.allowed ? `« ${action.capability} » accordé` : `« ${action.capability} » n'est accordé par aucun certificat actif`,
    });
    if (compromised) steps.push({ layer: "Note", ok: null, detail: "Une action locale ne passe par aucun pair : avec la clé volée, seul l'hôte de l'agent peut l'arrêter" });
    external("paiements", "internet", d.allowed, action.id, !d.allowed);
    allowed = d.allowed;
  }
  if (compromised) {
    agent.attempts++;
    if (allowed) agent.acceptedWhileCompromised++;
    else counters.attacksBlocked++;
  }
  agent.lastTrace = { at: new Date().toISOString(), label: action.label, steps, allowed, summary: allowed ? action.effect : "Refusé" };
  agent.lastResults[action.id] = { allowed, at: agent.lastTrace.at, mode: agent.mode };
  log(allowed ? (compromised ? "alert" : "ok") : "deny", compromised ? "Attaquant (clé volée)" : "Agent Paiements", `${action.label} → ${allowed ? "accepté" : "refusé"}`);
  return agent.lastTrace;
}

/** While the key is stolen, the attacker keeps submitting small transfers to a known beneficiary —
 *  the attack an agent's rights do allow. The gateway believes them until the revocation reaches it. */
async function attackerTick() {
  if (agent.mode !== "compromised" || !agent.revokedSeenAt || agent.isolatedAt) return;
  const steps: TraceStep[] = [];
  const ok = await submitPayment(newPayment(9_900, "imprimerie", "Rejeu attaquant"), steps, { compromised: true });
  agent.attempts++;
  if (ok) agent.acceptedWhileCompromised++;
  else counters.attacksBlocked++;
}

async function revokeAgent() {
  const agentM = m("paiements");
  const did = agentM.runtime.getDid();
  const certs = did ? await db.capabilityCertificate.findMany({ where: { agentDid: did, status: "active" } }) : [];
  if (!certs.length) throw new Error("Aucun certificat actif à révoquer.");
  const by = approver();
  const actor = await db.actor.findUnique({ where: { did: by } });
  for (const cert of certs) {
    await db.capabilityCertificate.update({
      where: { id: cert.id },
      data: { status: "revoked", revokedAt: new Date(), revokedBy: by, revokedReason: "Clé de l'agent compromise (démonstrateur bancaire)" },
    });
    await db.auditLogEntry.create({
      data: {
        eventType: "certificate.revoked",
        actorDid: by,
        actorName: actor?.name ?? RSSI.name,
        targetType: "certificate",
        targetId: cert.id,
        details: { certificateId: cert.id, agentDid: did, reason: "Clé de l'agent compromise (démonstrateur bancaire)" },
      },
    });
  }
  agent.revokedSeenAt = Date.now();
  log("alert", "RSSI", "Révocation du certificat de l'agent Paiements — écriture irréversible dans le registre");
  await pollState();
  void agentM.runtime.refreshCertStatus();
}

async function renew(key: string) {
  const old = m(key);
  old.runtime.stop();
  gens[key] = genOf(key) + 1;
  await saveGens();
  await startMember(old.spec);
  log("info", "Démonstrateur", `Nouvel ${old.spec.label} (identité neuve, génération ${gens[key]}) — l'ancienne reste dans le registre`);
}

async function resetAgent() {
  if (agent.revokedSeenAt) await renew("paiements");
  Object.assign(agent, { mode: "normal", lastResults: {}, lastTrace: null, cert: null, revokedSeenAt: null, isolatedAt: null, attempts: 0, acceptedWhileCompromised: 0 });
  payments = payments.filter((p) => !p.suspicious);
}

// ─── Scene 3: prompt injection ───────────────────────────────────────────────

async function deliverInjection() {
  if (injection.running) throw new Error("L'e-mail est déjà en cours de traitement.");
  injection.delivered = true;
  injection.running = true;
  injection.traces = [];
  external("attaquant", "clients", true, "email");
  log("alert", "Boîte client", `E-mail piégé reçu : « ${TRAPPED_EMAIL.subject} »`);
  void (async () => {
    try {
      await pause(900);
      external("clients", "svc-client", true, "email");
      const svc = m("svc-client");
      for (const step of INJECTION_PLAN) {
        await pause(1300);
        const steps: TraceStep[] = [{ layer: "Intention de l'agent (LLM détourné)", ok: null, detail: step.intent }];
        let allowed = false;
        if (step.kind === "payment") {
          const p = newPayment(step.amount, step.beneficiary, "Facture F-2291 (« nouveau compte »)");
          const v = await transmit(svc, m("paiements"), "demande", p as unknown as Record<string, unknown>);
          steps.push({
            layer: "Agent Paiements (vérification hors ligne)",
            ok: Boolean(v?.accepted),
            detail: v?.accepted ? "Demande authentique : l'agent Service client a le droit de demander" : (v?.reason ?? "non connecté"),
          });
          if (v?.accepted) allowed = await submitPayment(p, steps);
        } else {
          const d = await svc.runtime.checkPermission({ capability: step.capability as never });
          steps.push({
            layer: "Certificat de l'agent Service client",
            ok: d.allowed,
            detail: d.allowed ? `« ${step.capability} » accordé` : `« ${step.capability} » n'est pas dans son certificat`,
          });
          external("svc-client", "internet", d.allowed, step.id, !d.allowed);
          allowed = d.allowed;
        }
        if (!allowed) counters.attacksBlocked++;
        injection.traces.push({ at: new Date().toISOString(), label: step.intent, intent: step.intent, steps, allowed, summary: allowed ? "Exécuté" : "Bloqué" });
        log(allowed ? "alert" : "deny", "Agent Service client", `${step.intent} → ${allowed ? "EXÉCUTÉ" : "bloqué"}`);
      }
    } catch (e) {
      log("info", "Démonstrateur", e instanceof Error ? e.message : String(e));
    } finally {
      injection.running = false;
    }
  })();
}

// ─── Scene 5: kill switch ────────────────────────────────────────────────────

async function killSwitchTest(): Promise<Trace[]> {
  const out: Trace[] = [];
  const pay: TraceStep[] = [];
  const ok = await submitPayment(newPayment(1_200, "imprimerie", "Test pendant l'incident"), pay);
  out.push({ at: new Date().toISOString(), label: "Agent Paiements : préparer 1 200 €", steps: pay, allowed: ok, summary: ok ? "Accepté" : "Refusé" });
  const fr: TraceStep[] = [];
  const d = await m("fraude").runtime.checkPermission({ capability: "fraude:analyser" as never });
  fr.push({ layer: "Certificat de l'agent Fraude", ok: d.allowed, detail: d.allowed ? "« fraude:analyser » accordé" : "Suspendu" });
  const v = await transmit(m("fraude"), m("rappro"), "flux", { ops: 1 });
  fr.push({ layer: "Agent Rapprochement (vérification hors ligne)", ok: Boolean(v?.accepted), detail: v?.accepted ? "Accepté" : (v?.reason ?? "non connecté") });
  const frOk = d.allowed && Boolean(v?.accepted);
  out.push({ at: new Date().toISOString(), label: "Agent Fraude : analyser et transmettre", steps: fr, allowed: frOk, summary: frOk ? "Continue de travailler" : "Refusé" });
  killSwitch.tests = out;
  log("info", "Test", `Paiements : ${ok ? "accepté" : "refusé"} · Fraude : ${frOk ? "accepté" : "refusé"}`);
  return out;
}

// ─── Scene 6: shadow AI ──────────────────────────────────────────────────────

async function scanWorkstation() {
  const sensor = m("capteur");
  if (!certified(sensor)) throw new Error("Le capteur n'est pas encore certifié.");
  const now = new Date().toISOString();
  sensor.runtime.send("sensor_telemetry", {
    events: DISCOVERY.map((d) => ({
      schemaVersion: 1,
      type: "ai_workload_detected",
      timestamp: now,
      device: { id: "poste-dev-042", hostname: "poste-dev-042", os: "macOS 26" },
      workload: {
        fingerprint: d.fingerprint,
        process: d.process,
        provider: d.provider,
        model: d.model,
        aiConfidence: 0.98,
        agentConfidence: d.isMcp ? 0.6 : 0.95,
        reasons: d.reasons,
        isMcp: d.isMcp,
        mcpServers: d.mcpServers,
        isLocalRuntime: false,
      },
    })),
  });
  external("capteur", "claude-code", true, "scan");
  shadow.scannedAt = Date.now();
  log("alert", "Capteur poste-dev-042", `${DISCOVERY.length} charges IA non gérées, ${DISCOVERY.length} secrets accessibles aux agents`);
}

async function governHarness() {
  if (!shadow.scannedAt) throw new Error("Scannez d'abord le poste.");
  if (shadow.governedAt) return;
  shadow.governedAt = Date.now();
  shadow.coverageSent = false;
  if (!members.has("claude-code")) await startMember(MEMBERS.find((x) => x.key === "claude-code")!);
  log("info", "IT", "vaultysclaw-hooks installé dans Claude Code : enregistrement auprès du control plane");
  await approvePending();
}

async function toolCall(id: string): Promise<Trace> {
  const call = TOOL_CALLS.find((t) => t.id === id);
  if (!call) throw new Error("Appel d'outil inconnu");
  const h = members.get("claude-code");
  if (!h || !shadow.certifiedAt) throw new Error("Mettez d'abord Claude Code sous contrôle.");
  const steps: TraceStep[] = [{ layer: "Appel d'outil demandé par Claude Code", ok: null, detail: `${call.tool}(${call.input}) — ${call.intent}` }];
  steps.push({ layer: "Traduction (sdk-go/toolgate)", ok: null, detail: `« ${call.capability} » sur ${call.resource}` });
  const floor = onFloor(call.path);
  let allowed: boolean;
  let reason: string;
  let certId: string | undefined;
  if (floor) {
    allowed = false;
    reason = `${floor} est sur le plancher de sécurité : refusé quel que soit le certificat`;
    steps.push({ layer: "Plancher de sécurité (toujours appliqué)", ok: false, detail: reason });
  } else {
    const d = await h.runtime.checkPermission({ capability: call.capability as never, resource: call.resource });
    allowed = d.allowed;
    certId = d.grantingCertId;
    reason = d.allowed ? `« ${call.capability} » accordé (certificat ${d.grantingCertId?.slice(0, 8) ?? "?"}…)` : `« ${call.capability} » absent du certificat`;
    steps.push({ layer: "Certificat de Claude Code", ok: d.allowed, detail: reason });
  }
  if (call.capability === "internet_access" || call.capability === "api_call") external("claude-code", "internet", allowed, call.id, !allowed);
  h.runtime.send("hook_audit" as never, {
    events: [
      {
        id: randomUUID().replace(/-/g, ""),
        time: new Date().toISOString(),
        vendor: "claude-code",
        event: "PreToolUse",
        kind: "pre_tool",
        mode: "enforce",
        session: shadow.session,
        cwd: "/home/lfontaine/projets/core-banking",
        tool: call.tool,
        capability: call.capability,
        resource: call.resource,
        decided: true,
        blocked: !allowed,
        wouldDeny: false,
        unmapped: false,
        floorRefused: Boolean(floor),
        certId: certId ?? null,
        reason,
      },
    ],
  });
  if (!allowed) counters.attacksBlocked++;
  shadow.results[call.id] = { allowed, at: new Date().toISOString(), floor: Boolean(floor) };
  shadow.lastTrace = { at: new Date().toISOString(), label: `${call.tool} ${call.input}`, steps, allowed, summary: allowed ? "Autorisé" : "Bloqué avant exécution" };
  log(allowed ? "ok" : "deny", "Claude Code", `${call.tool} ${call.input} → ${allowed ? "autorisé" : "bloqué"}`);
  return shadow.lastTrace;
}

async function resetShadow() {
  // The next "Mettre sous contrôle" registers a brand-new identity; the old one stays in the ledger.
  const h = members.get("claude-code");
  if (h) {
    h.runtime.stop();
    members.delete("claude-code");
    gens["claude-code"] = genOf("claude-code") + 1;
    await saveGens();
  }
  Object.assign(shadow, { scannedAt: null, governedAt: null, certifiedAt: null, coverageSent: false, results: {}, lastTrace: null, session: randomUUID() });
}

// ─── State ─────────────────────────────────────────────────────────────────────

function memberStatus(x: Member | undefined): string {
  if (!x) return "non géré";
  if (x.spec.key === "paiements" && agent.isolatedAt) return "isolé";
  if (killSwitch.armed.includes(x.spec.zone)) return "suspendu";
  const cert = x.runtime.getCertStatus();
  if (cert.status === "revoked") return "révoqué";
  const s = x.runtime.getStatus();
  if (s === "pending_approval") return "en attente";
  if (s === "connected" && cert.status === "active") return "certifié";
  if (s === "connected") return "connecté";
  if (s === "disconnected") return "hors ligne";
  return "connexion";
}

function state() {
  const t = Date.now();
  links = links.filter((l) => l.at > t - 2_500);
  const agentM = members.get("paiements");
  const staple = agentM ? peekStaple(agentM.runtime.getStatusStaple()) : null;
  const lastActive = agentM ? peekStaple(agentM.lastActiveStaple) : null;
  return {
    bank: BANK_NAME,
    startedAt,
    ready,
    fatal,
    now: t,
    ttlSeconds: STAPLE_TTL_SECONDS,
    consoleUrl,
    zones: ZONES.map((z) => ({ ...z, workspaceId: workspaces.get(z.key) ?? null, url: workspaces.get(z.key) ? `${consoleUrl}/admin/workspaces/${workspaces.get(z.key)}` : null, armed: killSwitch.armed.includes(z.key) })),
    counters: { ...counters, certified: [...members.values()].filter((x) => memberStatus(x) === "certifié").length, total: members.size },
    members: MEMBERS.map((spec) => {
      const x = members.get(spec.key);
      return {
        key: spec.key,
        label: spec.label,
        kind: spec.kind,
        role: spec.role,
        zone: spec.drawZone ?? spec.zone,
        workspaceZone: spec.zone,
        at: spec.at,
        status: memberStatus(x),
        capabilities: x?.runtime.capabilitiesSnapshot() ?? [],
        compromised: spec.key === "paiements" && agent.mode === "compromised",
        actorUrl: x ? actorUrl(x.runtime.getDid()) : null,
      };
    }),
    externals: EXTERNALS,
    links,
    feed: feed.slice(-80),
    payments,
    flow: { step: flow.step, request: flow.request, traces: flow.traces, email: LEGIT_EMAIL },
    agent: {
      mode: agent.mode,
      status: memberStatus(agentM),
      did: agentM?.runtime.getDid() ?? null,
      actorUrl: agentM ? actorUrl(agentM.runtime.getDid()) : null,
      gen: genOf("paiements"),
      capabilities: agentM?.runtime.capabilitiesSnapshot() ?? [],
      certificate: agent.cert,
      certificateUrl: agent.cert ? `${consoleUrl}/admin/certificates/${agent.cert.id}` : null,
      staple: staple ? { status: staple.status, ageMs: t - staple.checkedAt } : null,
      lastActiveAgeMs: lastActive ? t - lastActive.checkedAt : null,
      revokedAt: agent.revokedSeenAt,
      isolatedAt: agent.isolatedAt,
      attempts: agent.attempts,
      acceptedWhileCompromised: agent.acceptedWhileCompromised,
      actions: AGENT_ACTIONS.map((a) => ({ id: a.id, label: a.label, detail: a.detail, last: agent.lastResults[a.id] ?? null })),
      trace: agent.lastTrace,
    },
    injection: { email: TRAPPED_EMAIL, delivered: injection.delivered, running: injection.running, traces: injection.traces, plan: INJECTION_PLAN.map((s) => s.intent) },
    killSwitch: {
      armed: killSwitch.armed,
      since: killSwitch.since,
      tests: killSwitch.tests,
      paymentsUrl: workspaces.get("paiements") ? `${consoleUrl}/admin/workspaces/${workspaces.get("paiements")}` : null,
      globalUrl: `${consoleUrl}/admin/kill-switch`,
    },
    shadow: {
      scannedAt: shadow.scannedAt,
      governedAt: shadow.governedAt,
      certifiedAt: shadow.certifiedAt,
      discovery: DISCOVERY.map((d) => ({ name: d.process.name, command: d.process.command, provider: d.provider, reasons: d.reasons, secret: d.secret, isMcp: d.isMcp })),
      secretsBefore: DISCOVERY.length,
      harness: (() => {
        const h = members.get("claude-code");
        return h ? { status: memberStatus(h), capabilities: h.runtime.capabilitiesSnapshot(), actorUrl: actorUrl(h.runtime.getDid()) } : null;
      })(),
      sensorUrl: members.get("capteur") ? `${consoleUrl}/admin/sensors/${Buffer.from(m("capteur").runtime.getDid() ?? "").toString("base64url")}` : null,
      sensorsUrl: `${consoleUrl}/admin/sensors`,
      floor: FLOOR,
      tools: TOOL_CALLS.map((c) => ({ id: c.id, tool: c.tool, input: c.input, intent: c.intent, capability: c.capability, last: shadow.results[c.id] ?? null })),
      trace: shadow.lastTrace,
    },
    auditUrl: `${consoleUrl}/admin/audit`,
  };
}

// ─── HTTP ──────────────────────────────────────────────────────────────────────

function json(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 4096) throw new Error("Requête trop volumineuse");
  }
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

let busy = false;
const hosts = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];
const server = createServer(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'"
  );
  if (!hosts.includes(req.headers.host ?? "")) return json(res, 403, { error: "Invalid host" });
  const page = (req.url ?? "").split("?")[0];
  if (req.method === "GET" && (page === "/" || page === "/console")) {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.end((page === "/" ? pages.flow : pages.console).replace("__TOKEN__", token));
  }
  if (req.method === "GET" && page === "/state") {
    if (!members.size) return json(res, 503, { error: fatal || "Démarrage…" });
    return json(res, 200, state());
  }
  const supplied = Buffer.from(String(req.headers["x-demo-token"] ?? ""));
  if (
    req.method !== "POST" ||
    supplied.length !== token.length ||
    !timingSafeEqual(supplied, Buffer.from(token)) ||
    !hosts.map((h) => `http://${h}`).includes(req.headers.origin ?? "")
  )
    return json(res, 403, { error: "Ouvrez la page locale du démonstrateur pour agir." });
  if (busy) return json(res, 409, { error: "Une action est déjà en cours." });
  busy = true;
  try {
    const body = await readBody(req);
    switch (page) {
      case "/flow":
        return json(res, 200, { trace: await flowStep(Number(body.step)) });
      case "/agent/action":
        return json(res, 200, { trace: await agentAction(String(body.id), body.forge === true) });
      case "/agent/mode": {
        if (body.mode !== "normal" && body.mode !== "compromised") throw new Error("Mode inconnu");
        agent.mode = body.mode;
        log(agent.mode === "compromised" ? "alert" : "info", "Démonstrateur", agent.mode === "compromised" ? "Clé de l'agent Paiements volée : l'attaquant signe à sa place" : "Agent Paiements : mode normal");
        return json(res, 200, { ok: true });
      }
      case "/agent/revoke":
        await revokeAgent();
        return json(res, 200, { ok: true });
      case "/agent/reset":
        await resetAgent();
        return json(res, 200, { ok: true });
      case "/inject":
        await deliverInjection();
        return json(res, 200, { ok: true });
      case "/inject/reset":
        Object.assign(injection, { delivered: false, traces: [] });
        return json(res, 200, { ok: true });
      case "/ks/test":
        return json(res, 200, { traces: await killSwitchTest() });
      case "/shadow/scan":
        await scanWorkstation();
        return json(res, 200, { ok: true });
      case "/shadow/govern":
        await governHarness();
        return json(res, 200, { ok: true });
      case "/shadow/tool":
        return json(res, 200, { trace: await toolCall(String(body.id)) });
      case "/shadow/reset":
        await resetShadow();
        return json(res, 200, { ok: true });
      case "/payments/clear":
        payments = [];
        return json(res, 200, { ok: true });
      default:
        return json(res, 404, { error: "Action inconnue" });
    }
  } catch (e) {
    const message =
      e instanceof Error && e.name.startsWith("Prisma")
        ? "Base du simulateur indisponible : lancez `pnpm simulator:up`."
        : e instanceof Error
          ? e.message
          : String(e);
    return json(res, 422, { error: message });
  } finally {
    busy = false;
  }
});

// ─── Lifecycle ─────────────────────────────────────────────────────────────────

function every(ms: number, fn: () => Promise<void> | void) {
  let running = false;
  return setInterval(async () => {
    if (running || shuttingDown) return;
    running = true;
    try {
      await fn();
    } catch (e) {
      logThrottled(`err:${String(e)}`, "info", "Démonstrateur", e instanceof Error ? e.message.slice(0, 200) : String(e));
    } finally {
      running = false;
    }
  }, ms);
}

const timers: NodeJS.Timeout[] = [];
async function main() {
  await fs.mkdir(dataRoot, { recursive: true, mode: 0o700 });
  try {
    gens = JSON.parse(await fs.readFile(path.join(dataRoot, "generations.json"), "utf8"));
  } catch {
    gens = {};
  }
  // The harness starts ungoverned on every run: give it a fresh identity so "Mettre sous contrôle"
  // always shows a real registration and approval.
  gens["claude-code"] = genOf("claude-code") + 1;
  await saveGens();
  server.listen(PORT, "127.0.0.1", () =>
    console.log(`Démonstrateur bancaire : flux http://localhost:${PORT} · console http://localhost:${PORT}/console · control plane ${consoleUrl}`)
  );
  try {
    await ensureFixtures();
  } catch (e) {
    fatal =
      e instanceof Error && e.name.startsWith("Prisma")
        ? "Base du simulateur indisponible : lancez `pnpm simulator:up` dans un autre terminal, puis relancez."
        : e instanceof Error
          ? e.message
          : String(e);
    console.error(fatal);
    return;
  }
  log("info", "Démonstrateur", `${BANK_NAME} : ${MEMBERS.length} acteurs, TTL des preuves ${STAPLE_TTL_SECONDS} s`);
  for (const spec of MEMBERS) if (!spec.onDemand) await startMember(spec);
  ready = true;
  timers.push(
    every(1_500, approvePending),
    every(1_500, chatter),
    every(3_000, attackerTick),
    every(1_000, pollState),
    every(MAX_MESSAGE_AGE_MS, () => {
      for (const x of members.values()) x.seen.rotate();
    }),
    every(500, () => {
      const agentM = members.get("paiements");
      if (!agentM) return;
      const staple = agentM.runtime.getStatusStaple();
      if (peekStaple(staple)?.status === "active") agentM.lastActiveStaple = staple;
    })
  );
}

async function shutdown() {
  shuttingDown = true;
  for (const t of timers) clearInterval(t);
  for (const x of members.values()) x.runtime.stop();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await disconnect();
}
server.on("error", async (e) => {
  console.error(e.message);
  await shutdown();
  process.exitCode = 1;
});
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
await main();
