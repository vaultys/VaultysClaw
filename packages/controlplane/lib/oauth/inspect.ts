/**
 * The token inspector: what the real checks say about a pasted token, one by one.
 *
 * It calls the functions the endpoints call and translates their answer, so it cannot disagree with them.
 * It is read-only: a grant is not spent and no agent is admitted. The token is not stored, logged or
 * audited, since it may still be usable.
 */
import {
  ACCESS_TOKEN_TYP,
  selectGrants,
  verifyAccessToken,
  WAG_TYP,
  WagError,
} from "@vaultysclaw/wag";
import type { Actor, TrustedIssuer } from "@prisma/client";
import {
  ActorDAO,
  CustomCapabilityDAO,
  ExternalIdentityDAO,
  TokenAudienceDAO,
  TokenRecordDAO,
  TrustedIssuerDAO,
} from "@/db";
import { grantableCapabilitiesForKind } from "@/lib/capabilities";
import {
  getKillSwitchState,
  killSwitchReason,
  suppressionForActor,
} from "@/lib/kill-switch";
import { displayName, tenantOf } from "./admission";
import { getOAuthConfig, type OAuthConfig } from "./config";
import { OAuthError } from "./errors";
import { assertionId, resolveOwnActor, verifyAssertion } from "./exchange";
import { tokenType, withdrawn, type Withdrawal } from "./introspect";
import { effectiveCertificates } from "./rights";
import { getPublicKeys } from "./signing-keys";

/** `note`: neither good nor bad, something the reader must know. `skipped`: an earlier failure hides it. */
export type CheckStatus = "pass" | "fail" | "note" | "skipped";
export type CheckId =
  | "format"
  | "issuer"
  | "signature"
  | "audience"
  | "time"
  | "contents"
  | "unused"
  | "agent"
  | "rights"
  | "holder";

export interface Check {
  id: CheckId;
  label: string;
  status: CheckStatus;
  detail?: string;
}

export interface Inspection {
  kind: "access_token" | "grant" | "unknown";
  /** Every check that could fail passed. */
  valid: boolean;
  summary: string;
  checks: Check[];
  /** As written in the token. Proves nothing unless the signature check passed. */
  header: Record<string, unknown> | null;
  claims: Record<string, unknown> | null;
  /** Set only for a genuine token whose agent is in the directory. */
  actor: { did: string; name: string } | null;
  certificates: { id: string; capabilities: string[] }[];
}

/** Far above any real token. */
const MAX_LENGTH = 32_768;

const LABELS: Record<CheckId, string> = {
  format: "Format",
  issuer: "Issuer",
  signature: "Signature",
  audience: "Destination",
  time: "Dates",
  contents: "Contents",
  unused: "Not used before",
  agent: "Agent",
  rights: "Permissions",
  holder: "Who may use it",
};
const SIGNED: CheckId[] = [
  "format",
  "issuer",
  "signature",
  "audience",
  "time",
  "contents",
];
const ACCESS_TOKEN_CHECKS: CheckId[] = [...SIGNED, "agent", "rights", "holder"];
const GRANT_CHECKS: CheckId[] = [
  ...SIGNED,
  "unused",
  "agent",
  "rights",
  "holder",
];

type Claims = Record<string, unknown>;

export function decodePart(part: string | undefined): Claims | null {
  try {
    const value: unknown = JSON.parse(
      Buffer.from(part ?? "", "base64url").toString("utf8")
    );
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Claims)
      : null;
  } catch {
    return null;
  }
}

/** Which check an error of `packages/wag` belongs to. */
export function checkOf(code: string, claims: Claims): CheckId {
  switch (code) {
    case "wrong_type":
    case "unsupported_algorithm":
      return "format";
    case "untrusted_issuer":
    case "ambiguous_issuer":
      return "issuer";
    case "unknown_key":
    case "bad_signature":
      return "signature";
    case "wrong_audience":
      return "audience";
    case "expired":
    case "not_yet_valid":
    case "lifetime_too_long":
      return "time";
    default:
      // A claim that is absent or of the wrong type: the first one the verifier reads.
      if (claims.aud === undefined) return "audience";
      if (typeof claims.iat !== "number" || typeof claims.exp !== "number")
        return "time";
      return "contents";
  }
}

