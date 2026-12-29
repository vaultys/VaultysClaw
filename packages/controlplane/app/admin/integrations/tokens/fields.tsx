import type { ReactNode } from "react";
import type { TrustedIssuer } from "@prisma/client";
import { CustomCapabilityDAO, WorkspaceDAO } from "@/db";
import { grantableCapabilitiesForKind } from "@/lib/capabilities";

export const INPUT =
  "w-full rounded-lg border border-neutral-200 bg-background px-3 py-2 text-sm focus:border-primary-400 focus:outline-none focus:ring-2 focus:ring-primary-500/30";

export function Field({
  id,
  label,
  optional,
  help,
  children,
}: {
  id: string;
  label: string;
  optional?: boolean;
  help?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div>
      <label
        htmlFor={id}
        className="mb-1 block text-sm font-medium text-foreground"
      >
        {label}{" "}
        {optional && (
          <span className="font-normal text-foreground-500">(optional)</span>
        )}
      </label>
      {children}
      {help && (
        <p className="mt-1 text-xs leading-5 text-foreground-500">{help}</p>
      )}
    </div>
  );
}

/** An issuer's keys, entered by hand. */
export function KeysField({ value, help }: { value?: unknown; help: string }) {
  return (
    <Field id="staticJwks" label="Public keys" optional help={help}>
      <textarea
        id="staticJwks"
        name="staticJwks"
        rows={3}
        placeholder='{"keys":[…]}'
        defaultValue={value ? JSON.stringify(value, null, 2) : ""}
        className={`${INPUT} font-mono text-xs`}
      />
    </Field>
  );
}

/** The part of a trusted platform that can be changed later. */
export async function IssuerSettingsFields({ row }: { row?: TrustedIssuer }) {
  const [capabilities, reserved, workspaces] = await Promise.all([
    grantableCapabilitiesForKind("external"),
    CustomCapabilityDAO.listRequiresVerified(),
    WorkspaceDAO.list(),
  ]);
  const selected = (row?.defaultCapabilities as string[] | undefined) ?? [];
  return (
    <>
      <fieldset>
        <legend className="mb-1 text-sm font-medium text-foreground">
          Capabilities given to each new agent
        </legend>
        <div className="flex flex-wrap gap-x-4 gap-y-2 rounded-lg border border-neutral-200 p-3 text-sm">
          {capabilities.map((c) => (
            <label
              key={c}
              className="flex items-center gap-1.5 font-mono text-xs text-foreground-700"
            >
              <input
                type="checkbox"
                name="capabilities"
                value={c}
                defaultChecked={selected.includes(c)}
                className="accent-primary-600"
              />
              {c}
              {reserved.includes(c) && (
                <span className="font-sans text-foreground-500">
                  (VaultysID only)
                </span>
              )}
            </label>
          ))}
        </div>
        <p className="mt-1 text-xs leading-5 text-foreground-500">
          An agent receives them the first time it is seen, with nobody
          approving it. Leave all unticked to let agents appear in the directory
          with no permission until you grant one. Changes here do not affect
          agents already seen.
        </p>
      </fieldset>

      <Field
        id="maxAgents"
        label="Agent limit"
        help="New agents beyond this number are refused, and you are notified."
      >
        <input
          id="maxAgents"
          name="maxAgents"
          type="number"
          min={1}
          max={100000}
          required
          defaultValue={row?.maxAgents ?? 100}
          className={INPUT}
        />
      </Field>

      <Field
        id="workspaceId"
        label="Workspace"
        optional
        help="New agents join it, and its trust policy applies to them."
      >
        <select
          id="workspaceId"
          name="workspaceId"
          defaultValue={row?.workspaceId ?? ""}
          className={INPUT}
        >
          <option value="">None</option>
          {workspaces.map((w) => (
            <option key={w.id} value={w.id}>
              {w.name}
            </option>
          ))}
        </select>
      </Field>

      <KeysField
        value={row?.staticJwks}
        help="A JWK Set. Leave empty to read the keys the platform publishes, and to follow it when it changes them."
      />
    </>
  );
}
