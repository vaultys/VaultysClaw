import { describe, expect, it, vi } from "vitest";
import { generateSigningKey } from "@vaultysclaw/wag";
import { displayName, externalActorId, tenantOf } from "@/lib/oauth/admission";
import {
  readAudience,
  readIssuerIdentity,
  readIssuerSettings,
  readWorkload,
} from "@/lib/oauth/admin-input";
import { CLAUDE_ISSUER_PREFIX, claudeIdentity } from "@/lib/oauth/claude";
import { getOAuthConfig } from "@/lib/oauth/config";
import { OAuthError } from "@/lib/oauth/errors";
import { readForm, readJsonObject } from "@/lib/oauth/http";
import { narrowScope } from "@/lib/oauth/issue";
import {
  discoverKeys,
  getIssuerKeys,
  parseKeySet,
} from "@/lib/oauth/issuer-keys";
import { EventLimiter } from "@/lib/oauth/refusals";
import { tokenLifetime } from "@/lib/oauth/rights";
import { fetchPublicJson, isPublicAddress } from "@/lib/oauth/safe-fetch";
import { keyRoles, PUBLISH_AFTER_MS } from "@/lib/oauth/signing-keys";

const form = (values: Record<string, string | string[]>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values))
    for (const one of [v].flat()) f.append(k, one);
  return f;
};

describe("a Claude organization", () => {
  const issuer = `${CLAUDE_ISSUER_PREFIX}iss_abc123`;

  it("is told apart by the id in its issuer URL, or by one workspace", () => {
    expect(claudeIdentity(` ${issuer} `, "")).toEqual({
      issuer,
      tenantClaimName: "tenant",
      tenantClaimValue: "iss_abc123",
    });
    expect(claudeIdentity(issuer, "wrkspc_01Jw")).toEqual({
      issuer,
      tenantClaimName: "workspace",
      tenantClaimValue: "wrkspc_01Jw",
    });
  });

  it.each([
    "",
    CLAUDE_ISSUER_PREFIX,
    `${issuer}/`,
    `${issuer}/x`,
    "https://identity.anthropic.com.evil.example/issuers/iss_a",
    "http://identity.anthropic.com/issuers/iss_a",
  ])("is refused: %s", (url) =>
    expect(() => claudeIdentity(url, "")).toThrow(/issuer URL/)
  );

  it("is refused with something else than a workspace ID", () =>
    expect(() => claudeIdentity(issuer, "Production")).toThrow(/wrkspc_/));
});

describe("our issuer URL", () => {
  it("is APP_URL, then NEXTAUTH_URL, without a trailing slash", () => {
    expect(
      getOAuthConfig({
        APP_URL: "https://cp.example/",
        NEXTAUTH_URL: "https://x.example",
      }).issuer
    ).toBe("https://cp.example");
    expect(
      getOAuthConfig({ NEXTAUTH_URL: "https://x.example" }).tokenEndpoint
    ).toBe("https://x.example/oauth/token");
  });

  it.each([
    undefined,
    "http://cp.example",
    "http://localhost:3001",
    "https://cp.example/base",
    "https://CP.example",
    "nonsense",
  ])("is refused: %s", (APP_URL) =>
    expect(() => getOAuthConfig({ APP_URL })).toThrow(OAuthError)
  );

  it("may be a loopback address only when asked for, and nothing wider", () => {
    expect(
      getOAuthConfig({
        APP_URL: "http://localhost:3001",
        WAG_ALLOW_LOOPBACK_HTTP: "1",
      }).issuer
    ).toBe("http://localhost:3001");
    expect(() =>
      getOAuthConfig({
        APP_URL: "http://cp.example",
        WAG_ALLOW_LOOPBACK_HTTP: "1",
      })
    ).toThrow(OAuthError);
  });
});

