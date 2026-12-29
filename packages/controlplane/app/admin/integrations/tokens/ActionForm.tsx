"use client";

import {
  startTransition,
  useActionState,
  type FormEvent,
  type ReactNode,
} from "react";
import type { TokenActionState } from "./actions";

/** A form whose action answers with an error to show, or with a secret to show once. */
export default function ActionForm({
  action,
  submitLabel,
  tone = "primary",
  children,
}: {
  action: (
    state: TokenActionState,
    form: FormData
  ) => Promise<TokenActionState>;
  submitLabel: string;
  tone?: "primary" | "quiet" | "danger";
  children?: ReactNode;
}) {
  const [state, run, pending] = useActionState(action, null);

  // Not `<form action>`: React would then empty the fields after a refusal, and the admin would have to fill
  // them in again.
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    startTransition(() => run(form));
  }

  if (state?.secret) {
    return (
      <div className="space-y-3 rounded-lg border border-warning-200 bg-warning-50 px-4 py-3">
        <p className="text-sm font-medium text-warning-700">
          Copy this secret now. It will not be shown again.
        </p>
        <dl className="grid grid-cols-[6rem_1fr] gap-y-2 text-xs">
          <dt className="text-foreground-500">Client ID</dt>
          <dd className="break-all font-mono text-foreground">
            {state.serviceId}
          </dd>
          <dt className="text-foreground-500">Secret</dt>
          <dd className="break-all font-mono text-foreground">
            {state.secret}
          </dd>
        </dl>
        <p className="text-xs leading-5 text-foreground-600">
          The service sends them with HTTP Basic authentication when it checks a
          token.
        </p>
      </div>
    );
  }

  const look = {
    primary: "bg-primary-600 text-white hover:bg-primary-500",
    quiet:
      "border border-neutral-200 bg-background-100 text-foreground hover:bg-background-200",
    danger: "bg-danger-600 text-white hover:bg-danger-500",
  }[tone];
  return (
    <form onSubmit={submit} className="space-y-4">
      {children}
      {state?.error && (
        <div
          role="alert"
          className="rounded-lg border border-danger-200 bg-danger-50 px-4 py-3 text-sm text-danger-700"
        >
          {state.error}
        </div>
      )}
      <button
        type="submit"
        disabled={pending}
        className={`rounded-lg px-4 py-2 text-sm font-medium transition-colors disabled:opacity-50 ${look}`}
      >
        {pending ? "Working…" : submitLabel}
      </button>
    </form>
  );
}