class Report {
  private readonly found = new Map<CheckId, Check>();
  constructor(private readonly order: CheckId[]) {}

  set(id: CheckId, status: CheckStatus, detail?: string): void {
    this.found.set(id, { id, label: LABELS[id], status, detail });
  }
  /** Everything before `id` in the order passed, unless something was already said about it. */
  passBefore(id: CheckId): void {
    for (const other of this.order) {
      if (other === id) return;
      if (!this.found.has(other)) this.set(other, "pass");
    }
  }
  list(): Check[] {
    return this.order.map(
      (id) => this.found.get(id) ?? { id, label: LABELS[id], status: "skipped" }
    );
  }
}

const time = (seconds: unknown): string => {
  const date = new Date(typeof seconds === "number" ? seconds * 1000 : NaN);
  return Number.isNaN(date.getTime())
    ? "an unreadable date"
    : `${date.toISOString().slice(0, 19).replace("T", " ")} UTC`;
};

function explain(code: string, message: string, claims: Claims): string {
  switch (code) {
    case "expired":
      return `Expired on ${time(claims.exp)}.`;
    case "bad_signature":
      return "The signature is wrong: the token was altered, or signed by someone else.";
    case "unknown_key":
      return "Signed with a key its issuer does not publish, or its keys could not be read.";
    default:
      return `${message}.`;
  }
}

/**
 * Run a verification. If the token has only expired, run it again as of its issue date, so that an expired
 * token, by far the most common kind to be pasted, still shows the rest.
 *
 * A loop and not an inner function: see the note on Turbopack in this package's CLAUDE.md.
 */
async function verifyInto<T>(
  report: Report,
  claims: Claims,
  verify: (now?: number) => Promise<T>
): Promise<T | null> {
  let now: number | undefined;
  for (;;) {
    try {
      return await verify(now);
    } catch (err) {
      if (!(err instanceof WagError)) throw err;
      const id = checkOf(err.code, claims);
      report.passBefore(id);
      report.set(id, "fail", explain(err.code, err.message, claims));
      if (
        err.code !== "expired" ||
        now !== undefined ||
        typeof claims.iat !== "number"
      )
        return null;
      now = claims.iat * 1000;
    }
  }
}

const suspended = async (actor: Actor): Promise<string | null> => {
  const row = suppressionForActor(actor, await getKillSwitchState());
  return row && `${killSwitchReason(row)}.`;
};

const holder = (vid: string | undefined): string =>
  `Bound to the VaultysID ${vid}: whoever presents it must also prove they hold that key. A copy is useless without it.`;
const ANYONE =
  "Not bound to a key: whoever holds a copy can use it until it expires.";

const WITHDRAWN: Record<Withdrawal, [CheckId, string]> = {
  unknown_agent: ["agent", "This agent was deleted."],
  platform_not_accepted: [
    "agent",
    "The platform that introduced this agent is paused or no longer trusted.",
  ],
  workload_unmapped: [
    "agent",
    "The workload mapping this agent came in through was removed.",
  ],
  right_withdrawn: [
    "rights",
    "At least one permission in this token was revoked, expired or changed since.",
  ],
};

type Outcome = Pick<Inspection, "actor" | "certificates">;
const NOTHING: Outcome = { actor: null, certificates: [] };

