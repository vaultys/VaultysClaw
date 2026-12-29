import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, ArrowRight, MapPin } from "lucide-react";
import {
  CapabilityCertificateDAO,
  ActorDAO,
  ActorLinkDAO,
  UserDAO,
  WorkspaceDAO,
  CustomCapabilityDAO,
  AuditLogDAO,
  TokenRecordDAO,
} from "@/db";
import { isCustomCapability } from "@vaultysclaw/policy";
import PageChrome from "@/components/layout/PageChrome";
import { ActorKindBadge } from "@/components/ActorKindBadge";
import { Badge, statusTone } from "@/components/ui/Badge";
import ActorSearchSelect from "@/components/ActorSearchSelect";
import ActorIdentitySummary from "@/components/ActorIdentitySummary";
import IssuedTokens from "@/components/IssuedTokens";
import AuditLogPanel from "@/components/AuditLogPanel";
import ProxyConfigPanel from "@/components/proxy/ProxyConfigPanel";
import HarnessConfigPanel from "@/components/harness/HarnessConfigPanel";
import HookAuditPanel from "@/components/harness/HookAuditPanel";
import DeleteActorPanel from "@/components/DeleteActorPanel";
import { revokeCertificateAction } from "@/app/admin/certificates/actions";
import {
  updateActorAction,
  setActorLocationFormAction,
  addActorLinkAction,
  deleteActorLinkAction,
} from "../actions";
import { ActorEgoGraph } from "@/components/graph/ActorEgoGraph";
import { buildEgoGraph } from "@/lib/actor-graph";
import { decodeDidParam, encodeDidParam } from "@/lib/actor-route";
import type { CertScope } from "@vaultysclaw/policy";
import { getWebhookEvent } from "@vaultysclaw/shared";

const TABS = [
  { id: "overview", label: "Overview" },
  { id: "access", label: "Access" },
  { id: "relationships", label: "Relationships" },
  { id: "history", label: "History" },
] as const;

type TabId = (typeof TABS)[number]["id"];