describe("signing key roles", () => {
  const key = (kid: string, at: number) => ({ kid, activeFrom: new Date(at) });
  const T = 10_000_000_000;

  it("publishes a new key before it signs, and an old one after", () => {
    const rows = [key("a", 0), key("b", T)];
    const before = keyRoles(rows, T - 1);
    expect([before.current?.kid, before.published.map((k) => k.kid)]).toEqual([
      "a",
      ["a", "b"],
    ]);
    const after = keyRoles(rows, T);
    expect([after.current?.kid, after.published.map((k) => k.kid)]).toEqual([
      "b",
      ["a", "b"],
    ]);
    const later = keyRoles(rows, T + PUBLISH_AFTER_MS);
    expect([
      later.published.map((k) => k.kid),
      later.retired.map((k) => k.kid),
    ]).toEqual([["b"], ["a"]]);
  });

  it("has no current key when there is none", () => {
    expect(keyRoles([], T).current).toBeNull();
  });
});

describe("token lifetime from the staple TTL", () => {
  it.each([
    [6, false, 6],
    [3600, false, 300],
    [-1, false, 300],
    [0, false, null],
    [0, true, 300],
  ])("%s, live checks %s → %s", (ttl, live, expected) =>
    expect(tokenLifetime(ttl, live)).toBe(expected)
  );
});

describe("scope", () => {
  it("only narrows, and never becomes an empty list, which would mean no limit", () => {
    expect(narrowScope([], [])).toBeUndefined();
    expect(narrowScope(["a", "b"], [])).toEqual(["a", "b"]);
    expect(narrowScope([], ["a"])).toEqual(["a"]);
    expect(narrowScope(["a", "b"], ["b", "c"])).toEqual(["b"]);
    expect(() => narrowScope(["a"], ["c"])).toThrow(OAuthError);
  });
});

describe("addresses we may fetch keys from", () => {
  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "::1",
    "::",
    "fe80::1",
    "fc00::1",
    "::ffff:127.0.0.1",
    "::ffff:10.0.0.1",
    "64:ff9b::a00:1",
    "2002:a00:1::",
    "2001:db8::1",
    "x",
  ])("not %s", (a) => expect(isPublicAddress(a)).toBe(false));
  it.each(["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"])("%s", (a) =>
    expect(isPublicAddress(a)).toBe(true)
  );

  it.each([
    "http://example.com/x",
    "https://127.0.0.1/x",
    "https://[::1]/x",
    "https://[::ffff:127.0.0.1]/x",
    "https://2130706433/x",
    "https://user:pw@example.com/x",
    "file:///etc/passwd",
  ])("refuses %s without connecting", async (url) => {
    await expect(fetchPublicJson(url)).rejects.toThrow(
      /https|public|credentials/
    );
  });

  it("refuses a name that resolves to this machine", async () => {
    await expect(fetchPublicJson("https://localhost/x")).rejects.toThrow(
      /not a public address/
    );
  });
});

