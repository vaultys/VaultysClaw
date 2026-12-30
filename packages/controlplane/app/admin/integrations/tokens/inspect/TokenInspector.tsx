"use client";

import Link from "next/link";
import { startTransition, useActionState, type FormEvent } from "react";
import { Check as Tick, Info, Minus, X } from "lucide-react";
import { encodeDidParam } from "@/lib/actor-route";
import type { Check, CheckStatus, Inspection } from "@/lib/oauth/inspect";
import { inspectTokenAction } from "../actions";

const LOOK: Record<
  CheckStatus,
  { Icon: typeof Tick; color: string; word: string }
> = {
  pass: { Icon: Tick, color: "text-success-600", word: "Passed" },
  fail: { Icon: X, color: "text-danger-600", word: "Failed" },
  note: { Icon: Info, color: "text-foreground-500", word: "Note" },
  skipped: { Icon: Minus, color: "text-foreground-500", word: "Not checked" },
};

function CheckRow({ check }: { check: Check }) {
  const { Icon, color, word } = LOOK[check.status];
  return (
    <li className="flex gap-3 px-5 py-3">
      <Icon
        className={`mt-0.5 h-4 w-4 shrink-0 ${color}`}
        strokeWidth={2}
        role="img"
        aria-label={word}
      />
      <div className="min-w-0 text-sm">
        <span
          className={
            check.status === "skipped"
              ? "text-foreground-500"
              : "font-medium text-foreground"
          }
        >
          {check.label}
        </span>
        <p className="break-words text-xs leading-5 text-foreground-500">
          {check.detail ?? (check.status === "skipped" ? "Not checked." : "")}
        </p>
      </div>
    </li>
  );
}

function Result({ result }: { result: Inspection }) {
  const genuine = result.checks.some(
    (c) => c.id === "signature" && c.status === "pass"
  );
  return (
    <div className="space-y-6">
      <p
        role="status"
        className={`rounded-lg border px-4 py-3 text-sm font-medium ${
          result.valid
            ? "border-success-200 bg-success-50 text-success-700"
            : "border-danger-200 bg-danger-50 text-danger-700"
        }`}
      >
        {result.summary}
      </p>

      <ul className="divide-y divide-neutral-200/60 rounded-xl border border-neutral-200/60 bg-background-100">
        {result.checks.map((c) => (
          <CheckRow key={c.id} check={c} />
        ))}
      </ul>

      {(result.actor || result.certificates.length > 0) && (
        <section className="space-y-2 text-sm">
          {result.actor && (
            <p>
              Agent:{" "}
              <Link
                href={`/admin/actors/${encodeDidParam(result.actor.did)}`}
                className="text-primary-700 hover:underline"
              >
                {result.actor.name}
              </Link>
            </p>
          )}
          {result.certificates.map((c) => (
            <p key={c.id}>
              Certificate:{" "}
              <Link
                href={`/admin/certificates/${encodeURIComponent(c.id)}`}
                className="font-mono text-xs text-primary-700 hover:underline"
              >
                {c.capabilities.join(", ")}
              </Link>
            </p>
          ))}
        </section>
      )}

      {result.claims && (
        <details className="rounded-xl border border-neutral-200/60 bg-background-100 px-5 py-3">
          <summary className="cursor-pointer text-sm text-foreground-600">
            What the token says
          </summary>
          {!genuine && (
            <p className="mt-2 text-xs text-danger-700">
              Its signature was not confirmed, so none of this can be believed.
            </p>
          )}
          <pre className="mt-3 overflow-x-auto whitespace-pre-wrap break-all font-mono text-xs leading-5 text-foreground-600">
            {JSON.stringify(
              { header: result.header, claims: result.claims },
              null,
              2
            )}
          </pre>
        </details>
      )}
    </div>
  );
}

export default function TokenInspector() {
  const [state, run, pending] = useActionState(inspectTokenAction, null);

  // Not `<form action>`: React would then empty the field.
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    startTransition(() => run(form));
  }

  return (
    <div className="space-y-6">
      <form onSubmit={submit} className="space-y-3">
        <label
          htmlFor="token"
          className="block text-sm font-medium text-foreground"
        >
          Access token or grant
        </label>
        <textarea
          id="token"
          name="token"
          rows={5}
          autoComplete="off"
          spellCheck={false}
          className="w-full break-all rounded-lg border border-neutral-200 bg-background px-3 py-2 font-mono text-xs focus:border-primary-400 focus:outline-none focus:ring-2 focus:ring-primary-500/30"
        />
        <p className="text-xs leading-5 text-foreground-500">
          It is checked by this server and not kept. Inspecting a grant does not
          use it up.
        </p>
        {state?.error && (
          <p
            role="alert"
            className="rounded-lg border border-danger-200 bg-danger-50 px-4 py-3 text-sm text-danger-700"
          >
            {state.error}
          </p>
        )}
        <button
          type="submit"
          disabled={pending}
          className="rounded-lg bg-primary-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-primary-500 disabled:opacity-50"
        >
          {pending ? "Checking…" : "Inspect"}
        </button>
      </form>
      {state?.result && <Result result={state.result} />}
    </div>
  );
}
