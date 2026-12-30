import Link from "next/link";
import type { ReactNode } from "react";
import type { Actor } from "@prisma/client";
import { Badge } from "@/components/ui/Badge";
import { describeActorIdentity } from "@/lib/actor-identity";

const SHOWN = 12;

function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-1 px-5 py-3 sm:grid-cols-[8rem_1fr] sm:gap-4">
      <dt className="text-xs leading-5 text-foreground-500">{label}</dt>
      <dd className="min-w-0 text-sm text-foreground">{children}</dd>
    </div>
  );
}

const Help = ({ children }: { children: ReactNode }) => (
  <p className="mt-0.5 text-xs leading-5 text-foreground-500">{children}</p>
);

/** Issued by, Key proven, Allowed to: the top of every Actor's page. */
export default async function ActorIdentitySummary({
  actor,
}: {
  actor: Actor;
}) {
  const { issuedBy, keyProven, allowed, blocked } =
    await describeActorIdentity(actor);
  const withheld = allowed.filter((c) => c.withheld).map((c) => c.name);

  return (
    <dl className="divide-y divide-neutral-200/60 rounded-xl border border-neutral-200/60 bg-background-100">
      <Line label="Issued by">
        {issuedBy.by === "us" && "This control plane"}
        {issuedBy.by === "platform" && (
          <>
            {issuedBy.rowId ? (
              <Link
                href={`/admin/integrations/tokens/issuers/${issuedBy.rowId}`}
                className="hover:text-primary-700 hover:underline"
              >
                {issuedBy.name}
              </Link>
            ) : (
              "A platform you no longer trust"
            )}
            {issuedBy.rowId && !issuedBy.accepted && (
              <Badge tone="muted" className="ml-2">
                Paused
              </Badge>
            )}
            <p className="mt-0.5 break-all font-mono text-xs text-foreground-500">
              {issuedBy.issuer}
            </p>
          </>
        )}
        {issuedBy.by === "workload" &&
          (issuedBy.mappings.length === 0
            ? "No system any more"
            : issuedBy.mappings.map((m) => (
                <div key={`${m.issuer} ${m.subject}`} className="break-all">
                  {m.issuer}
                  <p className="font-mono text-xs text-foreground-500">
                    {m.subject}
                  </p>
                </div>
              )))}
      </Line>

      <Line label="Key proven">
        <Badge tone={keyProven === "no" ? "caution" : "positive"}>
          {keyProven === "no" ? "No" : "Yes"}
        </Badge>
        <Help>
          {keyProven === "on-record"
            ? "It proves its VaultysID each time it connects."
            : keyProven === "last-token"
              ? "It proved a VaultysID to obtain its latest token."
              : issuedBy.by === "us"
                ? "No VaultysID key is on record for it."
                : "Known only by what its issuer says. It has not proved a VaultysID."}
        </Help>
      </Line>

      <Line label="Allowed to">
        {blocked ? (
          <>
            <Badge tone="negative">Nothing right now</Badge>
            <Help>{blocked}.</Help>
          </>
        ) : allowed.length === 0 ? (
          <span className="text-foreground-500">
            Nothing. It holds no active certificate.
          </span>
        ) : (
          <>
            <div className="flex flex-wrap gap-1.5">
              {allowed.slice(0, SHOWN).map((c) => (
                <Badge
                  key={c.name}
                  mono
                  tone={c.withheld ? "muted" : "neutral"}
                  className={c.withheld ? "line-through" : ""}
                >
                  {c.name}
                  {c.limited && <span className="font-sans">(limited)</span>}
                </Badge>
              ))}
              {allowed.length > SHOWN && (
                <Link
                  href="?tab=access"
                  className="text-xs leading-5 text-primary-700 hover:underline"
                >
                  {allowed.length - SHOWN} more
                </Link>
              )}
            </div>
            {withheld.length > 0 && (
              <Help>
                Left out of its tokens, because reserved for agents that prove a
                VaultysID: {withheld.join(", ")}.
              </Help>
            )}
          </>
        )}
      </Line>
    </dl>
  );
}
