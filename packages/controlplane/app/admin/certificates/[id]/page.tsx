import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, ShieldCheck, ShieldAlert, ShieldQuestion } from "lucide-react";
import { CapabilityCertificateDAO, ActorDAO, CertStatusCheckDAO, TokenRecordDAO } from "@/db";
import { encodeDidParam } from "@/lib/actor-route";
import PageChrome from "@/components/layout/PageChrome";
import CopyableBlock from "@/components/CopyableBlock";
import { inspectCertificate, type DecodedToken } from "@/lib/cert-inspect";
import type { CertScope, ResourceLimits } from "@vaultysclaw/policy";
import IssuedTokens from "@/components/IssuedTokens";
import { Badge, statusTone } from "@/components/ui/Badge";

function JsonBlock({ value }: { value: unknown }) {
  return (
    <pre className="font-mono text-xs bg-background-200/40 border border-neutral-200/60 rounded-lg p-3 overflow-x-auto whitespace-pre-wrap break-all">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}

function RawToken({ token, filename }: { token: string; filename?: string }) {
  return <CopyableBlock value={token} filename={filename} />;
}

/**
 * The two pieces a signature verifier actually consumes: the exact bytes that
 * were signed (not the human-readable decoded JSON — the literal
 * msgpack-encoded body) and the signature bytes over it. Shown separately
 * from "decoded payload" so "what is exactly signed" isn't left implicit.
 */
function SignatureAnatomy({ token, noSignedBody }: { token: DecodedToken; noSignedBody?: string }) {
  return (
    <div className="grid grid-cols-1 gap-3">
      <div>
        <div className="text-xs text-foreground-500 mb-1">
          Signed body (exact bytes the signature covers — msgpack-encoded, base64)
        </div>
        {token.signedBodyBase64 ? (
          <RawToken token={token.signedBodyBase64} />
        ) : noSignedBody ? (
          <p className="text-xs leading-5 text-foreground-500">{noSignedBody}</p>
        ) : (
          <p className="text-xs text-danger-600">Could not unpack — malformed token</p>
        )}
      </div>
      <div>
        <div className="text-xs text-foreground-500 mb-1">
          Signature (raw bytes, base64
          {token.signatureByteLength !== null ? ` — ${token.signatureByteLength} bytes` : ""})
        </div>
        {token.signatureBase64 ? (
          <RawToken token={token.signatureBase64} />
        ) : (
          <p className="text-xs text-danger-600">Could not unpack — malformed token</p>
        )}
      </div>
    </div>
  );
}

/**
 * Certificate detail (docs/PAGE_DESIGN.md §1.5's signature-chain view): full
 * raw + decoded payload for both halves of the co-signature, and which key
 * actually verifies each — the concrete, inspectable evidence behind every
 * abstract claim in docs/CERTIFICATE_WEB_OF_TRUST.md.
 */
export default async function CertificateDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const cert = await CapabilityCertificateDAO.findById(id);
  if (!cert) notFound();

  const [actor, statusChecks, tokens] = await Promise.all([
    ActorDAO.findByDid(cert.agentDid),
    CertStatusCheckDAO.listForCert(cert.id),
    TokenRecordDAO.listIssued(20, { subject: cert.agentDid, certId: cert.id }),
  ]);
  const inspected = await inspectCertificate(
    cert.certFormat as "packcert" | "challenger",
    cert.certificate,
    cert.requestCertificate,
    actor?.publicKey ?? null
  );

  const scope = cert.scope as CertScope | null;
  const resourceLimits = cert.resourceLimits as ResourceLimits | null;

  return (
    <div className="p-6 max-w-3xl space-y-6">
      <PageChrome
        toolbar={{ title: "Certificate" }}
        breadcrumbs={[
          { label: "Certificates", href: "/admin/certificates" },
          { label: id.slice(0, 8) },
        ]}
      />

      <Link
        href="/admin/certificates"
        className="inline-flex items-center gap-1.5 text-sm text-foreground-500 hover:text-foreground transition-colors"
      >
        <ArrowLeft className="w-3.5 h-3.5" strokeWidth={1.5} />
        Back to Certificates
      </Link>

      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-lg font-medium text-foreground">
            {actor?.name ?? cert.agentDid}
          </h1>
          <p className="text-xs text-foreground-500 font-mono mt-0.5">{cert.agentDid}</p>
          <p className="text-xs text-foreground-500 mt-0.5">
            Certificate <span className="font-mono">{cert.id}</span>
          </p>
        </div>
        <Badge tone={statusTone(cert.status)}>{cert.status}</Badge>
      </div>

      <section className="grid grid-cols-2 gap-4 rounded-xl border border-neutral-200/60 bg-background-100 p-5 text-sm">
        <div>
          <div className="text-xs text-foreground-500 mb-1">Capabilities</div>
          <div className="font-mono text-xs text-foreground-700">
            {(cert.capabilities as string[]).join(", ") || "—"}
          </div>
        </div>
        <div>
          <div className="text-xs text-foreground-500 mb-1">Scope</div>
          <div>{scope?.resource ?? scope?.resourcePattern ?? "Standing (unscoped)"}</div>
        </div>
        <div>
          <div className="text-xs text-foreground-500 mb-1">Issued</div>
          <div className="font-mono text-xs text-foreground-700">{cert.issuedAt.toISOString()}</div>
        </div>
        <div>
          <div className="text-xs text-foreground-500 mb-1">Expires</div>
          {cert.expiresAt ? (
            <div className="font-mono text-xs text-foreground-700">{cert.expiresAt.toISOString()}</div>
          ) : (
            <Badge tone="caution">Never</Badge>
          )}
        </div>
        <div>
          <div className="text-xs text-foreground-500 mb-1">Issued by</div>
          <div className="font-mono text-xs break-all text-foreground-700">{cert.issuedBy ?? "—"}</div>
        </div>
        {resourceLimits && (
          <div>
            <div className="text-xs text-foreground-500 mb-1">
              Resource limits
            </div>
            <div className="font-mono text-xs text-foreground-700">{JSON.stringify(resourceLimits)}</div>
          </div>
        )}
      </section>

      {cert.status === "revoked" && (
        <section className="rounded-lg border border-danger-200 bg-danger-50 px-4 py-3 text-sm">
          <div className="font-medium text-danger-700">Revoked</div>
          <div className="text-danger-600 text-xs mt-1">
            <span className="font-mono">{cert.revokedAt?.toISOString()}</span> by <span className="font-mono">{cert.revokedBy}</span>
          </div>
          {cert.revokedReason && <div className="text-danger-700 mt-1">{cert.revokedReason}</div>}
        </section>
      )}

      {cert.supersededByCertId && (
        <p className="text-sm text-foreground-500">
          Superseded by{" "}
          <Link
            href={`/admin/certificates/${cert.supersededByCertId}`}
            className="text-primary-700 hover:underline font-mono text-xs"
          >
            {cert.supersededByCertId}
          </Link>
        </p>
      )}

      <section className="space-y-3">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-medium text-foreground">
            {inspected.certFormat === "challenger"
              ? "Certificate (interactively co-signed)"
              : "Grant (control-plane signed)"}
          </h2>
          {inspected.grantVerified ? (
            <span className="flex items-center gap-1 text-xs text-foreground-600">
              <ShieldCheck className="w-3.5 h-3.5 text-success-600" strokeWidth={1.5} /> Signature verified
            </span>
          ) : (
            <span className="flex items-center gap-1 text-xs text-danger-700">
              <ShieldAlert className="w-3.5 h-3.5" strokeWidth={1.5} /> Signature invalid
            </span>
          )}
        </div>
        <div>
          <div className="text-xs text-foreground-500 mb-1">Decoded payload</div>
          <JsonBlock value={inspected.grant.decoded} />
        </div>
        <SignatureAnatomy
          token={inspected.grant}
          noSignedBody={
            inspected.certFormat === "challenger"
              ? "Not applicable — a Challenger certificate's pk1/pk2/sign1/sign2 fields (shown above) are already a native dual signature, not a single signed body + detached signature pair."
              : undefined
          }
        />
        <div>
          <div className="text-xs text-foreground-500 mb-1">
            Raw token (wire format — length-prefixed body + signature). This is the exact string an
            interception point verifies offline: the contents of its <code>grantPath</code> file.
          </div>
          <RawToken token={inspected.grant.raw} filename={`${cert.id}.grant.token`} />
        </div>
      </section>

      {inspected.certFormat === "packcert" && inspected.request && (
        <section className="space-y-3">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-medium text-foreground">
              Embedded request (the co-signature)
            </h2>
            {inspected.requestVerifiedBy === "actor" && (
              <span className="flex items-center gap-1 text-xs text-foreground-600">
                <ShieldCheck className="w-3.5 h-3.5 text-success-600" strokeWidth={1.5} /> Signed by the Actor itself
              </span>
            )}
            {inspected.requestVerifiedBy === "control-plane" && (
              <span className="flex items-center gap-1 text-xs text-warning-700">
                <ShieldCheck className="w-3.5 h-3.5" strokeWidth={1.5} /> Signed by the control plane — system/admin-issued,
                not requested by the Actor
              </span>
            )}
            {inspected.requestVerifiedBy === null && (
              <span className="flex items-center gap-1 text-xs text-foreground-500">
                <ShieldQuestion className="w-3.5 h-3.5" strokeWidth={1.5} /> Could not verify (no public key on record for
                this Actor)
              </span>
            )}
          </div>
          <div>
            <div className="text-xs text-foreground-500 mb-1">Decoded payload</div>
            <JsonBlock value={inspected.request.decoded} />
          </div>
          <SignatureAnatomy token={inspected.request} />
          <div>
            <div className="text-xs text-foreground-500 mb-1">Raw token (wire format — length-prefixed body + signature)</div>
            <RawToken token={inspected.request.raw} />
          </div>
        </section>
      )}

      {inspected.certFormat === "challenger" && (
        <p className="text-xs leading-5 text-foreground-500">
          This certificate was issued interactively (docs/CERTIFICATE_WEB_OF_TRUST.md §3.2b): the
          control plane and the Actor each signed in the same live exchange, so there is no
          separate embedded request token to inspect — pk1/pk2/sign1/sign2 above already show both
          sides&apos; signatures natively.
        </p>
      )}

      <section className="space-y-3">
        <div>
          <h2 className="text-sm font-medium text-foreground">
            Tokens issued from this certificate
          </h2>
          <p className="mt-1 text-xs leading-5 text-foreground-500">
            Once it is revoked no new one is issued. Those already issued stop at once in services
            that check with us, and at their expiry elsewhere. Kept for a day; the token itself is
            never stored.
          </p>
        </div>
        <IssuedTokens tokens={tokens} />
      </section>

      <section className="space-y-3">
        <div>
          <h2 className="flex items-baseline gap-2 text-sm font-medium text-foreground">
            Status-check history
            <span className="font-mono text-xs tabular-nums text-foreground-500">
              {statusChecks.length}
            </span>
          </h2>
          <p className="mt-1 text-xs leading-5 text-foreground-500">
          Every <code className="font-mono">cert_status_request</code> a connected Actor has made
          against this certificate (docs/CERTIFICATE_WEB_OF_TRUST.md §4.1) — who asked, when, and
          what status the control plane returned at that moment.
          </p>
        </div>
        <div className="overflow-x-auto border border-neutral-200/60 rounded-xl">
          <table className="w-full text-sm bg-background-100">
            <thead className="border-b border-neutral-200/60 text-left text-xs text-foreground-500">
              <tr>
                <th className="px-4 py-2 font-normal">Requested by</th>
                <th className="px-4 py-2 font-normal">Status returned</th>
                <th className="px-4 py-2 font-normal">When</th>
              </tr>
            </thead>
            <tbody>
              {statusChecks.map((check) => (
                <tr key={check.id} className="border-t border-neutral-200/60 transition-colors hover:bg-background-200/40">
                  <td className="px-4 py-2.5 text-xs font-mono">
                    <Link
                      href={`/admin/actors/${encodeDidParam(check.requesterDid)}`}
                      className="text-foreground-600 hover:text-primary-700 hover:underline"
                    >
                      {check.requesterDid}
                    </Link>
                  </td>
                  <td className="px-4 py-2.5">
                    <Badge tone={statusTone(check.status)}>{check.status}</Badge>
                  </td>
                  <td className="px-4 py-2.5 font-mono text-xs text-foreground-500">
                    {check.checkedAt.toISOString()}
                  </td>
                </tr>
              ))}
              {statusChecks.length === 0 && (
                <tr>
                  <td colSpan={3} className="px-4 py-6 text-center text-foreground-500">
                    No status checks recorded yet
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
