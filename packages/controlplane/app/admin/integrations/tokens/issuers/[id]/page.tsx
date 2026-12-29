import Link from "next/link";
import { notFound } from "next/navigation";
import PageChrome from "@/components/layout/PageChrome";
import { ExternalIdentityDAO, TrustedIssuerDAO } from "@/db";
import { encodeDidParam } from "@/lib/actor-route";
import { tenantOf } from "@/lib/oauth/admission";
import ActionForm from "../../ActionForm";
import {
  allowAgentAgainAction,
  removeIssuerAction,
  updateIssuerAction,
} from "../../actions";
import { Field, INPUT, IssuerSettingsFields } from "../../fields";

const SHOWN = 50;

/** A trusted agent platform, and the agents it introduced. */
export default async function IssuerPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const row = await TrustedIssuerDAO.findById(id);
  if (!row) notFound();
  const tenant = tenantOf(row);
  const [agents, count] = await Promise.all([
    ExternalIdentityDAO.list(row.issuer, tenant, SHOWN),
    ExternalIdentityDAO.count(row.issuer, tenant),
  ]);

  return (
    <div className="max-w-3xl space-y-6 p-6">
      <PageChrome
        toolbar={{ title: row.name, description: row.issuer }}
        breadcrumbs={[
          { label: "Integrations", href: "/admin/integrations?tab=issuers" },
          { label: row.name },
        ]}
      />

      <section className="space-y-3 rounded-xl border border-neutral-200/60 bg-background-100 p-5">
        <h2 className="text-sm font-medium text-foreground">
          Agents{" "}
          <span className="font-normal tabular-nums text-foreground-500">
            {count} of {row.maxAgents}
          </span>
        </h2>
        {agents.length === 0 ? (
          <p className="text-sm text-foreground-500">None seen yet.</p>
        ) : (
          <ul className="divide-y divide-neutral-200/60 text-sm">
            {agents.map((a) => (
              <li
                key={a.id}
                className="flex items-center justify-between gap-4 py-2"
              >
                <div className="min-w-0">
                  {a.actor ? (
                    <Link
                      href={`/admin/actors/${encodeDidParam(a.id)}`}
                      className="text-foreground hover:text-primary-700 hover:underline"
                    >
                      {a.actor.name}
                    </Link>
                  ) : (
                    <span className="text-foreground-500">
                      Deleted, and refused if it comes back
                    </span>
                  )}
                  <div className="truncate font-mono text-xs text-foreground-500">
                    {a.subject}
                  </div>
                </div>
                {!a.actor && (
                  <form action={allowAgentAgainAction}>
                    <input type="hidden" name="identityId" value={a.id} />
                    <button
                      type="submit"
                      className="whitespace-nowrap rounded-lg border border-neutral-200 bg-background-100 px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-background-200"
                    >
                      Allow again
                    </button>
                  </form>
                )}
              </li>
            ))}
          </ul>
        )}
        {count > SHOWN && (
          <p className="text-xs text-foreground-500">
            The {SHOWN} most recent are shown.
          </p>
        )}
      </section>

      <section className="space-y-4 rounded-xl border border-neutral-200/60 bg-background-100 p-5">
        <h2 className="text-sm font-medium text-foreground">Settings</h2>
        {tenant && (
          <p className="text-xs text-foreground-500">
            Only grants carrying <code>{tenant}</code> are accepted.
          </p>
        )}
        <ActionForm action={updateIssuerAction} submitLabel="Save">
          <input type="hidden" name="id" value={row.id} />
          <label className="flex items-center gap-2 text-sm text-foreground">
            <input
              type="checkbox"
              name="isActive"
              defaultChecked={row.isActive}
              className="accent-primary-600"
            />
            Accept grants from this platform
          </label>
          <Field id="name" label="Name">
            <input
              id="name"
              name="name"
              required
              defaultValue={row.name}
              className={INPUT}
            />
          </Field>
          <IssuerSettingsFields row={row} />
        </ActionForm>
      </section>

      <section className="space-y-3 rounded-xl border border-danger-200 bg-danger-50 p-5">
        <h2 className="text-sm font-medium text-danger-700">
          Remove this platform
        </h2>
        <p className="text-xs leading-5 text-foreground-600">
          Its agents can obtain no new token. Those they already hold expire
          within five minutes. The agents and their certificates stay in the
          ledger, and apply again if you trust the platform again.
        </p>
        <ActionForm
          action={removeIssuerAction}
          submitLabel="Remove"
          tone="danger"
        >
          <input type="hidden" name="id" value={row.id} />
          <Field id="confirmName" label={`Type ${row.name} to confirm`}>
            <input
              id="confirmName"
              name="confirmName"
              required
              autoComplete="off"
              className={INPUT}
            />
          </Field>
        </ActionForm>
      </section>
    </div>
  );
}
