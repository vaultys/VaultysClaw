import PageChrome from "@/components/layout/PageChrome";
import ActionForm from "../../ActionForm";
import { addServiceAction } from "../../actions";
import { Field, INPUT } from "../../fields";

/** Register where a token may be sent (docs/WAG_TOKENS.md §4, §6). */
export default function NewServicePage() {
  return (
    <div className="max-w-2xl space-y-4 p-6">
      <PageChrome
        toolbar={{
          title: "Add a service",
          description: "Where tokens may be used",
        }}
        breadcrumbs={[
          { label: "Integrations", href: "/admin/integrations?tab=services" },
          { label: "Add a service" },
        ]}
      />
      <ActionForm action={addServiceAction} submitLabel="Add service">
        <Field id="name" label="Name">
          <input
            id="name"
            name="name"
            required
            placeholder="Payments API"
            className={INPUT}
          />
        </Field>
        <Field id="kind" label="Type">
          <select id="kind" name="kind" className={INPUT}>
            <option value="resource">
              An API that accepts our access tokens
            </option>
            <option value="authorization_server">
              Another organization&rsquo;s authorization server
            </option>
          </select>
        </Field>
        <Field
          id="url"
          label="URL"
          help="Written in every token as its only valid destination, exactly as typed here. For an authorization server, its issuer URL."
        >
          <input
            id="url"
            name="url"
            required
            placeholder="https://api.example.com"
            className={`${INPUT} font-mono`}
          />
        </Field>
        <div>
          <label className="flex items-center gap-2 text-sm text-foreground">
            <input
              type="checkbox"
              name="introspection"
              className="accent-primary-600"
            />
            This API checks each token with us before accepting it
          </label>
          <p className="mt-1 text-xs leading-5 text-foreground-500">
            A revocation then applies at once, instead of when the token
            expires. You receive a secret for the API. Required where the trust
            policy sets the staple TTL to 0.
          </p>
        </div>
      </ActionForm>
    </div>
  );
}
