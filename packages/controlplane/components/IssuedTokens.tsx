import Link from "next/link";
import type { IssuedToken } from "@prisma/client";
import { Badge } from "@/components/ui/Badge";
import { ActorDAO, TokenAudienceDAO } from "@/db";
import { encodeDidParam } from "@/lib/actor-route";

/** To the second: a token may live for six. */
const when = (date: Date) =>
  `${date.toISOString().slice(0, 19).replace("T", " ")} UTC`;

/** What we remember of issued tokens (docs/WAG_TOKENS.md §8). Never the tokens, which we do not have. */
export default async function IssuedTokens({
  tokens,
  showAgent = false,
}: {
  tokens: IssuedToken[];
  /** Off where the page is already about one Actor. */
  showAgent?: boolean;
}) {
  const [actors, services] = await Promise.all([
    showAgent
      ? ActorDAO.findManyByDid([...new Set(tokens.map((t) => t.subject))])
      : [],
    tokens.length ? TokenAudienceDAO.list() : [],
  ]);
  const actorName = new Map(actors.map((a) => [a.did, a.name]));
  const serviceName = new Map(services.map((s) => [s.url, s.name]));
  const now = Date.now();

  return (
    <div className="overflow-x-auto rounded-xl border border-neutral-200/60">
      <table className="w-full bg-background-100 text-sm">
        <thead className="border-b border-neutral-200/60 text-left text-xs text-foreground-500">
          <tr>
            <th className="px-4 py-2 font-normal">Issued</th>
            {showAgent && (
              <th className="px-4 py-2 font-normal">Agent or person</th>
            )}
            <th className="px-4 py-2 font-normal">Service</th>
            <th className="px-4 py-2 font-normal">Identity</th>
            <th className="px-4 py-2 font-normal">Expires</th>
          </tr>
        </thead>
        <tbody>
          {tokens.map((t) => (
            <tr
              key={t.jti}
              className="border-t border-neutral-200/60 align-top"
            >
              <td className="whitespace-nowrap px-4 py-2.5 text-xs tabular-nums text-foreground-500">
                {when(t.issuedAt)}
              </td>
              {showAgent && (
                <td className="max-w-xs truncate px-4 py-2.5">
                  {actorName.has(t.subject) ? (
                    <Link
                      href={`/admin/actors/${encodeDidParam(t.subject)}`}
                      className="text-foreground hover:text-primary-700 hover:underline"
                    >
                      {actorName.get(t.subject)}
                    </Link>
                  ) : (
                    <span className="text-foreground-500">Deleted</span>
                  )}
                </td>
              )}
              <td className="max-w-xs truncate px-4 py-2.5" title={t.audience}>
                {serviceName.get(t.audience) ?? (
                  <span className="font-mono text-xs">{t.audience}</span>
                )}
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
              <td className="whitespace-nowrap px-4 py-2.5 text-xs tabular-nums text-foreground-500">
                {t.expiresAt.getTime() > now
                  ? `At ${t.expiresAt.toISOString().slice(11, 19)}`
                  : "Expired"}
              </td>
            </tr>
          ))}
          {tokens.length === 0 && (
            <tr>
              <td
                colSpan={showAgent ? 5 : 4}
                className="px-4 py-6 text-center text-sm text-foreground-500"
              >
                None in the last day
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
