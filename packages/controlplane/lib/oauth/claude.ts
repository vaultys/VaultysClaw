/**
 * Claude Managed Agents as a trusted platform.
 * https://platform.claude.com/docs/en/managed-agents/accept-workload-authorization-grants
 */
export const CLAUDE_ISSUER_PREFIX = "https://identity.anthropic.com/issuers/";

/**
 * What identifies one Claude organization. Its issuer URL is its own, and `tenant` repeats the id at the
 * end of it; Anthropic asks that both be checked. A workspace id narrows to that workspace's agents.
 */
export function claudeIdentity(
  issuerUrl: string,
  workspace: string
): { issuer: string; tenantClaimName: string; tenantClaimValue: string } {
  const issuer = issuerUrl.trim();
  const id = issuer.startsWith(CLAUDE_ISSUER_PREFIX)
    ? issuer.slice(CLAUDE_ISSUER_PREFIX.length)
    : "";
  if (!/^[A-Za-z0-9_-]+$/.test(id))
    throw new Error(
      `A Claude issuer URL starts with ${CLAUDE_ISSUER_PREFIX} and ends with an id. Copy it whole from the credential.`
    );
  const only = workspace.trim();
  if (only && !/^wrkspc_[A-Za-z0-9]+$/.test(only))
    throw new Error("A Claude workspace ID starts with wrkspc_");
  return only
    ? { issuer, tenantClaimName: "workspace", tenantClaimValue: only }
    : { issuer, tenantClaimName: "tenant", tenantClaimValue: id };
}
