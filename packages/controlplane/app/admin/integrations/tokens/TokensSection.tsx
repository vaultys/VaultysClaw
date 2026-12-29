import Link from "next/link";
import {
  ExternalIdentityDAO,
  SigningKeyDAO,
  TokenAudienceDAO,
  TokenRecordDAO,
  TrustedIssuerDAO,
  WorkloadIdentityDAO,
} from "@/db";
import { encodeDidParam } from "@/lib/actor-route";
import { Badge } from "@/components/ui/Badge";
import { tenantOf } from "@/lib/oauth/admission";
import { getOAuthConfig } from "@/lib/oauth/config";
import { keyRoles } from "@/lib/oauth/signing-keys";
import { getOrgTrustDefaults } from "@/lib/trust-policy";
import ActionForm from "./ActionForm";
import {
  removeServiceAction,
  replaceKeysAction,
  rotateKeyAction,
  unmapWorkloadAction,
} from "./actions";
import { INPUT } from "./fields";

const CARD = "overflow-x-auto rounded-xl border border-neutral-200/60";
const HEAD =
  "border-b border-neutral-200/60 text-left text-xs text-foreground-500";
const ROW = "border-t border-neutral-200/60 align-top";
const LINK_BUTTON =
  "rounded-lg border border-neutral-200 bg-background-100 px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-background-200";

function Heading({
  title,
  help,
  action,
}: {
  title: string;
  help: string;
  action?: { href: string; label: string };
}) {
  return (
    <div className="flex items-end justify-between gap-4">
      <div>
        <h2 className="text-sm font-medium text-foreground">{title}</h2>
        <p className="mt-0.5 text-xs leading-5 text-foreground-500">{help}</p>
      </div>
      {action && (
        <Link href={action.href} className={`shrink-0 ${LINK_BUTTON}`}>
          {action.label}
        </Link>
      )}
    </div>
  );
}