describe("a trusted issuer's keys", () => {
  const issuer = "https://agents.example";
  const jwks = async (kid: string) => ({
    keys: [(await generateSigningKey(kid)).publicJwk],
  });

  it("are read through metadata naming that very issuer", async () => {
    const keys = await jwks("k");
    const docs: Record<string, unknown> = {
      [`${issuer}/.well-known/openid-configuration`]: {
        issuer,
        jwks_uri: `${issuer}/keys`,
      },
      [`${issuer}/keys`]: keys,
    };
    const fetchJson = async (u: string) =>
      docs[u] ?? Promise.reject(new Error("404"));
    expect(await discoverKeys(issuer, fetchJson)).toEqual(keys);
    docs[`${issuer}/.well-known/openid-configuration`] = {
      issuer: "https://other.example",
      jwks_uri: `${issuer}/keys`,
    };
    await expect(discoverKeys(issuer, fetchJson)).rejects.toThrow(
      /another issuer/
    );
  });

  it("fall back to the RFC 8414 location, with the path at the end", async () => {
    const asked: string[] = [];
    await discoverKeys(`${issuer}/t1`, async (u) => {
      asked.push(u);
      if (u.includes("openid")) throw new Error("404");
      return u.endsWith("/keys")
        ? jwks("k")
        : { issuer: `${issuer}/t1`, jwks_uri: `${issuer}/keys` };
    });
    expect(asked[1]).toBe(
      `${issuer}/.well-known/oauth-authorization-server/t1`
    );
  });

  it("must be usable public keys", async () => {
    const { privateJwk, publicJwk } = await generateSigningKey("k");
    expect(() => parseKeySet({ keys: [privateJwk] })).toThrow(/private/);
    expect(() => parseKeySet({ keys: [publicJwk, publicJwk] })).toThrow(
      /share a kid/
    );
    expect(() => parseKeySet({ keys: [{ kty: "oct", k: "AAAA" }] })).toThrow(
      /no public/
    );
    expect(() => parseKeySet({})).toThrow();
  });

  it("are cached, looked up early for an unknown key at most every 30 s, and kept through an outage of an hour", async () => {
    const row = { issuer: "https://cached.example", staticJwks: null };
    let up = true;
    const fetchJson = vi.fn(async (u: string) => {
      if (!up) throw new Error("down");
      return u.endsWith("/keys")
        ? jwks("k")
        : { issuer: row.issuer, jwks_uri: `${row.issuer}/keys` };
    });
    const at = (now: number, unknownKey = false) =>
      getIssuerKeys(row, { now, unknownKey, fetchJson });
    const t0 = 1_000_000_000;
    await Promise.all([at(t0), at(t0), at(t0)]);
    expect(fetchJson).toHaveBeenCalledTimes(2);
    await at(t0 + 5_000, true);
    expect(fetchJson).toHaveBeenCalledTimes(2);
    await at(t0 + 31_000, true);
    expect(fetchJson).toHaveBeenCalledTimes(4);
    up = false;
    await expect(at(t0 + 31_000 + 59 * 60_000)).resolves.toBeDefined();
    await expect(at(t0 + 31_000 + 61 * 60_000)).rejects.toThrow(/unavailable/);
  });
});

describe("external agents", () => {
  it("have identifiers that cannot be made to collide", () => {
    const ids = [
      externalActorId("https://a", "", "x"),
      externalActorId("https://a", "org=1", "x"),
      externalActorId("https://a", "org=2", "x"),
      externalActorId("https://a\n", "", "x"),
      externalActorId("https://a", "", "\nx"),
      externalActorId("https://a", 'org=1","x', ""),
    ];
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids[0]).toMatch(/^urn:wag:[A-Za-z0-9_-]{43}$/);
    expect(tenantOf({ tenantClaimName: "org", tenantClaimValue: "1" })).toBe(
      "org=1"
    );
  });

  it("have names made safe to show", () => {
    expect(displayName("Bot\u202Egnp.exe\u0000", "s")).toBe("Bot gnp.exe");
    expect([...displayName("é".repeat(200), "s")]).toHaveLength(64);
    expect(displayName("\u200B", "")).toBe("Unnamed");
    expect(displayName(undefined, "agent_1")).toBe("agent_1");
  });
});

describe("refusal events", () => {
  it("are grouped and bounded", () => {
    const limiter = new EventLimiter(1000, 2);
    expect([
      limiter.allow("a", 0),
      limiter.allow("a", 1),
      limiter.allow("b", 2),
      limiter.allow("c", 3),
    ]).toEqual([true, false, true, false]);
    expect(limiter.allow("a", 1000)).toBe(true);
  });
});

