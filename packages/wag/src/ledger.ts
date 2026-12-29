/**
 * Between ledger certificates and what a token carries (docs/WAG_TOKENS.md §6.1).
 *
 * `resolvePermission` stays the only decision function: this turns certificates into
 * `authorization_details` at issuance and back into certificates at verification.
 */
import {
  assertValidCapabilityName,
  type AgentCapability,
  type CertScope,
  type ResourceLimits,
} from "@vaultysclaw/policy";
import type { CapabilityCertificateLite } from "@vaultysclaw/trust";
import { GRANT_DETAIL_TYPE } from "./constants";
import { WagError } from "./errors";
import type { Assurance } from "./proof";

/** One ledger certificate. Times are in **milliseconds**, like the ledger's, and named so. */
export interface GrantDetail {
  type: typeof GRANT_DETAIL_TYPE;
  cert_id: string;
  capabilities: string[];
  scope?: CertScope;
  resource_limits?: ResourceLimits;
  issued_at_ms: number;
  expires_at_ms: number | null;
  /** Uses already spent, for a `maxUses` certificate. */
  used_count?: number;
}

/** Never put in a token: the console reads the ledger, so a copy would only be something to steal. */
const NEVER_IN_TOKEN = new Set<string>(["admin_console_access"]);
/** Statements about a certificate, not rights. Meaningless as an OAuth scope. */
const MARKERS = new Set<string>(["non_delegatable"]);

export interface SelectGrantsOptions {
  assurance: Assurance;
  /** Capabilities an admin reserved for agents that proved their VaultysID. */
  requiresVerified?: ReadonlySet<string>;
  /**
   * Narrow to these capabilities. A request can only narrow; a name that is not held is ignored here
   * and shows up as absent from the result.
   */
  requested?: readonly string[];
  now: number;
}

/**
 * What the given certificates put in a token. `certificates` must carry their **effective** status and
 * capabilities (`resolveCertStatus` in the control plane), never the raw ledger row.
 */
export function selectGrants(
  certificates: readonly CapabilityCertificateLite[],
  options: SelectGrantsOptions
): GrantDetail[] {
  const requested = options.requested?.length ? new Set(options.requested) : null;
  const grants: GrantDetail[] = [];
  for (const cert of certificates) {
    if (cert.status !== "active") continue;
    if (cert.expiresAt !== null && cert.expiresAt <= options.now) continue;
    const capabilities = cert.capabilities.filter(
      (c) =>
        !NEVER_IN_TOKEN.has(c) &&
        (options.assurance === "verified" || !options.requiresVerified?.has(c)) &&
        // A marker follows its certificate: dropping it would hide a restriction.
        (!requested || requested.has(c) || MARKERS.has(c))
    );
    if (!capabilities.some((c) => !MARKERS.has(c))) continue;
    grants.push({
      type: GRANT_DETAIL_TYPE,
      cert_id: cert.id,
      capabilities,
      ...(cert.scope ? { scope: cert.scope } : {}),
      ...(cert.resourceLimits ? { resource_limits: cert.resourceLimits } : {}),
      issued_at_ms: cert.issuedAt,
      expires_at_ms: cert.expiresAt,
      ...(cert.usedCount ? { used_count: cert.usedCount } : {}),
    });
  }
  return grants;
}

function isUnconstrained(grant: GrantDetail): boolean {
  const { scope, resource_limits: limits } = grant;
  const scoped = scope && (scope.resource || scope.resourcePattern || scope.maxUses !== undefined);
  return !scoped && !(limits && Object.keys(limits).length > 0);
}

/**
 * The OAuth `scope` of a set of grants: only capabilities held without any constraint.
 *
 * A standard server reads `scope` and nothing else. Listing a capability limited to one folder, or to a
 * list of domains, would grant it everywhere.
 */
export function plainScope(grants: readonly GrantDetail[]): string {
  const names = new Set<string>();
  for (const grant of grants) {
    if (!isUnconstrained(grant)) continue;
    for (const capability of grant.capabilities) {
      if (MARKERS.has(capability)) continue;
      try {
        assertValidCapabilityName(capability);
      } catch {
        continue; // A name outside the grammar may hold a space, which would become two scopes.
      }
      names.add(capability);
    }
  }
  return [...names].join(" ");
}

type Check = (value: unknown) => boolean;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isString: Check = (v) => typeof v === "string";
const isStringArray: Check = (v) => Array.isArray(v) && v.every(isString);
const isCount: Check = (v) => Number.isSafeInteger(v) && (v as number) >= 0;

/** Every key present is one we know, holding what we expect. */
const hasShape = (value: unknown, shape: Record<string, Check>): boolean =>
  isObject(value) && Object.entries(value).every(([key, v]) => Object.keys(shape).includes(key) && shape[key](v));

const SCOPE_SHAPE: Record<string, Check> = {
  resource: isString,
  resourcePattern: isString,
  maxUses: isCount,
  purpose: isString,
};
const LIMITS_SHAPE: Record<string, Check> = {
  maxTokensPerDay: isCount,
  maxRequestsPerHour: isCount,
  allowedDomains: isStringArray,
  srt: isObject, // Opaque by design: see ResourceLimits.srt.
};
const DETAIL_SHAPE: Record<string, Check> = {
  type: isString,
  cert_id: isString,
  capabilities: isStringArray,
  scope: (v) => hasShape(v, SCOPE_SHAPE),
  resource_limits: (v) => hasShape(v, LIMITS_SHAPE),
  issued_at_ms: isCount,
  expires_at_ms: (v) => v === null || isCount(v),
  used_count: isCount,
};
const REQUIRED = ["cert_id", "capabilities", "issued_at_ms", "expires_at_ms"];

/**
 * Turn a verified token's `authorization_details` into certificates for `resolvePermission`.
 *
 * Entries of another type are skipped: they are for somebody else. An entry of ours with anything
 * missing, mistyped or **unknown** refuses the whole token, because a constraint we cannot read is a
 * constraint we would not apply. So a new kind of constraint must reach verifiers before issuers.
 */
export function certificatesFromDetails(details: unknown, subject: string): CapabilityCertificateLite[] {
  if (details === undefined) return [];
  if (!Array.isArray(details)) throw new WagError("malformed", "authorization_details must be an array");
  const certificates: CapabilityCertificateLite[] = [];
  for (const entry of details as unknown[]) {
    if (isObject(entry) && entry.type !== GRANT_DETAIL_TYPE) continue;
    if (!hasShape(entry, DETAIL_SHAPE) || REQUIRED.some((k) => !(k in (entry as object)))) {
      throw new WagError("malformed", `Unreadable ${GRANT_DETAIL_TYPE} entry`);
    }
    const d = entry as GrantDetail;
    certificates.push({
      id: d.cert_id,
      agentDid: subject,
      capabilities: d.capabilities as AgentCapability[],
      scope: d.scope ?? null,
      resourceLimits: d.resource_limits ?? null,
      status: "active",
      issuedAt: d.issued_at_ms,
      expiresAt: d.expires_at_ms,
      ...(d.used_count !== undefined ? { usedCount: d.used_count } : {}),
    });
  }
  return certificates;
}
