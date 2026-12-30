import PageChrome from "@/components/layout/PageChrome";
import ActorSearchSelect from "@/components/ActorSearchSelect";
import { ActorDAO } from "@/db";
import { categoryForKind } from "@/lib/actor-kinds";
import { getOAuthConfig } from "@/lib/oauth/config";
import ActionForm from "../../ActionForm";
import { mapWorkloadAction } from "../../actions";
import { Field, INPUT, KeysField } from "../../fields";

/** Let a workload of another system act as one of our Actors (docs/WAG_TOKENS.md §7.3). */
export default async function NewWorkloadPage() {
  const actors = (await ActorDAO.list()).filter(
    (a) => categoryForKind(a.kind) !== "human" && a.kind !== "external"
  );
  let audience = "this server's public address";
  try {
    audience = getOAuthConfig().issuer;
  } catch {
    // The Token issuers tab says tokens are off.
  }
  return (
    <div className="max-w-2xl space-y-4 p-6">
      <PageChrome
        toolbar={{
          title: "Map a workload",
          description: "Let it obtain tokens as one of your agents",
        }}
        breadcrumbs={[
          { label: "Integrations", href: "/admin/integrations?tab=issuers" },
          { label: "Map a workload" },
        ]}
      />
      <p className="text-sm leading-6 text-foreground-600">
        The workload exchanges the token its own system gives it. That token
        must be requested for the audience <code>{audience}</code>, and for no
        other.
      </p>
      <ActionForm action={mapWorkloadAction} submitLabel="Map this workload">
        <Field
          id="issuer"
          label="Issuer URL"
          help={
            <>
              Exactly the <code>iss</code> of its token. For GitHub Actions,{" "}
              <code>https://token.actions.githubusercontent.com</code>. For
              Kubernetes, the cluster&rsquo;s issuer URL.
            </>
          }
        >
          <input
            id="issuer"
            name="issuer"
            required
            placeholder="https://token.actions.githubusercontent.com"
            className={`${INPUT} font-mono`}
          />
        </Field>
        <Field
          id="subject"
          label="Subject"
          help={
            <>
              Exactly the <code>sub</code> of its token, for example{" "}
              <code>repo:acme/app:ref:refs/heads/main</code> or{" "}
              <code>system:serviceaccount:billing:invoices</code>. Anyone who
              can run something under this name acts as the agent.
            </>
          }
        >
          <input
            id="subject"
            name="subject"
            required
            className={`${INPUT} font-mono`}
          />
        </Field>
        <KeysField help="A JWK Set. Leave empty to read the keys the issuer publishes. Needed for a cluster that is not on the public internet, and to be updated by hand when its keys change." />
        <fieldset className="space-y-3 rounded-lg border border-neutral-200 p-4">
          <legend className="px-1 text-sm font-medium text-foreground">
            Acts as
          </legend>
          <Field
            id="newActorName"
            label="A new agent, named"
            help="It starts with no permission. You grant them on its page."
          >
            <input
              id="newActorName"
              name="newActorName"
              maxLength={64}
              placeholder="Release job"
              className={INPUT}
            />
          </Field>
          <div>
            <p className="mb-1 text-sm font-medium text-foreground">
              Or an existing agent
            </p>
            <ActorSearchSelect
              name="actorDid"
              actors={actors.map((a) => ({
                did: a.did,
                name: a.name,
                kind: a.kind,
              }))}
              emptyLabel="None"
              placeholder="Search agents by name, kind or DID"
            />
            <p className="mt-1 text-xs leading-5 text-foreground-500">
              It receives that agent&rsquo;s permissions, except those reserved
              for agents that prove their VaultysID.
            </p>
          </div>
        </fieldset>
      </ActionForm>
    </div>
  );
}
