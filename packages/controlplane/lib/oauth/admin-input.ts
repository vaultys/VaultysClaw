/** Reading the admin forms for trusted platforms and services. Errors are shown to the admin as they are. */
import type { TrustedIssuer } from "@prisma/client";
import { assertIssuerUrl, type KeySet } from "@vaultysclaw/wag";
import { parseKeySet } from "./issuer-keys";

const text = (form: FormData, name: string): string =>
  String(form.get(name) ?? "").trim();

function requireText(form: FormData, name: string, label: string): string {
  const value = text(form, name);
  if (!value) throw new Error(`${label} is required`);
  return value;
}

/** A JWK Set entered by hand, or null to read the one the issuer publishes. */
function readStaticJwks(form: FormData): KeySet | null {
  const jwks = text(form, "staticJwks");
  if (!jwks) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(jwks);
  } catch {
    throw new Error("The key set is not valid JSON");
  }
  return parseKeySet(parsed);
}

export interface IssuerSettings {
  name: string;
  staticJwks: KeySet | null;
  defaultCapabilities: string[];
  workspaceId: string | null;
  maxAgents: number;
}

export function readIssuerSettings(
  form: FormData,
  grantable: readonly string[]
): IssuerSettings {
  const maxAgents = Number(text(form, "maxAgents"));
  if (!Number.isInteger(maxAgents) || maxAgents < 1 || maxAgents > 100_000) {
    throw new Error(
      "The agent limit must be a whole number between 1 and 100000"
    );
  }
  const wanted = form.getAll("capabilities").map(String);
  return {
    name: requireText(form, "name", "Name"),
    staticJwks: readStaticJwks(form),
    defaultCapabilities: grantable.filter((c) => wanted.includes(c)),
    workspaceId: text(form, "workspaceId") || null,
    maxAgents,
  };
}

/** What identifies the platform. Fixed once saved. */
export function readIssuerIdentity(
  form: FormData,
  ownIssuer: string | null,
  existing: readonly Pick<
    TrustedIssuer,
    "issuer" | "tenantClaimName" | "tenantClaimValue"
  >[]
): { issuer: string; tenantClaimName: string; tenantClaimValue: string } {
  // Kept as typed: it is compared with `iss` character by character.
  const issuer = requireText(form, "issuer", "Issuer URL");
  assertIssuerUrl(issuer);
  if (issuer === ownIssuer)
    throw new Error(
      "This is our own issuer URL. Its agents are already known here."
    );

  const tenantClaimName = text(form, "tenantClaimName");
  const tenantClaimValue = text(form, "tenantClaimValue");
  if (Boolean(tenantClaimName) !== Boolean(tenantClaimValue)) {
    throw new Error(
      "Give both the name and the value of the customer claim, or neither"
    );
  }
  for (const other of existing) {
    if (other.issuer !== issuer) continue;
    // Two registrations that one grant could match would make that grant ambiguous, and so refused.
    if (!tenantClaimName || !other.tenantClaimName) {
      throw new Error(
        "This issuer is already registered. To register several customers of it, each needs a customer claim."
      );
    }
    if (other.tenantClaimName !== tenantClaimName) {
      throw new Error(
        `Other customers of this issuer are told apart by "${other.tenantClaimName}": use the same claim`
      );
    }
    if (other.tenantClaimValue === tenantClaimValue)
      throw new Error("This customer is already registered");
  }
  return { issuer, tenantClaimName, tenantClaimValue };
}

/** A workload to map, and the Actor it stands for: an existing one, or a new one by name. */
export function readWorkload(
  form: FormData,
  ownIssuer: string | null
): {
  issuer: string;
  subject: string;
  staticJwks: KeySet | null;
  actorDid: string | null;
  newActorName: string | null;
} {
  // Both kept as typed: they are compared with the token's claims character by character.
  const issuer = requireText(form, "issuer", "Issuer URL");
  assertIssuerUrl(issuer);
  if (issuer === ownIssuer)
    throw new Error("This is our own issuer URL. Enter the other system's.");
  const subject = requireText(form, "subject", "Subject");
  if (subject.includes("*"))
    throw new Error("The subject must be exact: wildcards are not supported");
  const actorDid = text(form, "actorDid") || null;
  const newActorName = text(form, "newActorName") || null;
  if (Boolean(actorDid) === Boolean(newActorName))
    throw new Error("Choose an existing agent, or name a new one, not both");
  return {
    issuer,
    subject,
    staticJwks: readStaticJwks(form),
    actorDid,
    newActorName,
  };
}

export function readAudience(
  form: FormData,
  own: { issuer: string; allowLoopbackHttp: boolean } | null
): {
  kind: "resource" | "authorization_server";
  name: string;
  url: string;
  introspection: boolean;
} {
  const name = requireText(form, "name", "Name");
  const kind =
    text(form, "kind") === "authorization_server"
      ? "authorization_server"
      : "resource";
  const url = requireText(form, "url", "URL");
  const loopback = { allowLoopbackHttp: own?.allowLoopbackHttp ?? false };
  if (kind === "authorization_server") {
    assertIssuerUrl(url, loopback);
  } else {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error("The URL is not valid");
    }
    // Same rule as an issuer for the scheme and host; a resource may have a query (RFC 8707 §2).
    assertIssuerUrl(parsed.origin, loopback);
    if (
      url.includes("#") ||
      parsed.username ||
      parsed.password ||
      /\s/.test(url)
    ) {
      throw new Error("The URL must have no fragment, credentials or spaces");
    }
  }
  if (url === own?.issuer)
    throw new Error("This is our own address, which is always available");
  return {
    kind,
    name,
    url,
    introspection: kind === "resource" && form.get("introspection") === "on",
  };
}