const when = (date: Date) =>
  `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** Tokens (docs/WAG_TOKENS.md): who may bring agents, where tokens may go, and the keys that sign them. */
export default async function TokensSection() {
  const [issuers, workloads, services, keys, issued, trust] = await Promise.all(
    [
      TrustedIssuerDAO.list(),
      WorkloadIdentityDAO.list(),
      TokenAudienceDAO.list(),
      SigningKeyDAO.list(),
      TokenRecordDAO.listIssued(10),
      getOrgTrustDefaults(),
    ]
  );
  const agents = await Promise.all(
    issuers.map((i) => ExternalIdentityDAO.count(i.issuer, tenantOf(i)))
  );
  const roles = keyRoles(keys, Date.now());
  let issuer: string | null = null;
  try {
    issuer = getOAuthConfig().issuer;
  } catch {
    // Said below.
  }

  return (
    <div className="space-y-8">
      {issuer ? (
        <p className="text-sm text-foreground-600">
          Agents exchange a signed grant for a short-lived access token at{" "}
          <code>{issuer}/oauth/token</code>.
        </p>
      ) : (
        <div className="rounded-lg border border-warning-200 bg-warning-50 px-4 py-3 text-sm text-foreground-700">
          Tokens are off: <code>APP_URL</code> must be this server&rsquo;s
          public <code>https</code> address, without a path.
        </div>
      )}

      <section className="space-y-3">
        <Heading
          title="Trusted agent platforms"
          help="Platforms outside this organization whose agents may obtain tokens here. Your own agents need no entry."
          action={{
            href: "/admin/integrations/tokens/issuers/new",
            label: "Trust a platform",
          }}
        />
        <div className={CARD}>
          <table className="w-full bg-background-100 text-sm">
            <thead className={HEAD}>
              <tr>
                <th className="px-4 py-2 font-normal">Name</th>
                <th className="px-4 py-2 font-normal">Issuer</th>
                <th className="px-4 py-2 font-normal">Agents</th>
                <th className="px-4 py-2 font-normal">Status</th>
              </tr>
            </thead>
            <tbody>
              {issuers.map((i, n) => (
                <tr key={i.id} className={ROW}>
                  <td className="px-4 py-2.5">
                    <Link
                      href={`/admin/integrations/tokens/issuers/${i.id}`}
                      className="font-medium text-foreground hover:text-primary-700 hover:underline"
                    >
                      {i.name}
                    </Link>
                  </td>
                  <td className="px-4 py-2.5 font-mono text-xs text-foreground-500">
                    {i.issuer}
                    {tenantOf(i) && <div>{tenantOf(i)}</div>}
                  </td>
                  <td className="px-4 py-2.5 tabular-nums text-foreground-500">
                    {agents[n]} of {i.maxAgents}
                  </td>
                  <td className="px-4 py-2.5">
                    <Badge tone={i.isActive ? "positive" : "muted"}>
                      {i.isActive ? "Accepted" : "Paused"}
                    </Badge>
                  </td>
                </tr>
              ))}
              {issuers.length === 0 && (
                <tr>
                  <td
                    colSpan={4}
                    className="px-4 py-6 text-center text-sm text-foreground-500"
                  >
                    None. Only your own agents can obtain tokens.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="space-y-3">
        <Heading
          title="Workloads"
          help="Kubernetes service accounts, CI jobs and others that already receive a token from their own system. Each one stands for one of your agents."
          action={{
            href: "/admin/integrations/tokens/workloads/new",
            label: "Map a workload",
          }}
        />
        <div className={CARD}>
          <table className="w-full bg-background-100 text-sm">
            <thead className={HEAD}>
              <tr>
                <th className="px-4 py-2 font-normal">Workload</th>
                <th className="px-4 py-2 font-normal">Acts as</th>
                <th className="px-4 py-2 font-normal">Last used</th>
                <th className="px-4 py-2 font-normal" />
              </tr>
            </thead>
            <tbody>
              {workloads.map((w) => (
                <tr key={w.id} className={ROW}>
                  <td className="break-all px-4 py-2.5 font-mono text-xs text-foreground-700">
                    {w.subject}
                    <div className="text-foreground-500">{w.issuer}</div>
                  </td>
                  <td className="px-4 py-2.5">
                    <Link
                      href={`/admin/actors/${encodeDidParam(w.actorDid)}`}
                      className="text-foreground hover:text-primary-700 hover:underline"
                    >
                      {w.actor.name}
                    </Link>
                  </td>
                  <td className="whitespace-nowrap px-4 py-2.5 text-xs tabular-nums text-foreground-500">
                    {w.lastUsedAt ? when(w.lastUsedAt) : "Never"}
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    <form action={unmapWorkloadAction}>
                      <input type="hidden" name="id" value={w.id} />
                      <button
                        type="submit"
                        className={`${LINK_BUTTON} text-danger-700`}
                      >
                        Remove
                      </button>
                    </form>
                  </td>
                </tr>
              ))}
              {workloads.length === 0 && (
                <tr>
                  <td
                    colSpan={4}
                    className="px-4 py-6 text-center text-sm text-foreground-500"
                  >
                    None. Agents that connect to this server need no entry.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="space-y-3">
        <Heading
          title="Services"
          help="Where tokens may be used. A token is valid for a single service."
        />
        {trust.stapleTtlSeconds === 0 && (
          <p className="rounded-lg border border-neutral-200/60 bg-background-100 px-4 py-3 text-xs leading-5 text-foreground-600">
            Your trust policy requires every permission to be checked live, so
            only services that check each token with us can receive one. To
            allow the others, set a staple TTL above 0 in{" "}
            <Link
              href="/admin/settings"
              className="text-primary-700 hover:underline"
            >
              Settings
            </Link>
            , or in a workspace: a token then lives that long, five minutes at
            most.
          </p>
        )}
        <div className={CARD}>
          <table className="w-full bg-background-100 text-sm">
            <thead className={HEAD}>
              <tr>
                <th className="px-4 py-2 font-normal">Name</th>
                <th className="px-4 py-2 font-normal">URL</th>
                <th className="px-4 py-2 font-normal">Type</th>
                <th className="px-4 py-2 font-normal">Checks tokens</th>
                <th className="px-4 py-2 font-normal" />
              </tr>
            </thead>
            <tbody>
              {services.map((s) => (
                <tr key={s.id} className={ROW}>
                  <td className="px-4 py-2.5 text-foreground">{s.name}</td>
                  <td className="px-4 py-2.5 font-mono text-xs text-foreground-500">
                    {s.url}
                  </td>
                  <td className="px-4 py-2.5 text-foreground-500">
                    {s.kind === "resource" ? "API" : "Authorization server"}
                  </td>
                  <td className="px-4 py-2.5 text-foreground-500">
                    {s.kind !== "resource"
                      ? "—"
                      : s.introspectSecretHash
                        ? "With us, each time"
                        : "Offline"}
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    <form action={removeServiceAction}>
                      <input type="hidden" name="id" value={s.id} />
                      <button
                        type="submit"
                        className={`${LINK_BUTTON} text-danger-700`}
                      >
                        Remove
                      </button>
                    </form>
                  </td>
                </tr>
              ))}
              {services.length === 0 && (
                <tr>
                  <td
                    colSpan={5}
                    className="px-4 py-6 text-center text-sm text-foreground-500"
                  >
                    None yet, so no access token can be issued.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="space-y-3">
        <Heading
          title="Signing keys"
          help="A new key is published ten minutes before it is used, and the old one stays published for an hour after."
        />
        <ul className="divide-y divide-neutral-200/60 rounded-xl border border-neutral-200/60 bg-background-100 px-4 text-sm">
          {roles.published.map((k) => (
            <li
              key={k.kid}
              className="flex items-center justify-between gap-4 py-2.5"
            >
              <span className="truncate font-mono text-xs text-foreground-700">
                {k.kid}
              </span>
              <Badge
                tone={
                  k === roles.current
                    ? "positive"
                    : roles.upcoming.includes(k)
                      ? "attention"
                      : "muted"
                }
              >
                {k === roles.current
                  ? "Signing"
                  : roles.upcoming.includes(k)
                    ? `From ${when(k.activeFrom)}`
                    : "Old, still published"}
              </Badge>
            </li>
          ))}
          {keys.length === 0 && (
            <li className="py-3 text-foreground-500">
              None yet. One is created when the server starts.
            </li>
          )}
        </ul>
        <div className="flex flex-wrap items-start gap-4">
          <ActionForm
            action={rotateKeyAction}
            submitLabel="Rotate key"
            tone="quiet"
          />
          <details className="min-w-0 flex-1 rounded-lg border border-neutral-200/60 px-4 py-2 text-sm">
            <summary className="cursor-pointer text-foreground-600">
              A key leaked
            </summary>
            <div className="space-y-3 pb-2 pt-3">
              <p className="text-xs leading-5 text-foreground-600">
                Replaces every key at once. Services stop accepting current
                tokens as soon as they reload our keys, within five minutes, and
                agents must request new ones. A service that keeps its own copy
                of our keys must be given the new ones.
              </p>
              <ActionForm
                action={replaceKeysAction}
                submitLabel="Replace all keys"
                tone="danger"
              >
                <input
                  name="confirm"
                  aria-label="Confirmation"
                  placeholder="Type replace to confirm"
                  autoComplete="off"
                  className={INPUT}
                />
              </ActionForm>
            </div>
          </details>
        </div>
      </section>

      <section className="space-y-3">
        <Heading
          title="Last tokens issued"
          help="Kept for a day. The token itself is never stored."
        />
        <div className={CARD}>
          <table className="w-full bg-background-100 text-sm">
            <thead className={HEAD}>
              <tr>
                <th className="px-4 py-2 font-normal">Time</th>
                <th className="px-4 py-2 font-normal">Agent or person</th>
                <th className="px-4 py-2 font-normal">Service</th>
                <th className="px-4 py-2 font-normal">Identity</th>
              </tr>
            </thead>
            <tbody>
              {issued.map((t) => (
                <tr key={t.jti} className={ROW}>
                  <td className="whitespace-nowrap px-4 py-2.5 text-xs tabular-nums text-foreground-500">
                    {when(t.issuedAt)}
                  </td>
                  <td className="max-w-xs truncate px-4 py-2.5 font-mono text-xs text-foreground-700">
                    {t.subject}
                  </td>
                  <td className="max-w-xs truncate px-4 py-2.5 font-mono text-xs text-foreground-500">
                    {t.audience}
                  </td>
                  <td className="px-4 py-2.5">
                    <Badge
                      tone={t.assurance === "verified" ? "positive" : "neutral"}
                    >
                      {t.assurance === "verified"
                        ? "Proven with VaultysID"
                        : "Vouched for by its platform"}
                    </Badge>
                  </td>
                </tr>
              ))}
              {issued.length === 0 && (
                <tr>
                  <td
                    colSpan={4}
                    className="px-4 py-6 text-center text-sm text-foreground-500"
                  >
                    None
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
