import Link from "next/link";
import type { ReactNode } from "react";
import CopyableBlock from "@/components/CopyableBlock";
import PageChrome from "@/components/layout/PageChrome";
import { TokenAudienceDAO } from "@/db";
import { CLAUDE_ISSUER_PREFIX } from "@/lib/oauth/claude";
import { getOAuthConfig } from "@/lib/oauth/config";
import { getOrgTrustDefaults } from "@/lib/trust-policy";
import ActionForm from "../../ActionForm";
import { trustClaudeAction } from "../../actions";
import { Field, INPUT, IssuerSettingsFields } from "../../fields";

const DOCS =
  "https://platform.claude.com/docs/en/managed-agents/workload-authorization-grants";

function Step({
  n,
  title,
  children,
}: {
  n: number;
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="space-y-3 rounded-xl border border-neutral-200/60 bg-background-100 p-5 text-sm leading-6 text-foreground-600">
      <h2 className="font-medium text-foreground">
        {n}. {title}
      </h2>
      {children}
    </section>
  );
}

const Warning = ({ children }: { children: ReactNode }) => (
  <p className="rounded-lg border border-warning-200 bg-warning-50 px-4 py-3 text-foreground-700">
    {children}
  </p>
);

/** Let Claude Managed Agents call your services (docs/WAG_TOKENS.md §7.1). */
export default async function ConnectClaudePage() {
  const [audiences, trust] = await Promise.all([
    TokenAudienceDAO.list(),
    getOrgTrustDefaults(),
  ]);
  const services = audiences.filter(
    (s) => s.kind === "resource" && s.url.startsWith("https://")
  );
  let issuer: string | null = null;
  try {
    issuer = getOAuthConfig().issuer;
  } catch {
    // Said below.
  }
  const service = services[0]?.url ?? "https://mcp.example.com/mcp";

  return (
    <div className="max-w-2xl space-y-4 p-6">
      <PageChrome
        toolbar={{
          title: "Connect Claude",
          description: "Let Claude Managed Agents call your services",
        }}
        breadcrumbs={[
          { label: "Integrations", href: "/admin/integrations?tab=issuers" },
          { label: "Connect Claude" },
        ]}
      />
      {!issuer?.startsWith("https://") && (
        <Warning>
          Claude must be able to reach this server at a public{" "}
          <code>https</code> address.{" "}
          {issuer ? (
            <>
              It is now <code>{issuer}</code>.
            </>
          ) : (
            <>
              Set <code>APP_URL</code> first.
            </>
          )}
        </Warning>
      )}

      <Step n={1} title="Prepare your MCP server">
        <p>
          It must be public, and one of your{" "}
          <Link
            href="/admin/integrations?tab=services"
            className="text-primary-700 hover:underline"
          >
            connected services
          </Link>
          .{" "}
          {services.length === 0 ? (
            <>
              You have none at an <code>https</code> address yet:{" "}
              <Link
                href="/admin/integrations/tokens/services/new"
                className="text-primary-700 hover:underline"
              >
                add it
              </Link>{" "}
              first.
            </>
          ) : (
            <>You have {services.map((s) => s.name).join(", ")}.</>
          )}
        </p>
        {trust.stapleTtlSeconds === 0 && (
          <p>
            Your trust policy requires live checks, so it must also be
            registered as a service that checks each token with us.
          </p>
        )}
        <p>
          Its protected resource metadata, at{" "}
          <code>/.well-known/oauth-protected-resource</code>, must name this
          server first. <code>resource</code> must be the URL exactly as you
          registered it here.
        </p>
        <CopyableBlock
          value={JSON.stringify(
            {
              resource: service,
              authorization_servers: [issuer ?? "https://this-server.example"],
            },
            null,
            2
          )}
        />
      </Step>

      <Step n={2} title="Create the credential in Claude">
        <p>
          This feature of Claude is in beta, and access is on request. In a
          vault, add a credential with this <code>auth</code>.
        </p>
        <CopyableBlock
          value={JSON.stringify(
            { type: "wag", mcp_server_url: service },
            null,
            2
          )}
        />
        <p>
          <code>mcp_server_url</code> must also be the URL declared on the
          agent. Claude answers with an <code>issuer</code>: copy it.{" "}
          <a
            href={DOCS}
            target="_blank"
            rel="noreferrer"
            className="text-primary-700 hover:underline"
          >
            Claude&rsquo;s documentation
          </a>
        </p>
      </Step>

      <Step n={3} title="Trust that issuer here">
        <ActionForm action={trustClaudeAction} submitLabel="Connect Claude">
          <Field id="name" label="Name">
            <input
              id="name"
              name="name"
              required
              defaultValue="Claude"
              className={INPUT}
            />
          </Field>
          <Field
            id="issuer"
            label="Issuer URL"
            help="It belongs to one organization. If someone else sent it to you, make sure of who they are."
          >
            <input
              id="issuer"
              name="issuer"
              required
              placeholder={`${CLAUDE_ISSUER_PREFIX}iss_…`}
              className={`${INPUT} font-mono`}
            />
          </Field>
          <Field
            id="claudeWorkspace"
            label="Claude workspace ID"
            optional
            help="Accept only the agents of this workspace. Leave empty to accept every agent of the organization that uses this credential type. Cannot be changed later."
          >
            <input
              id="claudeWorkspace"
              name="claudeWorkspace"
              placeholder="wrkspc_…"
              className={`${INPUT} font-mono`}
            />
          </Field>
          <IssuerSettingsFields />
        </ActionForm>
      </Step>

      <Step n={4} title="Try it">
        <p>
          Start a session that calls a tool of your MCP server. The agent then
          appears on the page of this platform and in the directory. If it is
          refused, the reason is in the{" "}
          <Link
            href="/admin/audit"
            className="text-primary-700 hover:underline"
          >
            audit log
          </Link>
          .
        </p>
      </Step>
    </div>
  );
}