function TabLink({
  id,
  active,
  label,
}: {
  id: string;
  active: boolean;
  label: string;
}) {
  return (
    <Link
      href={`?tab=${id}`}
      className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium transition-colors ${
        active
          ? "border-primary-600 text-foreground"
          : "border-transparent text-foreground-500 hover:text-foreground"
      }`}
    >
      {label}
    </Link>
  );
}

function auditTargetHref(
  targetType: string | null,
  targetId: string | null
): string | null {
  if (!targetType || !targetId) return null;
  switch (targetType) {
    case "actor":
      return `/admin/actors/${encodeDidParam(targetId)}`;
    case "certificate":
      return `/admin/certificates/${targetId}`;
    case "workspace":
      return `/admin/workspaces/${targetId}`;
    default:
      return null;
  }
}

/**
 * Actor detail (docs/PAGE_DESIGN.md §1.3's natural companion to the
 * Certificates detail page): everything known about one DID-holder, an edit
 * form for the fields an admin can actually change (name, workspace, and —
 * humans only — email; `did`/`kind`/`publicKey` are captured once at
 * registration and never change), and every certificate issued to it.
 */
export default async function ActorDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ did: string }>;
  searchParams: Promise<{ tab?: string; depth?: string }>;
}) {
  const { did: didParam } = await params;
  const { tab: tabParam, depth: depthParam } = await searchParams;
  const did = decodeDidParam(didParam);
  const actor = await ActorDAO.findByDid(did);
  if (!actor) notFound();

  const activeTab: TabId = TABS.some((tab) => tab.id === tabParam)
    ? (tabParam as TabId)
    : "overview";

  const egoDepth = depthParam === "2" ? 2 : 1;

  const [
    certs,
    workspaces,
    human,
    links,
    allActors,
    registryNames,
    targetedAuditEntries,
    performedAuditEntries,
    egoGraph,
    tokens,
  ] = await Promise.all([
    CapabilityCertificateDAO.list({ agentDid: did }),
    WorkspaceDAO.list(),
    actor.kind === "human" ? UserDAO.findByDid(did) : Promise.resolve(null),
    ActorLinkDAO.listForActor(did),
    ActorDAO.list(),
    CustomCapabilityDAO.listNames(),
    AuditLogDAO.list({ targetType: "actor", targetId: did }, 80),
    AuditLogDAO.list({ actorDid: did }, 80),
    // A bounded crawl of this Actor's neighbourhood, not a slice of the whole estate — see
    // `buildEgoGraph`. Only fetched for the tab that shows it.
    activeTab === "relationships"
      ? buildEgoGraph(did, { depth: egoDepth })
      : Promise.resolve(null),
    activeTab === "access"
      ? TokenRecordDAO.listIssued(20, { subject: did })
      : Promise.resolve([]),
  ]);

  const activeCount = certs.filter((c) => c.status === "active").length;

  // The "wanted / registered / granted" diff (docs/CUSTOM_CAPABILITIES.md Phase 4). `declared` is
  // what the Actor's own manifest reported at registration; `held` is what it actually has.
  const declared = (actor.declaredCapabilities ?? []) as {
    name: string;
    label?: string;
    description?: string;
  }[];
  const held = new Set(
    certs
      .filter((c) => c.status === "active")
      .flatMap((c) => c.capabilities as string[])
  );
  const registry = new Set(registryNames);
  const declaredStatus = declared.map((d) => ({
    ...d,
    inRegistry: !isCustomCapability(d.name) || registry.has(d.name),
    granted: held.has(d.name),
  }));
  const hasLocation = actor.locationLat !== null && actor.locationLon !== null;
  const linkableActors = allActors.filter((a) => a.did !== did);
  const owner = actor.ownerDid
    ? allActors.find((a) => a.did === actor.ownerDid)
    : null;
  const ownedActors = allActors.filter((a) => a.ownerDid === did);
  const actorByDid = new Map(allActors.map((a) => [a.did, a]));
  const auditEntries = Array.from(
    new Map(
      [...targetedAuditEntries, ...performedAuditEntries].map((entry) => [
        entry.id,
        entry,
      ])
    ).values()
  ).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

  return (
    <div className="w-full max-w-7xl p-6 space-y-6">
      <PageChrome
        toolbar={{ title: actor.name }}
        breadcrumbs={[
          { label: "Actors", href: "/admin/actors" },
          { label: actor.name },
        ]}
      />

      <Link
        href="/admin/actors"
        className="inline-flex items-center gap-1.5 text-sm text-foreground-500 hover:text-foreground transition-colors"
      >
        <ArrowLeft className="w-3.5 h-3.5" strokeWidth={1.5} />
        Back to Actors
      </Link>

      <div className="flex items-start justify-between gap-6">
        <div className="min-w-0">
          <h1 className="text-base font-medium text-foreground">
            {actor.name}
          </h1>
          <p className="text-xs text-foreground-500 font-mono mt-0.5 break-all">
            {actor.did}
          </p>
        </div>
        <div className="shrink-0">
          <ActorKindBadge kind={actor.kind} />
        </div>
      </div>

      <ActorIdentitySummary actor={actor} />

      <div className="flex gap-1 overflow-x-auto border-b border-neutral-200/60">
        {TABS.map((tab) => (
          <TabLink
            key={tab.id}
            id={tab.id}
            label={tab.label}
            active={activeTab === tab.id}
          />
        ))}
      </div>

      {activeTab === "overview" && (
        <>
          <section className="grid grid-cols-1 gap-4 text-sm md:grid-cols-2 xl:grid-cols-4">
            <div>
              <div className="text-xs text-foreground-500 mb-1">
                Registered
              </div>
              <div className="font-mono text-xs tabular-nums text-foreground-700">{actor.registeredAt.toISOString()}</div>
            </div>
            <div>
              <div className="text-xs text-foreground-500 mb-1">
                Last seen
              </div>
              <div className="font-mono text-xs tabular-nums text-foreground-700">{actor.lastSeen.toISOString()}</div>
            </div>
            <div>
              <div className="text-xs text-foreground-500 mb-1">
                Active certificates
              </div>
              <div className="font-mono tabular-nums text-foreground">{activeCount}</div>
            </div>
            <div>
              <div className="text-xs text-foreground-500 mb-1">
                Public key
              </div>
              <div className="text-xs font-mono break-all text-foreground-500">
                {actor.publicKey ?? "—"}
              </div>
            </div>
          </section>

          {/* The kind extension (docs/REBUILD_ARCHITECTURE.md §4.3). Placed high on the
          page, above Location and the certificate list: for a proxy this is the
          section that decides whether traffic is refused, so it should not sit
          below optional metadata. */}
          {actor.kind === "proxy" && <ProxyConfigPanel actor={actor} />}
          {actor.kind === "harness" && <HarnessConfigPanel actor={actor} />}
          {actor.kind === "harness" && <HookAuditPanel did={actor.did} />}

          <DeleteActorPanel
            did={actor.did}
            name={actor.name}
            activeCertificateCount={certs.filter((c) => c.status === "active").length}
          />

          <section className="space-y-3 border border-neutral-200/60 rounded-xl bg-background-100 p-5">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-medium text-foreground flex items-center gap-1.5">
                <MapPin className="w-4 h-4 text-foreground-500" strokeWidth={1.5} />
                Location
              </h2>
              <Link
                href="/admin/map"
                className="inline-flex items-center gap-1 text-xs text-primary-700 hover:underline"
              >
                View on map
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.5} />
              </Link>
            </div>
            {hasLocation ? (
              <p className="text-sm text-foreground">
                {actor.locationLabel ?? "—"}{" "}
                <span className="text-xs font-mono text-foreground-500">
                  ({actor.locationLat!.toFixed(4)},{" "}
                  {actor.locationLon!.toFixed(4)})
                </span>
              </p>
            ) : (
              <p className="text-sm text-foreground-500">Not located</p>
            )}
            <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
              <form
                action={setActorLocationFormAction}
                className="flex flex-wrap gap-2"
              >
                <input type="hidden" name="did" value={actor.did} />
                <input type="hidden" name="mode" value="city" />
                <input
                  type="text"
                  name="city"
                  placeholder="Look up by city, e.g. Paris, France"
                  className="flex-1 border border-neutral-200 rounded-lg px-3 py-1.5 text-sm bg-background focus:outline-none focus:ring-2 focus:ring-primary-500/30 focus:border-primary-400"
                />
                <button
                  type="submit"
                  className="px-3 py-1.5 border border-neutral-200 bg-background-100 text-foreground text-sm font-medium rounded-lg hover:bg-background-200 transition-colors shrink-0"
                >
                  Look up
                </button>
              </form>
              <form
                action={setActorLocationFormAction}
                className="flex flex-wrap gap-2"
              >
                <input type="hidden" name="did" value={actor.did} />
                <input type="hidden" name="mode" value="coords" />
                <input
                  type="number"
                  step="any"
                  name="lat"
                  defaultValue={actor.locationLat ?? ""}
                  placeholder="Latitude"
                  className="w-24 border border-neutral-200 rounded-lg px-3 py-1.5 text-sm bg-background focus:outline-none focus:ring-2 focus:ring-primary-500/30 focus:border-primary-400"
                />
                <input
                  type="number"
                  step="any"
                  name="lon"
                  defaultValue={actor.locationLon ?? ""}
                  placeholder="Longitude"
                  className="w-24 border border-neutral-200 rounded-lg px-3 py-1.5 text-sm bg-background focus:outline-none focus:ring-2 focus:ring-primary-500/30 focus:border-primary-400"
                />
                <input
                  type="text"
                  name="label"
                  defaultValue={actor.locationLabel ?? ""}
                  placeholder="Label (optional)"
                  className="flex-1 border border-neutral-200 rounded-lg px-3 py-1.5 text-sm bg-background focus:outline-none focus:ring-2 focus:ring-primary-500/30 focus:border-primary-400"
                />
                <button
                  type="submit"
                  className="px-3 py-1.5 border border-neutral-200 bg-background-100 text-foreground text-sm font-medium rounded-lg hover:bg-background-200 transition-colors shrink-0"
                >
                  Set
                </button>
              </form>
            </div>
            {hasLocation && (
              <form action={setActorLocationFormAction}>
                <input type="hidden" name="did" value={actor.did} />
                <input type="hidden" name="mode" value="clear" />
                <button
                  type="submit"
                  className="text-xs text-danger-700 hover:underline"
                >
                  Clear location
                </button>
              </form>
            )}
          </section>

          <section className="space-y-4 border border-neutral-200/60 rounded-xl bg-background-100 p-5 xl:max-w-4xl">
            <h2 className="text-sm font-medium text-foreground">Edit</h2>
            <form action={updateActorAction} className="space-y-4">
              <input type="hidden" name="did" value={actor.did} />
              <div>
                <label className="block text-sm font-medium text-foreground mb-1.5">
                  Name
                </label>
                <input
                  type="text"
                  name="name"
                  defaultValue={actor.name}
                  required
                  className="w-full border border-neutral-200 rounded-lg px-3 py-2 text-sm bg-background focus:outline-none focus:ring-2 focus:ring-primary-500/30 focus:border-primary-400"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-foreground mb-1.5">
                  Workspace
                </label>
                <select
                  name="workspaceId"
                  defaultValue={actor.workspaceId ?? ""}
                  className="w-full border border-neutral-200 rounded-lg px-3 py-2 text-sm bg-background focus:outline-none focus:ring-2 focus:ring-primary-500/30 focus:border-primary-400"
                >
                  <option value="">No workspace</option>
                  {workspaces.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name}
                    </option>
                  ))}
                </select>
              </div>
              {actor.kind === "human" && (
                <div>
                  <label className="block text-sm font-medium text-foreground mb-1.5">
                    Email
                  </label>
                  <input
                    type="email"
                    name="email"
                    defaultValue={human?.humanProfile?.email ?? ""}
                    placeholder="Used for email notifications, optional"
                    className="w-full border border-neutral-200 rounded-lg px-3 py-2 text-sm bg-background focus:outline-none focus:ring-2 focus:ring-primary-500/30 focus:border-primary-400"
                  />
                </div>
              )}
              {actor.kind !== "human" && (
                <div>
                  <label className="block text-sm font-medium text-foreground mb-1.5">
                    Owned by
                  </label>
                  <ActorSearchSelect
                    name="ownerDid"
                    defaultValue={actor.ownerDid ?? ""}
                    actors={linkableActors.map((a) => ({
                      did: a.did,
                      name: a.name,
                      kind: a.kind,
                    }))}
                    emptyLabel="No owner"
                    placeholder="Search owners by name, kind, or DID"
                  />
                  <p className="text-xs leading-5 text-foreground-500 mt-1">
                    The actor this one belongs to / acts for (e.g. a device
                    belonging to a human or an agent) — descriptive only today,
                    not yet enforced by any certificate.
                  </p>
                </div>
              )}
              <button
                type="submit"
                className="px-4 py-2 bg-primary-600 hover:bg-primary-500 text-white text-sm font-medium rounded-lg transition-colors"
              >
                Save changes
              </button>
            </form>
          </section>

          {declaredStatus.length > 0 && (
            <section>
              <h2 className="text-sm font-medium text-foreground mb-1">
                Declared capabilities{" "}
                <span className="font-mono text-xs tabular-nums text-foreground-500">
                  {declaredStatus.length}
                </span>
              </h2>
              <p className="text-xs leading-5 text-foreground-500 mb-3">
                What this Actor&rsquo;s application says it needs, reported when
                it connected. A declaration is not a request and grants nothing
                &mdash; it is here so you can see what is wanted.
              </p>
              <div className="overflow-x-auto border border-neutral-200/60 rounded-xl">
                <table className="w-full text-sm bg-background-100">
                  <thead className="border-b border-neutral-200/60 text-left text-xs text-foreground-500">
                    <tr>
                      <th className="px-4 py-2 font-normal">Capability</th>
                      <th className="px-4 py-2 font-normal">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {declaredStatus.map((d) => (
                      <tr
                        key={d.name}
                        className="border-t border-neutral-200/60 align-top transition-colors hover:bg-background-200/40"
                      >
                        <td className="px-4 py-2.5">
                          <code className="font-mono text-foreground">
                            {d.name}
                          </code>
                          {d.label && (
                            <div className="text-xs text-foreground-500 mt-0.5">
                              {d.label}
                            </div>
                          )}
                          {d.description && (
                            <div className="text-xs text-foreground-500 mt-0.5">
                              {d.description}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-2.5">
                          {d.granted ? (
                            <Badge tone="positive">Granted</Badge>
                          ) : d.inRegistry ? (
                            <>
                              <Badge tone="muted">Not granted</Badge>
                              <Link
                                href={`/admin/certificates/new?agentDid=${encodeURIComponent(did)}`}
                                className="ml-2 inline-flex items-center gap-1 text-xs text-primary-700 hover:underline"
                              >
                                Issue
                                <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.5} />
                              </Link>
                            </>
                          ) : (
                            <>
                              <Badge tone="caution">Not in registry</Badge>
                              <Link
                                href="/admin/integrations/capabilities/new"
                                className="ml-2 inline-flex items-center gap-1 text-xs text-primary-700 hover:underline"
                              >
                                Add to registry
                                <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.5} />
                              </Link>
                            </>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </>
      )}

      {activeTab === "access" && (
        <section>
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-medium text-foreground">
              Certificates{" "}
              <span className="font-mono text-xs tabular-nums text-foreground-500">
                {certs.length}
              </span>
            </h2>
            <Link
              href={`/admin/certificates/new`}
              className="inline-flex items-center gap-1 text-xs text-primary-700 hover:underline"
            >
              Issue certificate
              <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.5} />
            </Link>
          </div>
          <div className="overflow-x-auto border border-neutral-200/60 rounded-xl">
            <table className="w-full text-sm bg-background-100">
              <thead className="border-b border-neutral-200/60 text-left text-xs text-foreground-500">
                <tr>
                  <th className="px-4 py-2 font-normal">Capabilities</th>
                  <th className="px-4 py-2 font-normal">Scope</th>
                  <th className="px-4 py-2 font-normal">Status</th>
                  <th className="px-4 py-2 font-normal">Expires</th>
                  <th className="px-4 py-2 font-normal">Actions</th>
                </tr>
              </thead>
              <tbody>
                {certs.map((cert) => {
                  const scope = cert.scope as CertScope | null;
                  return (
                    <tr
                      key={cert.id}
                      className="border-t border-neutral-200/60 align-top transition-colors hover:bg-background-200/40"
                    >
                      <td className="px-4 py-2.5 font-mono text-xs">
                        <Link
                          href={`/admin/certificates/${cert.id}`}
                          className="text-foreground-700 hover:text-primary-700 hover:underline"
                        >
                          {(cert.capabilities as string[]).join(", ") || "—"}
                        </Link>
                      </td>
                      <td className="px-4 py-2.5 font-mono text-xs text-foreground-500">
                        {scope?.resource ?? scope?.resourcePattern ?? "—"}
                      </td>
                      <td className="px-4 py-2.5">
                        <Badge
                          tone={statusTone(cert.status)}
                          title={cert.revokedReason ?? undefined}
                        >
                          {cert.status}
                        </Badge>
                      </td>
                      <td className="px-4 py-2.5">
                        {cert.expiresAt ? (
                          <span className="font-mono text-xs tabular-nums text-foreground-500">
                            {cert.expiresAt.toISOString().slice(0, 10)}
                          </span>
                        ) : (
                          <Badge tone="caution">Never</Badge>
                        )}
                      </td>
                      <td className="px-4 py-2.5">
                        {cert.status === "active" && (
                          <form
                            action={revokeCertificateAction}
                            className="flex items-center gap-1.5"
                          >
                            <input
                              type="hidden"
                              name="certId"
                              value={cert.id}
                            />
                            <input
                              type="text"
                              name="reason"
                              placeholder="Reason"
                              className="text-xs border border-neutral-200 rounded-lg px-2 py-1 w-24 bg-background focus:outline-none focus:ring-2 focus:ring-primary-500/30 focus:border-primary-400"
                            />
                            <button
                              type="submit"
                              className="text-xs font-medium px-2 py-1 border border-neutral-200 bg-background-100 text-danger-700 rounded-lg hover:bg-background-200 transition-colors"
                            >
                              Revoke
                            </button>
                          </form>
                        )}
                      </td>
                    </tr>
                  );
                })}
                {certs.length === 0 && (
                  <tr>
                    <td
                      colSpan={5}
                      className="px-4 py-6 text-center text-foreground-500"
                    >
                      No certificates issued to this Actor yet
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {activeTab === "access" && (
        <section className="space-y-3">
          <div>
            <h2 className="text-sm font-medium text-foreground">
              Last tokens issued
            </h2>
            <p className="mt-0.5 text-xs leading-5 text-foreground-500">
              Made from the certificates above. Kept for a day; the token itself
              is never stored.
            </p>
          </div>
          <IssuedTokens tokens={tokens} />
        </section>
      )}

      {activeTab === "relationships" && (
        <>
          {egoGraph && (
            <section className="space-y-3">
              <h2 className="text-sm font-medium text-foreground">
                Relationship graph
              </h2>
              <p className="text-xs leading-5 text-foreground-500">
                This Actor and everything within {egoDepth} hop
                {egoDepth === 1 ? "" : "s"} of it — ownership and links together. The lists below
                are the same data, and are where you edit it.
              </p>
              <ActorEgoGraph data={egoGraph} focusDid={did} depth={egoDepth} />
            </section>
          )}

          <section className="space-y-3">
            <h2 className="text-sm font-medium text-foreground">
              Ownership
            </h2>
            <p className="text-xs leading-5 text-foreground-500">
              Which actor this one belongs to / acts for, and which actors
              belong to it — see the &quot;Owned by&quot; field in Edit above.
              Descriptive only today, not yet enforced by any certificate.
            </p>
            <div className="space-y-2">
              {owner && (
                <div className="border border-neutral-200/60 rounded-lg bg-background-100 px-3 py-2 text-sm">
                  <span className="text-foreground-500">Belongs to</span>{" "}
                  <Link
                    href={`/admin/actors/${encodeDidParam(owner.did)}`}
                    className="text-foreground hover:text-primary-700 hover:underline"
                  >
                    {owner.name}
                  </Link>
                </div>
              )}
              {ownedActors.map((a) => (
                <div
                  key={a.did}
                  className="border border-neutral-200/60 rounded-lg bg-background-100 px-3 py-2 text-sm"
                >
                  <span className="text-foreground-500">Owns</span>{" "}
                  <Link
                    href={`/admin/actors/${encodeDidParam(a.did)}`}
                    className="text-foreground hover:text-primary-700 hover:underline"
                  >
                    {a.name}
                  </Link>
                </div>
              ))}
              {!owner && ownedActors.length === 0 && (
                <p className="text-sm text-foreground-500">
                  No ownership relationships recorded yet
                </p>
              )}
            </div>
          </section>

          <section className="space-y-3">
            <h2 className="text-sm font-medium text-foreground">
              Relationships
            </h2>
            <p className="text-xs leading-5 text-foreground-500">
              A directed, freely-labeled link to any other Actor — &quot;reports
              to&quot;, &quot;belongs to&quot;, &quot;manages&quot;, or anything
              else worth recording.
            </p>
            <div className="space-y-2">
              {links.from.map((link) => (
                <div
                  key={link.id}
                  className="flex items-center justify-between border border-neutral-200/60 rounded-lg bg-background-100 px-3 py-2 text-sm"
                >
                  <span>
                    <span className="text-foreground-500">{link.label}</span>{" "}
                    <Link
                      href={`/admin/actors/${encodeDidParam(link.to.did)}`}
                      className="text-foreground hover:text-primary-700 hover:underline"
                    >
                      {link.to.name}
                    </Link>
                  </span>
                  <form action={deleteActorLinkAction}>
                    <input type="hidden" name="id" value={link.id} />
                    <input type="hidden" name="returnToDid" value={did} />
                    <button
                      type="submit"
                      className="text-xs text-danger-700 hover:underline"
                    >
                      Remove
                    </button>
                  </form>
                </div>
              ))}
              {links.to.map((link) => (
                <div
                  key={link.id}
                  className="flex items-center justify-between border border-neutral-200/60 rounded-lg bg-background-100 px-3 py-2 text-sm"
                >
                  <span>
                    <Link
                      href={`/admin/actors/${encodeDidParam(link.from.did)}`}
                      className="text-foreground hover:text-primary-700 hover:underline"
                    >
                      {link.from.name}
                    </Link>{" "}
                    <span className="text-foreground-500">{link.label}</span>{" "}
                    <span className="text-foreground-500">this actor</span>
                  </span>
                  <form action={deleteActorLinkAction}>
                    <input type="hidden" name="id" value={link.id} />
                    <input type="hidden" name="returnToDid" value={did} />
                    <button
                      type="submit"
                      className="text-xs text-danger-700 hover:underline"
                    >
                      Remove
                    </button>
                  </form>
                </div>
              ))}
              {links.from.length === 0 && links.to.length === 0 && (
                <p className="text-sm text-foreground-500">
                  No relationships recorded yet
                </p>
              )}
            </div>
            {linkableActors.length > 0 && (
              <form
                action={addActorLinkAction}
                className="flex flex-wrap items-end gap-2 border border-neutral-200/60 rounded-xl bg-background-100 p-5"
              >
                <input type="hidden" name="fromDid" value={did} />
                <div>
                  <label className="block text-xs text-foreground-500 mb-1">
                    Label
                  </label>
                  <input
                    type="text"
                    name="label"
                    placeholder="e.g. belongs to"
                    required
                    list="actor-link-label-presets"
                    className="w-40 border border-neutral-200 rounded-lg px-3 py-1.5 text-sm bg-background focus:outline-none focus:ring-2 focus:ring-primary-500/30 focus:border-primary-400"
                  />
                  <datalist id="actor-link-label-presets">
                    <option value="belongs to" />
                    <option value="reports to" />
                    <option value="manages" />
                    <option value="owns" />
                  </datalist>
                </div>
                <div className="flex-1 min-w-[200px]">
                  <label className="block text-xs text-foreground-500 mb-1">
                    Target Actor
                  </label>
                  <ActorSearchSelect
                    name="toDid"
                    required
                    actors={linkableActors.map((a) => ({
                      did: a.did,
                      name: a.name,
                      kind: a.kind,
                    }))}
                    emptyLabel="Select a target actor"
                    placeholder="Search target actors"
                  />
                </div>
                <button
                  type="submit"
                  className="px-3 py-1.5 bg-primary-600 hover:bg-primary-500 text-white text-sm font-medium rounded-lg transition-colors"
                >
                  Add link
                </button>
              </form>
            )}
          </section>
        </>
      )}

      {activeTab === "history" && (
        <section className="space-y-3">
          <div>
            <h2 className="text-sm font-medium text-foreground">
              Audit trail
            </h2>
            <p className="mt-1 text-xs leading-5 text-foreground-500">
              Events targeting this actor and admin events performed by this
              actor
            </p>
          </div>
          <AuditLogPanel
            actorColumnLabel="Author"
            entries={auditEntries.map((entry) => {
              const performedByActor = entry.actorDid
                ? actorByDid.get(entry.actorDid)
                : undefined;
              return {
                id: entry.id,
                createdAt: entry.createdAt
                  .toISOString()
                  .replace("T", " ")
                  .slice(0, 19),
                actorName: entry.actorName,
                actorKind: performedByActor?.kind,
                eventLabel:
                  getWebhookEvent(entry.eventType)?.label ?? entry.eventType,
                eventType: entry.eventType,
                targetId: entry.targetId,
                targetHref: auditTargetHref(entry.targetType, entry.targetId),
                details: entry.details,
              };
            })}
          />
        </section>
      )}
    </div>
  );
}
