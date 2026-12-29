import PageChrome from "@/components/layout/PageChrome";
import ActionForm from "../../ActionForm";
import { trustIssuerAction } from "../../actions";
import { Field, INPUT, IssuerSettingsFields } from "../../fields";

/** Trust an external agent platform (docs/WAG_TOKENS.md §7.1). */
export default function NewIssuerPage() {
  return (
    <div className="max-w-2xl space-y-4 p-6">
      <PageChrome
        toolbar={{
          title: "Trust an agent platform",
          description: "Let its agents obtain tokens here",
        }}
        breadcrumbs={[
          { label: "Integrations", href: "/admin/integrations?tab=issuers" },
          { label: "Trust a platform" },
        ]}
      />
      <ActionForm action={trustIssuerAction} submitLabel="Trust this platform">
        <Field id="name" label="Name">
          <input
            id="name"
            name="name"
            required
            placeholder="Acme agents"
            className={INPUT}
          />
        </Field>
        <Field
          id="issuer"
          label="Issuer URL"
          help={
            <>
              Exactly the <code>iss</code> of its grants. Cannot be changed
              later.
            </>
          }
        >
          <input
            id="issuer"
            name="issuer"
            required
            placeholder="https://agents.example.com"
            className={`${INPUT} font-mono`}
          />
        </Field>
        <div className="space-y-3 rounded-lg border border-warning-200 bg-warning-50 px-4 py-3">
          <p className="text-xs leading-5 text-foreground-700">
            <span className="font-medium">
              If the platform uses one URL for all its customers
            </span>
            , name the claim that identifies yours, and its value. Without it,
            the agents of every other customer of that platform would be let in
            too. Cannot be changed later.
          </p>
          <div className="grid grid-cols-2 gap-3">
            <Field id="tenantClaimName" label="Customer claim" optional>
              <input
                id="tenantClaimName"
                name="tenantClaimName"
                placeholder="organization_id"
                className={`${INPUT} font-mono`}
              />
            </Field>
            <Field id="tenantClaimValue" label="Your value" optional>
              <input
                id="tenantClaimValue"
                name="tenantClaimValue"
                className={`${INPUT} font-mono`}
              />
            </Field>
          </div>
        </div>
        <IssuerSettingsFields />
      </ActionForm>
    </div>
  );
}