async function inspectAccessToken(
  token: string,
  claims: Claims,
  config: OAuthConfig,
  report: Report
): Promise<Outcome> {
  report.set("format", "pass", "An access token.");
  if (claims.iss !== config.issuer) {
    report.set(
      "issuer",
      "fail",
      `Says it was issued by ${String(claims.iss)}. Only that server can check it.`
    );
    return NOTHING;
  }
  report.set("issuer", "pass", "This server.");

  const aud =
    Array.isArray(claims.aud) && claims.aud.length === 1
      ? claims.aud[0]
      : claims.aud;
  const service =
    typeof aud === "string" ? await TokenAudienceDAO.findByUrl(aud) : null;
  const known = service?.kind === "resource";
  const verified = await verifyInto(report, claims, async (now) =>
    verifyAccessToken(token, {
      keys: await getPublicKeys(),
      issuer: config.issuer,
      audience: String(aud),
      now,
    })
  );
  if (!verified) return NOTHING;
  report.set(
    "audience",
    known ? "pass" : "fail",
    known
      ? `${service.name}, ${verified.audience}. Every other service refuses it.`
      : `${verified.audience} is not a connected service any more.`
  );
  report.passBefore("agent");

  const actor = await ActorDAO.findByDid(verified.subject);
  const reason = await withdrawn(verified);
  if (reason) {
    const [id, detail] = WITHDRAWN[reason];
    report.passBefore(id);
    report.set(id, "fail", (actor && (await suspended(actor))) ?? detail);
  } else {
    report.set(
      "agent",
      "pass",
      verified.assurance === "verified"
        ? "Proved its VaultysID when it obtained this token."
        : "Vouched for by its own platform. It did not prove a VaultysID."
    );
    report.set("rights", "pass", "Every permission in it still holds.");
  }
  const type = tokenType(verified);
  report.set(
    "holder",
    "note",
    type === "Bearer"
      ? ANYONE
      : type === "DPoP"
        ? "Bound to a DPoP key: whoever presents it must also prove they hold that key. A copy is useless without it."
        : holder(verified.confirmation?.vid)
  );
  return {
    actor: actor && { did: actor.did, name: actor.name },
    certificates: verified.certificates.map((c) => ({
      id: c.id,
      capabilities: [...c.capabilities],
    })),
  };
}

/** What a grant's agent would receive, said without admitting it. */
async function describeGrantAgent(
  claims: {
    issuer: string;
    subject: string;
    nickname?: string;
  },
  row: TrustedIssuer | null,
  own: () => Promise<Actor>,
  proven: boolean,
  report: Report
): Promise<Actor | null> {
  const reserved = new Set(await CustomCapabilityDAO.listRequiresVerified());
  const usable = (names: readonly string[]) =>
    names.filter((c) => proven || !reserved.has(c));
  let actor: Actor | null;
  if (row) {
    const known = await ExternalIdentityDAO.find(
      row.issuer,
      tenantOf(row),
      claims.subject
    );
    if (!known) {
      const full =
        (await ExternalIdentityDAO.count(row.issuer, tenantOf(row))) >=
        row.maxAgents;
      if (full) {
        report.set(
          "agent",
          "fail",
          `New here, and ${row.name} has reached its limit of ${row.maxAgents} agents.`
        );
        return null;
      }
      const name = displayName(claims.nickname, claims.subject);
      report.set(
        "agent",
        "note",
        `New here: "${name}" would be added to the directory when it uses this grant.`
      );
      const wanted = row.defaultCapabilities as string[];
      const given = usable(
        (await grantableCapabilitiesForKind("external")).filter((c) =>
          wanted.includes(c)
        )
      );
      report.set(
        "rights",
        given.length ? "pass" : "fail",
        given.length
          ? `It would receive ${given.join(", ")}.`
          : "It would receive no permission, and so no token, until you grant one."
      );
      return null;
    }
    actor = known.actor;
    if (!actor) {
      report.set(
        "agent",
        "fail",
        "This agent was deleted. It stays out until you allow it again on its platform's page."
      );
      return null;
    }
  } else {
    try {
      actor = await own();
    } catch (err) {
      if (!(err instanceof OAuthError)) throw err;
      report.set("agent", "fail", `${err.message}.`);
      return null;
    }
  }
  const stop = await suspended(actor);
  if (stop) {
    report.set("agent", "fail", stop);
    return actor;
  }
  report.set("agent", "pass", `${actor.name}, already in the directory.`);
  const now = Date.now();
  const grants = selectGrants(await effectiveCertificates(actor, now), {
    assurance: proven ? "verified" : "vouched",
    requiresVerified: reserved,
    now,
  });
  const names = [...new Set(grants.flatMap((g) => g.capabilities))];
  report.set(
    "rights",
    names.length ? "pass" : "fail",
    names.length
      ? `It can receive ${names.join(", ")}.`
      : "It holds no permission a token could carry."
  );
  return actor;
}

