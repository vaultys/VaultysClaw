package tokens

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/vaultys/VaultysClaw/sdk-go/authz"
	"github.com/vaultys/VaultysClaw/sdk-go/wag"
)

// Keys are read again after four minutes and never used past five, the longest a
// token lives anyway.
const (
	keysRenew = 4 * time.Minute
	keysMax   = 5 * time.Minute
	keysRetry = 5 * time.Second
	// proofMemory is twice the window of a DPoP proof, which may be dated
	// slightly ahead of our clock.
	proofMemory = time.Minute
)

// GuardOptions configures a Guard.
type GuardOptions struct {
	// Issuer is the control plane's public URL, which issues the tokens.
	Issuer string
	// Resource is this service's URL, exactly as registered under Integrations →
	// Tokens → Services.
	Resource string
	// ClientID and ClientSecret, shown once when the service is registered, make
	// the guard check each token live with the control plane, so a revocation
	// applies at once. Required when the trust policy sets the staple TTL to 0.
	ClientID, ClientSecret string
	// RequireVerified accepts only agents that proved their VaultysID.
	RequireVerified bool
	// RequestPath gives the path and query the client asked for, when a proxy in
	// front of this service rewrites them. The origin is always the resource's:
	// what a request says about its own host is not to be trusted.
	RequestPath func(*http.Request) string

	HTTPClient        *http.Client
	AllowLoopbackHTTP bool // http://localhost, for a local stack only
}

// Caller is who sent a request, and what its certificates allow.
type Caller struct{ Token *wag.AccessToken }

// Check decides whether a certificate allows an action. As everywhere,
// ResourceLimits such as request budgets are the caller's to apply.
func (c *Caller) Check(action authz.RequestedAction) authz.Decision {
	return authz.Resolve(action, c.Token.Certificates, time.Now().UnixMilli())
}

// Can reports whether the caller holds a capability without needing it on any
// particular resource. A certificate limited to some resources does not count.
func (c *Caller) Can(capability string) bool {
	return c.Check(authz.RequestedAction{Capability: authz.Capability(capability)}).Allowed
}

// CanOn is Can for one resource.
func (c *Caller) CanOn(capability, resource string) bool {
	return c.Check(authz.RequestedAction{Capability: authz.Capability(capability), Resource: &resource}).Allowed
}

type callerKey struct{}

type checked struct {
	caller *Caller
	by     *Guard
}

// CallerFrom returns the caller a Guard put in a request's context, or nil.
func CallerFrom(ctx context.Context) *Caller {
	c, _ := ctx.Value(callerKey{}).(checked)
	return c.caller
}

// Refused is why a request was turned away, with the answer to send.
type Refused struct {
	Status    int
	Code      string
	Message   string
	challenge string
}

func (r *Refused) Error() string { return fmt.Sprintf("tokens: %s: %s", r.Code, r.Message) }

