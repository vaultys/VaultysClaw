/**
 * Regenerates conformance/wag-fixture.json: access tokens, DPoP proofs, a WAG and VaultysID
 * thumbprints made by TypeScript (packages/wag), for `sdk-go/wag` to accept or refuse **with the same
 * error code** (docs/WAG_TOKENS.md §10). packages/wag runs the same file, so neither side can drift.
 *
 * The other direction, a VaultysID proof signed by Go, is conformance/wag-proof-fixture.json, written
 * by `cd sdk-go && go test ./wag -run TestProofFixture -update`. It is about the WAG and challenge below:
 * regenerate it after this one.
 *
 * All keys are fixed throwaway test keys and grant nothing real. The clock is frozen at `nowMs`.
 *
 * Run from the repo root, after `pnpm build`:
 *
 *     pnpm tsx conformance/generate-wag-fixture.ts
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Challenger, VaultysId, crypto as vaultysCrypto } from "@vaultys/id";
import {
  HOST_CLOCK_TOLERANCE,
  HOST_GRANT_LIFETIME,
  issueAccessToken,
  issueHostGrant,
  importSigningKey,
  selectGrants,
  signDpopProof,
  signWag,
  vidThumbprint,
  WAG_CHALLENGE_SERVICE,
  type DpopKey,
} from "../packages/wag/src/index";
import { signJwt } from "../packages/wag/src/keys";
import { signCert } from "../packages/policy/src/index";

const Buf = vaultysCrypto.Buffer;
// @vaultys/id's Buffer is a browser polyfill without base64url: Node's is used for JWS parts.
const b64 = (x: Uint8Array) => Buffer.from(x).toString("base64");
const b64url = (x: Uint8Array | string) => Buffer.from(x as Uint8Array).toString("base64url");
const at = (name: string) => fileURLToPath(new URL(name, import.meta.url));

const TEST_KEY = {
  kty: "EC",
  crv: "P-256",
  x: "9eWvfWrT-DgUP4oDRU4YYgyTZ_4mNww4iNzCIomxbII",
  y: "x0XQ0XpiE5PzADMynntqAQsV_7pF8awwd_kZLKPqHd0",
  d: "bYLvrfzFXRMq4ABZdox8LyGbFGI5jcHrv0XkJbk9-G8",
};
const KID = "wag-fixture-key";
const HOLDER_SEED = Buf.alloc(32, 0x17);

const NOW = 1_800_000_000_000;
const SECOND = NOW / 1000;
const ISSUER = "https://claw.example.com";
const AUDIENCE = "https://api.example.com/payments";
const REQUEST = { method: "POST", url: "https://api.example.com/payments/new" };

async function main() {
  const { d: _private, ...publicPart } = TEST_KEY;
  const publicJwk = { ...publicPart, kid: KID, alg: "ES256", use: "sig" };
  const key = await importSigningKey({ ...TEST_KEY, kid: KID });

  const holder = (await VaultysId.machineFromEntropy(HOLDER_SEED)).toVersion(1);
  const holderV0 = (await VaultysId.machineFromEntropy(HOLDER_SEED)).toVersion(0);
  const hybrid = (await VaultysId.fromEntropy(Buf.alloc(32, 0x18), 0, "dilithium_ed25519")).toVersion(1);
  const stranger = (await VaultysId.machineFromEntropy(Buf.alloc(32, 0x19))).toVersion(1);
  const server = (await VaultysId.machineFromEntropy(Buf.alloc(32, 0x2a))).toVersion(1);
  const vid = vidThumbprint(holder);

  // ── Access tokens ──
  const common = {
    issuer: ISSUER, subject: holder.did, audience: AUDIENCE, key, assurance: "verified" as const,
    lifetimeSeconds: 60, now: NOW,
  };
  // Every optional field is set, so one Go fails to decode shows up as a wrong answer.
  const full = await issueAccessToken({
    ...common,
    jti: "token-full",
    confirmation: { vid },
    workspace: "banque-paiements",
    certificates: [
      {
        id: "cert-standing", agentDid: holder.did, capabilities: ["file_read", "paiement:preparer"],
        status: "active", issuedAt: 1_700_000_000_123, expiresAt: null,
      },
      {
        id: "cert-scoped", agentDid: holder.did, capabilities: ["file_write"], status: "active",
        issuedAt: 1_700_000_000_456, expiresAt: NOW + 3_600_000, usedCount: 2,
        scope: { resource: "file:///a", resourcePattern: "file:///srv/*", maxUses: 7, purpose: "audit" },
        resourceLimits: {
          maxTokensPerDay: 1000, maxRequestsPerHour: 120, allowedDomains: ["api.example.com"],
          srt: { filesystem: { denyRead: ["~/.ssh"] } },
        },
      },
    ],
  });
  const payload = JSON.parse(Buffer.from(full.token.split(".")[1], "base64url").toString("utf8")) as Record<string, unknown>;
  const [standing, scoped] = payload.authorization_details as Record<string, unknown>[];
  const make = (over: Record<string, unknown>, typ = "at+jwt") => signJwt({ ...payload, ...over }, typ, key);
  const [h, p, s] = full.token.split(".");
  const header = (o: Record<string, unknown>) =>
    b64url(JSON.stringify({ typ: "at+jwt", alg: "ES256", kid: KID, ...o }));
  const flipped = `${s[0] === "A" ? "B" : "A"}${s.slice(1)}`;

  const accessTokens: { name: string; token: string; expect: string; nowMs?: number }[] = [
    { name: "valid", token: full.token, expect: "ok" },
    { name: "one-element array audience", token: await make({ aud: [AUDIENCE] }), expect: "ok" },
    { name: "unknown cnf member is ignored", token: await make({ cnf: { vid, future: 1 } }), expect: "ok" },
    { name: "foreign authorization detail is skipped", token: await make({ authorization_details: [{ type: "other", x: 1 }, standing] }), expect: "ok" },
    { name: "typ with application prefix and capitals", token: await make({}, "application/AT+JWT"), expect: "ok" },
    { name: "last millisecond", token: full.token, expect: "ok", nowMs: NOW + 59_999 },
    { name: "expired to the millisecond", token: full.token, expect: "expired", nowMs: NOW + 60_000 },
    { name: "issued in the future", token: full.token, expect: "not_yet_valid", nowMs: NOW - 5_001 },
    { name: "nbf in the future", token: await make({ nbf: SECOND + 6 }), expect: "not_yet_valid" },
    { name: "not a token", token: "abc", expect: "malformed" },
    { name: "a WAG is not an access token", token: await make({}, "oauth-wag+jwt"), expect: "wrong_type" },
    { name: "alg none", token: `${header({ alg: "none" })}.${p}.`, expect: "unsupported_algorithm" },
    { name: "alg HS256", token: `${header({ alg: "HS256" })}.${p}.${s}`, expect: "unsupported_algorithm" },
    { name: "alg of another key type", token: `${header({ alg: "RS256" })}.${p}.${s}`, expect: "unsupported_algorithm" },
    { name: "critical extension", token: `${header({ crit: ["x"], x: 1 })}.${p}.${s}`, expect: "malformed" },
    { name: "unknown kid", token: `${header({ kid: "other" })}.${p}.${s}`, expect: "unknown_key" },
    { name: "no kid", token: `${header({ kid: undefined })}.${p}.${s}`, expect: "unknown_key" },
    { name: "altered signature", token: `${h}.${p}.${flipped}`, expect: "bad_signature" },
    { name: "empty signature", token: `${h}.${p}.`, expect: "bad_signature" },
    { name: "altered payload", token: `${h}.${b64url(JSON.stringify({ ...payload, sub: "x" }))}.${s}`, expect: "bad_signature" },
    { name: "another issuer", token: await make({ iss: `${ISSUER}/` }), expect: "untrusted_issuer" },
    { name: "another audience", token: await make({ aud: "https://other.example" }), expect: "wrong_audience" },
    { name: "two audiences", token: await make({ aud: [AUDIENCE, "https://other.example"] }), expect: "wrong_audience" },
    { name: "no subject", token: await make({ sub: undefined }), expect: "missing_claim" },
    { name: "claim names are case-sensitive", token: await make({ sub: undefined, SUB: "x" }), expect: "missing_claim" },
    { name: "no expiry", token: await make({ exp: undefined }), expect: "missing_claim" },
    { name: "expiry is text", token: await make({ exp: "9999999999" }), expect: "malformed" },
    { name: "no assurance", token: await make({ vaultys: undefined }), expect: "missing_claim" },
    { name: "unknown assurance", token: await make({ vaultys: { assurance: "total" } }), expect: "malformed" },
    { name: "two confirmation keys", token: await make({ cnf: { vid, jkt: "x" } }), expect: "malformed" },
    { name: "empty confirmation key", token: await make({ cnf: { vid: "" } }), expect: "malformed" },
    { name: "null confirmation", token: await make({ cnf: null }), expect: "malformed" },
    { name: "details are not a list", token: await make({ authorization_details: {} }), expect: "malformed" },
    { name: "null detail", token: await make({ authorization_details: [null] }), expect: "malformed" },
    { name: "unknown constraint", token: await make({ authorization_details: [{ ...standing, scope: { region: "eu" } }] }), expect: "malformed" },
    { name: "unknown detail field", token: await make({ authorization_details: [{ ...standing, approval: 1 }] }), expect: "malformed" },
    { name: "unknown limit", token: await make({ authorization_details: [{ ...scoped, resource_limits: { maxEuros: 1 } }] }), expect: "malformed" },
    { name: "null scope", token: await make({ authorization_details: [{ ...standing, scope: null }] }), expect: "malformed" },
    { name: "null resource", token: await make({ authorization_details: [{ ...standing, scope: { resource: null } }] }), expect: "malformed" },
    { name: "negative use limit", token: await make({ authorization_details: [{ ...standing, scope: { maxUses: -1 } }] }), expect: "malformed" },
    { name: "fractional time", token: await make({ authorization_details: [{ ...standing, issued_at_ms: 1.5 }] }), expect: "malformed" },
    { name: "missing expiry in a detail", token: await make({ authorization_details: [{ ...standing, expires_at_ms: undefined }] }), expect: "malformed" },
  ];

  // ── DPoP: the fixture key doubles as the temporary key ──
  const dpopKey = async (jwk: typeof TEST_KEY): Promise<DpopKey> => {
    const { d: _d, ...pub } = jwk;
    const canonical = JSON.stringify({ crv: pub.crv, kty: pub.kty, x: pub.x, y: pub.y });
    return {
      privateKey: (await importSigningKey({ ...jwk, kid: "x" })).privateKey as DpopKey["privateKey"],
      publicJwk: pub,
      jkt: b64url(vaultysCrypto.hash("sha256", Buf.from(canonical))),
    };
  };
  const dk = await dpopKey(TEST_KEY);
  const proof = (over: Partial<Parameters<typeof signDpopProof>[1]> = {}, k = dk) =>
    signDpopProof(k, { ...REQUEST, accessToken: full.token, now: NOW, jti: "dpop-1", ...over });
  const good = await proof();
  const dpopProofs: { name: string; proof: string; expect: string; nowMs?: number; url?: string; jkt?: string }[] = [
    { name: "valid", proof: good, expect: "ok" },
    { name: "query, case and default port do not matter", proof: good, expect: "ok", url: "HTTPS://API.example.com:443/payments/new?x=1" },
    { name: "another key", proof: good, expect: "wrong_holder", jkt: "AAAA" },
    { name: "another method", proof: await proof({ method: "GET" }), expect: "proof_mismatch" },
    { name: "another path", proof: await proof({ url: "https://api.example.com/other" }), expect: "proof_mismatch" },
    { name: "another access token", proof: await proof({ accessToken: "x" }), expect: "proof_mismatch" },
    { name: "too old", proof: good, expect: "proof_expired", nowMs: NOW + 36_000 },
    { name: "from the future", proof: good, expect: "proof_expired", nowMs: NOW - 6_000 },
    { name: "private key in the header", proof: await proof({}, { ...dk, publicJwk: TEST_KEY }), expect: "proof_invalid" },
    { name: "an access token is not a proof", proof: full.token, expect: "wrong_type" },
  ];

  // ── Host grants: a token the holder enforces on itself, sealed by the control plane ──
  const hostCertificates: Parameters<typeof issueHostGrant>[0]["certificates"] = [
    {
      id: "cert-host", agentDid: holder.did, capabilities: ["internet_access", "api_call"], status: "active",
      issuedAt: 1_700_000_000_123, expiresAt: null,
      scope: { resourcePattern: "mcp://github/*" },
      resourceLimits: { allowedDomains: ["api.example.com"], srt: { filesystem: { denyRead: ["~/.ssh"] } } },
    },
  ];
  const host = (certificates = hostCertificates, now = NOW + 123) =>
    issueHostGrant({
      controlPlane: server, subject: holder.did, key, keys: { keys: [publicJwk] }, vid, certificates, now, jti: "host-1",
    });
  const { token: hostGrant, grants: hostGrants } = await host();
  const { token: emptyGrant } = await host([]);
  const [hostToken, hostSeal] = hostGrant.split("~");
  const hostClaims = JSON.parse(Buffer.from(hostToken.split(".")[1], "base64url").toString("utf8")) as Record<string, unknown>;
  const reseal = async (token: string, over: Record<string, unknown> = {}, signer = server) =>
    `${token}~${await signCert(signer, {
      type: "host_grant", v: 1, sub: holder.did, tokenHash: b64url(vaultysCrypto.hash("sha256", Buf.from(token))),
      keys: JSON.stringify({ keys: [publicJwk] }), issuedAt: NOW + 123, ...over,
    })}`;
  const remake = (over: Record<string, unknown>) => signJwt({ ...hostClaims, ...over }, "at+jwt", key);
  const oldFormat = await signCert(server, {
    type: "capability_grant", certId: "old", agentDid: holder.did, workspaceId: null,
    grantedCapabilities: ["internet_access"], resourceLimits: null, scope: null, requestCert: "", issuedAt: NOW, expiresAt: null,
  });
  const hostGrantCases: { name: string; grant: string; expect: string; nowMs?: number }[] = [
    { name: "valid", grant: hostGrant, expect: "ok" },
    { name: "no rights at all", grant: emptyGrant, expect: "ok" },
    { name: "a host whose clock is slow", grant: hostGrant, expect: "ok", nowMs: NOW - HOST_CLOCK_TOLERANCE * 1000 },
    { name: "a host whose clock is far behind", grant: hostGrant, expect: "not_yet_valid", nowMs: NOW - (HOST_CLOCK_TOLERANCE + 6) * 1000 },
    { name: "offline for eleven months", grant: hostGrant, expect: "ok", nowMs: NOW + 334 * 86_400_000 },
    { name: "never renewed", grant: hostGrant, expect: "expired", nowMs: NOW + HOST_GRANT_LIFETIME * 1000 },
    { name: "a certificate of the previous format", grant: oldFormat, expect: "wrong_type" },
    { name: "the token without its seal", grant: hostToken, expect: "wrong_type" },
    { name: "three parts", grant: `${hostGrant}~x`, expect: "malformed" },
    { name: "empty seal", grant: `${hostToken}~`, expect: "bad_signature" },
    { name: "sealed by another control plane", grant: await reseal(hostToken, {}, stranger), expect: "bad_signature" },
    { name: "the seal of another token", grant: `${emptyGrant.split("~")[0]}~${hostSeal}`, expect: "proof_mismatch" },
    { name: "another statement as seal", grant: `${hostToken}~${oldFormat}`, expect: "wrong_type" },
    { name: "a later version of the seal", grant: await reseal(hostToken, { v: 2 }), expect: "wrong_type" },
    { name: "unreadable keys", grant: await reseal(hostToken, { keys: "{" }), expect: "malformed" },
    { name: "no key", grant: await reseal(hostToken, { keys: '{"keys":[]}' }), expect: "unknown_key" },
    { name: "token of another issuer", grant: await reseal(await remake({ iss: ISSUER })), expect: "untrusted_issuer" },
    { name: "token for a service", grant: await reseal(await remake({ aud: AUDIENCE })), expect: "wrong_audience" },
    { name: "token about another host", grant: await reseal(await remake({ sub: stranger.did })), expect: "wrong_audience" },
    { name: "altered token, sealed again", grant: await reseal(`${hostToken.slice(0, -4)}AAAA`), expect: "bad_signature" },
    { name: "unknown constraint", grant: await reseal(await remake({ authorization_details: [{ ...standing, scope: { region: "eu" } }] })), expect: "malformed" },
  ];

  // ── Ledger mapping: what each permission vector becomes on the wire ──
  const vectors = JSON.parse(readFileSync(at("./permission-vectors.json"), "utf8")) as {
    cases: { name: string; now: number; certs: Parameters<typeof selectGrants>[0] }[];
  };
  const grantDetails = Object.fromEntries(
    vectors.cases.map((c) => [c.name, selectGrants(c.certs, { assurance: "verified", now: c.now })])
  );

  // ── A WAG, and a completed exchange for the proof Go signs ──
  const wag = await signWag({
    issuer: ISSUER, subject: holder.did, audience: ISSUER, key, vid, scope: ["paiement:preparer"],
    nickname: "Agent Paiements", now: NOW, jti: "wag-1",
  });
  const a = new Challenger(holder);
  const b = new Challenger(server);
  a.createChallenge("p2p", WAG_CHALLENGE_SERVICE, 0);
  await b.update(a.getCertificate());
  await a.update(b.getCertificate());
  await b.update(a.getCertificate());
  if (!b.isComplete()) throw new Error("exchange did not complete");

  const fixture = {
    $comment: [
      "Generated by conformance/generate-wag-fixture.ts — do not hand-edit.",
      "Run by packages/wag/__tests__/conformance.test.ts and sdk-go/wag/conformance_test.go.",
      "`expect` is \"ok\" or the exact error code both sides must return.",
      "`unsupportedInGo` holders verify in TypeScript only; Go must refuse them without crashing.",
    ],
    version: 1,
    nowMs: NOW,
    issuer: ISSUER,
    audience: AUDIENCE,
    jwks: { keys: [publicJwk] },
    holderSeedHex: HOLDER_SEED.toString("hex"),
    holders: [
      { name: "ed25519", idBase64: b64(holder.id), vid, isTokenHolder: true },
      { name: "ed25519, version 0 id of the same key", idBase64: b64(holderV0.id), vid, isTokenHolder: true },
      { name: "another ed25519", idBase64: b64(stranger.id), vid: vidThumbprint(stranger), isTokenHolder: false },
      { name: "hybrid post-quantum", idBase64: b64(hybrid.id), vid: vidThumbprint(hybrid), isTokenHolder: false, unsupportedInGo: true },
    ],
    accessTokens,
    expectedToken: {
      subject: holder.did, jti: "token-full", assurance: "verified", workspace: "banque-paiements",
      issuedAt: SECOND, expiresAt: SECOND + 60, grants: full.grants,
    },
    dpop: { method: REQUEST.method, url: REQUEST.url, accessToken: full.token, jkt: dk.jkt, proofs: dpopProofs },
    host: {
      controlPlaneIdBase64: b64(server.id),
      controlPlaneDid: server.did,
      grants: hostGrantCases,
      expected: { subject: holder.did, sealedAt: NOW + 123, issuedAt: SECOND, grants: hostGrants },
    },
    grantDetails,
    wag: { token: wag, challengeBase64: b64(b.getCertificate()) },
  };
  writeFileSync(at("./wag-fixture.json"), JSON.stringify(fixture, null, 2) + "\n");
  console.log(`wrote wag-fixture.json: ${accessTokens.length} tokens, ${dpopProofs.length} DPoP proofs, ${hostGrantCases.length} host grants`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