describe("admin forms", () => {
  const own = { issuer: "https://cp.example", allowLoopbackHttp: false };
  const saved = [
    {
      issuer: "https://a.example",
      tenantClaimName: "org",
      tenantClaimValue: "1",
    },
  ];
  const identity = (v: Record<string, string>) =>
    readIssuerIdentity(form(v), own.issuer, saved);

  it("accept another customer of an issuer, but nothing ambiguous", () => {
    expect(
      identity({
        issuer: "https://a.example",
        tenantClaimName: "org",
        tenantClaimValue: "2",
      }).tenantClaimValue
    ).toBe("2");
    expect(() => identity({ issuer: "https://a.example" })).toThrow(
      /already registered/
    );
    expect(() =>
      identity({
        issuer: "https://a.example",
        tenantClaimName: "org",
        tenantClaimValue: "1",
      })
    ).toThrow(/already registered/);
    expect(() =>
      identity({
        issuer: "https://a.example",
        tenantClaimName: "team",
        tenantClaimValue: "9",
      })
    ).toThrow(/same claim/);
    expect(() =>
      identity({ issuer: "https://b.example", tenantClaimName: "org" })
    ).toThrow(/both/);
    expect(() => identity({ issuer: own.issuer })).toThrow(/our own/);
    expect(() => identity({ issuer: "http://b.example" })).toThrow();
  });

  it("keep only capabilities that can be granted", () => {
    const base = {
      name: "A",
      maxAgents: "5",
      capabilities: ["api_call", "admin_console_access"],
    };
    expect(
      readIssuerSettings(form(base), ["api_call", "file_read"])
        .defaultCapabilities
    ).toEqual(["api_call"]);
    expect(() =>
      readIssuerSettings(form({ ...base, maxAgents: "0" }), [])
    ).toThrow(/limit/);
    expect(() =>
      readIssuerSettings(form({ ...base, staticJwks: "{" }), [])
    ).toThrow(/JSON/);
  });

  it("map an exact workload to one agent, existing or new", () => {
    const read = (v: Record<string, string>) =>
      readWorkload(
        form({ issuer: "https://ci.example", subject: "repo:a/b:x", ...v }),
        own.issuer
      );
    expect(read({ newActorName: "Job" })).toMatchObject({
      actorDid: null,
      newActorName: "Job",
    });
    expect(() => read({})).toThrow(/not both/);
    expect(() => read({ newActorName: "Job", actorDid: "did:x" })).toThrow(
      /not both/
    );
    expect(() => read({ newActorName: "J", subject: "repo:a/*" })).toThrow(
      /exact/
    );
    expect(() => read({ newActorName: "J", issuer: own.issuer })).toThrow(
      /our own/
    );
  });

  it("check a service's URL", () => {
    const read = (url: string, extra = {}) =>
      readAudience(form({ name: "S", url, ...extra }), own);
    expect(
      read("https://api.example/v1?x=1", { introspection: "on" })
    ).toMatchObject({ kind: "resource", introspection: true });
    expect(
      read("https://as.example", {
        kind: "authorization_server",
        introspection: "on",
      }).introspection
    ).toBe(false);
    for (const bad of [
      "http://api.example",
      "https://api.example/#x",
      "https://u:p@api.example",
      "https://cp.example",
      "nope",
    ]) {
      expect(() => read(bad), bad).toThrow();
    }
  });
});

describe("request bodies", () => {
  const FORM = "application/x-www-form-urlencoded";
  const req = (body: string, type: string) =>
    new Request("https://cp.example/", {
      method: "POST",
      body,
      headers: { "content-type": type },
    });

  it("treat a repeated parameter as an error and an empty one as absent", async () => {
    expect([
      ...(await readForm(req("a=1&b=", `${FORM}; charset=utf-8`))),
    ]).toEqual([["a", "1"]]);
    await expect(readForm(req("a=1&a=2", FORM))).rejects.toThrow(/Repeated/);
  });

  it("are refused with the wrong type, or too large", async () => {
    await expect(readForm(req("{}", "application/json"))).rejects.toThrow(
      /must be/
    );
    // text/plain is what another site could send with a visitor's cookies.
    await expect(readJsonObject(req("{}", "text/plain"))).rejects.toThrow(
      /must be/
    );
    await expect(readJsonObject(req("[]", "application/json"))).rejects.toThrow(
      /object/
    );
    await expect(
      readForm(req("a=" + "x".repeat(200_000), FORM))
    ).rejects.toThrow(/too large/);
  });
});