// Write sends the refusal.
func (r *Refused) Write(w http.ResponseWriter) {
	if r.challenge != "" {
		w.Header().Set("WWW-Authenticate", r.challenge)
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, r.Status, map[string]string{"error": r.Code, "error_description": r.Message})
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

// Guard protects an API or an MCP server with the control plane's access tokens.
// Safe for concurrent use.
type Guard struct {
	opts         GuardOptions
	remote       remote
	origin       string
	metadataPath string
	metadataURL  string
	now          func() time.Time

	mu          sync.Mutex
	server      *authorizationServer
	keys        *wag.KeySet
	keysReadAt  time.Time
	keysTriedAt time.Time
	keysPending chan struct{}

	proofs    map[[32]byte]time.Time
	proofsDue time.Time
}

// NewGuard checks the options. It does not contact the control plane yet.
func NewGuard(opts GuardOptions) (*Guard, error) {
	r := newRemote(opts.HTTPClient, opts.AllowLoopbackHTTP)
	if _, err := r.checkURL(opts.Issuer); err != nil {
		return nil, err
	}
	u, err := r.checkURL(opts.Resource)
	if err != nil {
		return nil, err
	}
	if (opts.ClientID == "") != (opts.ClientSecret == "") {
		return nil, errors.New("tokens: give both ClientID and ClientSecret, or neither")
	}
	g := &Guard{opts: opts, remote: r, origin: u.Scheme + "://" + u.Host, now: time.Now, proofs: map[[32]byte]time.Time{}}
	// RFC 9728 §3.1: between the host and the path.
	g.metadataPath = "/.well-known/oauth-protected-resource"
	if p := u.EscapedPath(); p != "/" {
		g.metadataPath += p
	}
	g.metadataURL = g.origin + g.metadataPath
	if u.RawQuery != "" {
		g.metadataURL += "?" + u.RawQuery
	}
	return g, nil
}

// Metadata is the protected resource metadata (RFC 9728), from which an MCP
// client learns where to get a token.
func (g *Guard) Metadata() map[string]any {
	return map[string]any{
		"resource":                          g.opts.Resource,
		"authorization_servers":             []string{g.opts.Issuer},
		"bearer_methods_supported":          []string{"header"},
		"dpop_signing_alg_values_supported": []string{"ES256"},
	}
}

// Require returns middleware that lets a request through if its caller holds the
// capability without a limit to certain resources. Use RequireAction to name the
// resource, which a limited certificate needs.
func (g *Guard) Require(capability string) func(http.Handler) http.Handler {
	return g.RequireAction(func(*http.Request) authz.RequestedAction {
		return authz.RequestedAction{Capability: authz.Capability(capability)}
	})
}

// RequireAction is Require for an action that depends on the request. A nil
// function only authenticates; the handler then decides with CallerFrom.
//
// Mounted at the root, the middleware also serves the resource metadata.
func (g *Guard) RequireAction(action func(*http.Request) authz.RequestedAction) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			path, _, _ := strings.Cut(g.requestPath(r), "?")
			if path == g.metadataPath && (r.Method == http.MethodGet || r.Method == http.MethodHead) {
				w.Header().Set("Access-Control-Allow-Origin", "*")
				writeJSON(w, http.StatusOK, g.Metadata())
				return
			}
			var caller *Caller
			var err error
			// A second middleware on the way to one handler: checking again would take
			// the request's own proof for a replay.
			if c, ok := r.Context().Value(callerKey{}).(checked); ok && c.by == g {
				caller = c.caller
			} else {
				caller, err = g.Authenticate(r)
			}
			if err == nil && action != nil {
				err = g.Authorize(caller, action(r))
			}
			if err != nil {
				var refused *Refused
				if !errors.As(err, &refused) {
					refused = &Refused{Status: http.StatusInternalServerError, Code: "server_error", Message: "Internal error"}
				}
				refused.Write(w)
				return
			}
			next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), callerKey{}, checked{caller, g})))
		})
	}
}

// Authorize returns a *Refused unless the caller may do this.
func (g *Guard) Authorize(c *Caller, action authz.RequestedAction) error {
	if c.Check(action).Allowed {
		return nil
	}
	message := "This needs the capability " + string(action.Capability)
	if action.Resource != nil {
		message += " on this resource"
	}
	scheme := "Bearer"
	if c.Token.Confirmation.JKT != "" {
		scheme = "DPoP"
	}
	return g.refuse(http.StatusForbidden, "insufficient_scope", message, scheme, string(action.Capability))
}

func (g *Guard) requestPath(r *http.Request) string {
	if g.opts.RequestPath != nil {
		return g.opts.RequestPath(r)
	}
	// Not r.URL, which http.StripPrefix rewrites.
	if strings.HasPrefix(r.RequestURI, "/") {
		return r.RequestURI
	}
	return r.URL.RequestURI()
}

var credentials = regexp.MustCompile(`(?i)^(Bearer|DPoP) +([^\s,]+)$`)

