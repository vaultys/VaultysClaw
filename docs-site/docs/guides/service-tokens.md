---
sidebar_position: 14
title: Service tokens
description: Protect an API or an MCP server with VaultysClaw tokens, call one from an agent, and connect Kubernetes or CI jobs.
---

# Service tokens

An agent calls your API with a short-lived access token. The control plane issues
it, and it carries what the agent's certificates allow. Standard OAuth tools can
read it (RFC 9068). Configured under **Integrations → Token issuers** and **Connected
services**.

The control plane needs a public `https` URL. See [Deployment](./deployment.md).

## Protect an API or an MCP server

Under **Services**, add your service's exact URL. Note the ID and the secret,
which is shown once.

**Node** (Express, Connect or `node:http`):

```ts
import { TokenGuard } from "@vaultysclaw/sdk/protect";

const guard = new TokenGuard({
  issuer: "https://claw.example.com",
  resource: "https://api.example.com",
  introspection: {
    clientId: process.env.SERVICE_ID!,
    clientSecret: process.env.SERVICE_SECRET!,
  },
});

app.use(guard.middleware()); // who is calling
app.post("/pay", guard.middleware({ capability: "acme:payment.create" }), pay);
```

`req.auth.extra.caller` then says who is calling (`subject`, `assurance`) and
answers `can(capability, resource?)`. In a tool of the MCP TypeScript SDK, the
same object is `extra.authInfo.extra.caller`. For Next.js, Hono and others built
on `Request`, use `guard.wrap((request, caller) => …)`.

**Go**:

```go
guard, err := tokens.NewGuard(tokens.GuardOptions{
	Issuer:       "https://claw.example.com",
	Resource:     "https://api.example.com",
	ClientID:     os.Getenv("SERVICE_ID"),
	ClientSecret: os.Getenv("SERVICE_SECRET"),
})
http.Handle("/pay", guard.Require("acme:payment.create")(pay))
// in the handler: tokens.CallerFrom(r.Context())
```

Mounted at the root of your service, the middleware also publishes
`/.well-known/oauth-protected-resource`, which tells MCP clients where to get a
token.

| Option                | Meaning                                                                                                                             |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| service ID and secret | Checks each token live, so a revocation applies to the next request. Required while the trust policy's staple TTL is 0, the default |
| `requireVerified`     | Only agents that proved their VaultysID                                                                                             |
| `requestPath`         | For a proxy that rewrites paths: the path the client asked for                                                                      |

If the control plane cannot be reached, live checks answer `503`. Nothing is let
through unchecked.

A gateway can do the same without this code: it validates the tokens as JWTs
with the keys at `/.well-known/jwks.json`, or calls `/oauth/introspect`. It must
also check the DPoP proof of tokens that have `cnf.jkt`.

## Call a service from an agent

```ts
const tokens = new TokenSource(actor); // a connected ActorRuntime
await tokens.fetch(
  "https://api.example.com/invoices",
  {},
  { resource: "https://api.example.com" }
);
```

```go
source := tokens.NewSource(conn, tokens.SourceOptions{}) // a *vconn.ClientConn
client := source.Client(tokens.Request{Resource: "https://api.example.com"})
client.Get("https://api.example.com/invoices")
```

The token is renewed before it expires, and bound to a temporary key: stealing it
is not enough to use it. It is only ever sent to the resource's own host, and
redirects are not followed.

For a service protected by **another** authorization server that accepts Workload
Authorization Grants, register that server's issuer URL under **Integrations →
Connected services**, and add `authorizationServer: "https://auth.partner.example"` to the
request.

## Accept Claude's agents

Claude Managed Agents can present a Workload Authorization Grant to your MCP server's
authorization server. **Integrations → Token issuers → Connect Claude** gives the
values to enter on each side: your server's metadata, the credential to create in
Claude, and the issuer URL Claude answers with. Your control plane must be reachable at
a public `https` address.

Each agent then appears in your directory with the permissions you chose. It has not
proved a VaultysID, so permissions reserved for proven identities stay out of its
tokens.

## Kubernetes, GitHub Actions and other workloads

These already receive a signed token from their own system. They can exchange it
instead of holding a VaultysID.

1. **Integrations → Token issuers → Map a workload.** Enter the token's exact issuer and
   subject. It may stand for a new agent or an existing one.
2. Grant that agent the permissions it needs.
3. Have the system issue its token for the audience `https://claw.example.com`,
   your control plane's URL, and no other.

```ts
const tokens = new TokenSource(
  workloadGrants({
    issuer: "https://claw.example.com",
    token: () => readFile("/var/run/secrets/claw/token", "utf8"),
  })
);
```

```go
source := tokens.NewSource(&tokens.Workload{
	Issuer: "https://claw.example.com",
	Token:  func(context.Context) (string, error) { … },
}, tokens.SourceOptions{})
```

Such an agent is **vouched**: its platform names it, and nothing more is proven.
It never receives a capability marked as requiring a verified identity. Removing
the mapping stops it at once wherever tokens are checked live, and otherwise when
its token expires, five minutes at most.

:::caution
Whoever can run something under the mapped subject acts as the agent.

- **GitHub Actions:** map one branch or environment, never a subject that pull
  requests share. A repository name can be reused by someone else after a rename
  or deletion, so customize the subject to include `repository_id`.
- **Kubernetes:** dedicate a service account to the agent. If the cluster's
  issuer URL is not on the public internet, paste its public keys in the mapping,
  and update them when they change.
  :::

## Find out why a token is refused

**Integrations → Connected services → Inspect a token.** Paste an access token or a
grant: each check is shown as passed or failed, with the reason. The token is not kept,
and inspecting a grant does not use it up.
