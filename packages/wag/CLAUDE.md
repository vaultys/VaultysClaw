# packages/wag

Workload Authorization Grants (WAG) and access tokens, bound to a VaultysID. Pure: no I/O, no database,
the clock is a parameter. Import via `@vaultysclaw/wag`. Design:
[`docs/WAG_TOKENS.md`](../../docs/WAG_TOKENS.md). The Go half is `sdk-go/wag`.

## What lives here

| File | What |
|---|---|
| `src/grant.ts` | `signWag` for our agents, `verifyWag` for any trusted issuer |
| `src/workload.ts` | `verifyWorkloadToken`: the OIDC token of another system, for token exchange |
| `src/proof.ts` | `signVaultysIdProof`, and `resolveAssurance`: `vouched`, `verified`, or refused |
| `src/access-token.ts` | `issueAccessToken`, `verifyAccessToken`, `assertVidHolder` |
| `src/host-grant.ts` | `issueHostGrant`, `verifyHostGrant`: a host's own rights, sealed by the control plane's VaultysID |
| `src/ledger.ts` | certificates → `authorization_details` → certificates, and the plain OAuth `scope` |
| `src/dpop.ts` | DPoP proofs for HTTP |
| `src/vid.ts` | the `cnf.vid` thumbprint |
| `src/keys.ts` | key sets, and the only place a JWS is verified |
| `src/errors.ts` | `WagErrorCode`, shared with Go |

## What the caller must do

- **Refuse a `jti` already accepted**, per registration, after `verifyWag`. It needs storage.
- **Call `resolveAssurance` after `verifyWag`.** Without it a stolen grant is as good as a real one.
  `proof.holder` must come from the exchange you completed, never from the request.
- **Pass effective certificates to `issueAccessToken`** (`resolveCertStatus`), not raw ledger rows:
  this package knows nothing of kill switches.
- **Stamp `issueHostGrant`'s `now` before reading the ledger**, or a push that knows less may replace one that
  knows more. Pass it one certificate, the newest effective one.
- **Check possession after `verifyAccessToken`**, with `assertVidHolder` or `verifyDpopProof`.

## Design rules

- **`resolvePermission` stays the only decision function.** This package carries certificates to it.
- **A grant with `cnf.vid` and no proof is refused, never downgraded.**
- **Never use a key found in a token**, except in a DPoP proof, where its thumbprint is checked.
- **Adding a field to `CertScope`, `ResourceLimits` or `GrantDetail`** means adding it to the shapes in
  `src/ledger.ts` **and** to `sdk-go/wag/token.go`, and updating verifiers before issuers. Unknown fields
  refuse the whole token on purpose.
- Everything specific to the draft revision stays in this package.

## Fixtures

```bash
pnpm build
pnpm tsx conformance/generate-wag-fixture.ts
(cd sdk-go && go test ./wag -run TestProofFixture -update)   # after it: the proof covers that WAG
pnpm --filter @vaultysclaw/wag test && (cd sdk-go && go test ./wag)
```

ES256 signatures and challenges are random, so regenerating always changes the bytes. Do it only when the
format changes.