// Authenticate checks the credentials of one request. A refusal is a *Refused.
func (g *Guard) Authenticate(r *http.Request) (*Caller, error) {
	parts := credentials.FindStringSubmatch(strings.Join(r.Header.Values("Authorization"), ","))
	if parts == nil {
		return nil, g.refuse(http.StatusUnauthorized, "invalid_token", "An access token is required", "", "")
	}
	raw, scheme := parts[2], "Bearer"
	if strings.EqualFold(parts[1], "DPoP") {
		scheme = "DPoP"
	}
	invalid := func(message, scheme string) error {
		return g.refuse(http.StatusUnauthorized, "invalid_token", message, scheme, "")
	}
	token, err := g.verify(r.Context(), raw)
	if err != nil {
		return nil, asRefusal(err, func(m string) error { return invalid(m, scheme) })
	}
	bound := token.Confirmation.JKT != ""
	switch {
	case token.Confirmation.VID != "":
		return nil, invalid("This token is bound to a VaultysID, which HTTP cannot prove. Request one bound to a DPoP key.", "DPoP")
	// A stolen token must not work by claiming to need no proof, nor may a proof
	// be sent for nothing.
	case bound && scheme != "DPoP":
		return nil, invalid("This token must be sent as DPoP", "DPoP")
	case !bound && scheme == "DPoP":
		return nil, invalid("This token must be sent as Bearer", "Bearer")
	case bound:
		if err := g.checkProof(r, raw, token.Confirmation.JKT); err != nil {
			return nil, err
		}
	}
	if g.opts.RequireVerified && token.Assurance != wag.Verified {
		return nil, g.refuse(http.StatusForbidden, "insufficient_scope",
			"This service only accepts agents that prove their VaultysID", scheme, "")
	}
	if g.opts.ClientID != "" {
		active, err := g.isActive(r.Context(), raw)
		if err != nil {
			return nil, unavailable("The token could not be checked")
		}
		if !active {
			return nil, invalid("This token is no longer valid", scheme)
		}
	}
	return &Caller{Token: token}, nil
}

// asRefusal turns a wag error into an answer to the client, and leaves others.
func asRefusal(err error, refuse func(string) error) error {
	var e *wag.Error
	if errors.As(err, &e) {
		return refuse(e.Message)
	}
	return err
}

var unsafeInQuotes = regexp.MustCompile(`[^\x20-\x7e]|["\\]`)

// refuse builds the answer. scheme is the one the client used or should use, ""
// when it sent nothing.
func (g *Guard) refuse(status int, code, message, scheme, scope string) *Refused {
	quote := func(v string) string { return `"` + unsafeInQuotes.ReplaceAllString(v, " ") + `"` }
	var details []string
	if scheme != "" {
		details = append(details, "error="+quote(code), "error_description="+quote(message))
	}
	if scope != "" {
		details = append(details, "scope="+quote(scope))
	}
	details = append(details, "resource_metadata="+quote(g.metadataURL))
	challenge := "Bearer " + strings.Join(details, ", ")
	switch scheme {
	case "DPoP":
		challenge = `DPoP algs="ES256", ` + strings.Join(details, ", ")
	case "":
		challenge += `, DPoP algs="ES256"`
	}
	return &Refused{Status: status, Code: code, Message: message, challenge: challenge}
}

// unavailable is our fault or the control plane's, not the client's: it may try
// again with the same token.
func unavailable(message string) *Refused {
	return &Refused{Status: http.StatusServiceUnavailable, Code: "temporarily_unavailable", Message: message}
}

func (g *Guard) verify(ctx context.Context, raw string) (*wag.AccessToken, error) {
	attempt := func(unknownKey bool) (*wag.AccessToken, error) {
		keys, err := g.currentKeys(ctx, unknownKey)
		if err != nil {
			return nil, err
		}
		return wag.VerifyAccessToken(raw, wag.VerifyOptions{
			Keys: keys, Issuer: g.opts.Issuer, Audience: g.opts.Resource, Now: g.now(),
		})
	}
	token, err := attempt(false)
	if wag.CodeOf(err) == wag.UnknownKey {
		// The control plane may have replaced its keys since we last read them.
		return attempt(true)
	}
	return token, err
}