async function inspectGrant(
  token: string,
  claims: Claims,
  config: OAuthConfig,
  report: Report
): Promise<Outcome> {
  report.set("format", "pass", "A workload authorization grant (WAG).");
  const verified = await verifyInto(report, claims, (now) =>
    verifyAssertion(token, config, { now })
  );
  if (!verified) {
    const issuer = report.list().find((c) => c.id === "issuer");
    if (issuer?.status === "fail" && typeof claims.iss === "string") {
      const rows = await TrustedIssuerDAO.listByIssuer(claims.iss);
      report.set(
        "issuer",
        "fail",
        rows.length === 0
          ? `${claims.iss} is not a trusted platform.`
          : rows.every((r) => !r.isActive)
            ? `${rows[0].name} is paused.`
            : `${claims.iss} is trusted, but not for this customer: the grant's customer claim does not match.`
      );
    }
    return NOTHING;
  }
  const { claims: grant, row } = verified;
  report.set("issuer", "pass", row ? `${row.name}.` : "This server.");
  report.set("audience", "pass", "This server.");
  report.passBefore("unused");
  const spent = await TokenRecordDAO.isSpent(assertionId(grant, row));
  report.set(
    "unused",
    spent ? "fail" : "pass",
    spent ? "Already exchanged for a token. A grant works once." : undefined
  );
  const actor = await describeGrantAgent(
    grant,
    row,
    () => resolveOwnActor(grant),
    Boolean(grant.vid),
    report
  );
  report.set("holder", "note", grant.vid ? holder(grant.vid) : ANYONE);
  return {
    actor: actor && { did: actor.did, name: actor.name },
    certificates: [],
  };
}

function summarize(kind: Inspection["kind"], checks: Check[]): string {
  const failed = checks.filter((c) => c.status === "fail");
  if (failed.length === 0)
    return kind === "grant"
      ? "This grant would be accepted."
      : "This token is valid.";
  if (
    failed.length === 1 &&
    failed[0].id === "time" &&
    !checks.some((c) => c.status === "skipped")
  )
    return `${failed[0].detail} Nothing else is wrong with it.`;
  return kind === "grant"
    ? "This grant would be refused."
    : "This token must be refused.";
}

export async function inspectToken(input: string): Promise<Inspection> {
  const token = input.trim().replace(/^(Bearer|DPoP|VaultysID)\s+/i, "");
  const parts = token.split(".");
  const small = token.length <= MAX_LENGTH;
  const header = small ? decodePart(parts[0]) : null;
  const claims = small ? decodePart(parts[1]) : null;
  const unreadable = (detail: string): Inspection => ({
    kind: "unknown",
    valid: false,
    summary: "This is not a token this server issues or accepts.",
    checks: [{ id: "format", label: LABELS.format, status: "fail", detail }],
    header,
    claims,
    ...NOTHING,
  });
  if (parts.length !== 3 || !header || !claims)
    return unreadable(
      "Not a signed token: it should be three blocks of letters separated by dots."
    );

  const typ = String(header.typ ?? "")
    .toLowerCase()
    .replace(/^application\//, "");
  if (typ !== WAG_TYP && typ !== ACCESS_TOKEN_TYP)
    return unreadable(
      `Its type is ${header.typ ? `"${String(header.typ)}"` : "not stated"}. An access token says "${ACCESS_TOKEN_TYP}" and a grant "${WAG_TYP}".`
    );

  const kind = typ === WAG_TYP ? "grant" : "access_token";
  const report = new Report(
    kind === "grant" ? GRANT_CHECKS : ACCESS_TOKEN_CHECKS
  );
  const outcome = await (kind === "grant" ? inspectGrant : inspectAccessToken)(
    token,
    claims,
    getOAuthConfig(),
    report
  );
  const checks = report.list();
  return {
    kind,
    valid: !checks.some((c) => c.status === "fail"),
    summary: summarize(kind, checks),
    checks,
    header,
    claims,
    ...outcome,
  };
}
