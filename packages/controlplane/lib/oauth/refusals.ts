/**
 * Reporting refused tokens.
 *
 * The token endpoint is open to anyone, so a refusal is only an event once a trusted issuer's signature
 * has been checked, and events are bounded: otherwise a stuck agent, or a hostile one, would fill the audit
 * log. Every refusal is still logged.
 */
import type { TrustedIssuer } from "@prisma/client";
import pino from "pino";
import { recordEvent } from "@/lib/audit";
import {
  buildAdminUrl,
  tokenRefusedPayload,
  trustedIssuerPayload,
} from "@/lib/webhook-payloads";

export const logger = pino({ name: "oauth" });

/** At most one event per key, and `max` in all, for each window. */
export class EventLimiter {
  private seen = new Set<string>();
  private until = 0;

  constructor(
    private readonly windowMs: number,
    private readonly max: number
  ) {}

  allow(key: string, now = Date.now()): boolean {
    if (now >= this.until) {
      this.seen.clear();
      this.until = now + this.windowMs;
    }
    if (this.seen.has(key) || this.seen.size >= this.max) return false;
    this.seen.add(key);
    return true;
  }
}

const refusals = new EventLimiter(10 * 60_000, 50);
const caps = new EventLimiter(60 * 60_000, 50);

export async function reportRefusal(refusal: {
  issuer: string;
  subject: string;
  resource: string | null;
  reason: string;
}): Promise<void> {
  if (
    !refusals.allow(
      JSON.stringify([refusal.issuer, refusal.subject, refusal.reason])
    )
  )
    return;
  await recordEvent({
    eventType: "token.refused",
    payload: {
      ...tokenRefusedPayload(refusal),
      adminUrl: buildAdminUrl("/admin/integrations?tab=issuers"),
    },
    targetType: "token",
    targetId: refusal.subject,
  });
}

export async function reportCapReached(row: TrustedIssuer): Promise<void> {
  if (!caps.allow(row.id)) return;
  await recordEvent({
    eventType: "external_agent.cap_reached",
    payload: {
      ...trustedIssuerPayload(row),
      adminUrl: buildAdminUrl(`/admin/integrations/tokens/issuers/${row.id}`),
    },
    targetType: "trusted_issuer",
    targetId: row.id,
  });
}