func (g *Guard) checkProof(r *http.Request, raw, jkt string) error {
	invalid := func(message string) error {
		return g.refuse(http.StatusUnauthorized, "invalid_dpop_proof", message, "DPoP", "")
	}
	proof := strings.Join(r.Header.Values("DPoP"), ",")
	if proof == "" {
		return invalid("This token needs a DPoP proof with each request")
	}
	now := g.now()
	jti, err := wag.VerifyDPoP(proof, wag.DPoPRequest{
		Method: r.Method, URL: g.origin + g.requestPath(r), AccessToken: raw, JKT: jkt, Now: now,
	})
	if err != nil {
		return asRefusal(err, invalid)
	}
	// Single use, as far as one process can tell. Hashed so that a long jti costs
	// no more than a short one.
	id := sha256.Sum256([]byte(jkt + "." + jti))
	g.mu.Lock()
	defer g.mu.Unlock()
	if now.After(g.proofsDue) {
		for seen, until := range g.proofs {
			if now.After(until) {
				delete(g.proofs, seen)
			}
		}
		g.proofsDue = now.Add(proofMemory / 2)
	}
	if until, seen := g.proofs[id]; seen && !now.After(until) {
		return invalid("This DPoP proof was already used")
	}
	g.proofs[id] = now.Add(proofMemory)
	return nil
}

func (g *Guard) authorizationServer(ctx context.Context) (*authorizationServer, error) {
	g.mu.Lock()
	found := g.server
	g.mu.Unlock()
	if found != nil {
		return found, nil
	}
	found, err := g.remote.discover(ctx, g.opts.Issuer)
	if err != nil {
		return nil, err
	}
	g.mu.Lock()
	g.server = found
	g.mu.Unlock()
	return found, nil
}

func (g *Guard) isActive(ctx context.Context, raw string) (bool, error) {
	server, err := g.authorizationServer(ctx)
	if err != nil {
		return false, err
	}
	req := http.Request{Header: http.Header{}}
	req.SetBasicAuth(g.opts.ClientID, g.opts.ClientSecret)
	status, body, err := g.remote.postForm(ctx, server.IntrospectionEndpoint, url.Values{"token": {raw}}, req.Header)
	if err != nil {
		return false, err
	}
	var answer struct {
		Active bool `json:"active"`
	}
	if status != http.StatusOK {
		return false, fmt.Errorf("tokens: introspection answered %d", status)
	}
	err = json.Unmarshal(body, &answer)
	return answer.Active, err
}

// currentKeys returns the control plane's keys. unknownKey asks to look again
// early, because a token names a key they lack.
func (g *Guard) currentKeys(ctx context.Context, unknownKey bool) (*wag.KeySet, error) {
	g.mu.Lock()
	now := g.now()
	age := now.Sub(g.keysReadAt)
	if g.keys == nil {
		age = keysMax
	}
	if (unknownKey || age >= keysRenew) && g.keysPending == nil && now.Sub(g.keysTriedAt) >= keysRetry {
		g.keysTriedAt = now
		g.keysPending = make(chan struct{})
		// Not tied to this request's cancellation: others may be waiting for it too.
		go g.readKeys(context.WithoutCancel(ctx), now, g.keysPending)
	}
	pending := g.keysPending
	g.mu.Unlock()

	if pending != nil && (unknownKey || age >= keysMax) {
		select {
		case <-pending:
		case <-ctx.Done():
		}
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.keys != nil && g.now().Sub(g.keysReadAt) < keysMax {
		return g.keys, nil
	}
	return nil, unavailable("The keys that sign tokens could not be read")
}

func (g *Guard) readKeys(ctx context.Context, startedAt time.Time, done chan struct{}) {
	keys, err := func() (*wag.KeySet, error) {
		server, err := g.authorizationServer(ctx)
		if err != nil {
			return nil, err
		}
		status, raw, err := g.remote.do(ctx, http.MethodGet, server.JWKSURI, nil, "")
		if err != nil {
			return nil, err
		}
		if status != http.StatusOK {
			return nil, fmt.Errorf("tokens: %s answered %d", server.JWKSURI, status)
		}
		return wag.ParseKeySet(raw)
	}()
	g.mu.Lock()
	defer g.mu.Unlock()
	if err == nil {
		g.keys, g.keysReadAt = keys, startedAt
	}
	g.keysPending = nil
	close(done)
}
