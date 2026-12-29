package tokens

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/vaultys/vaultysid/go/pkg/challenger"
	"github.com/vaultys/vaultysid/go/pkg/vaultysid"

	"github.com/vaultys/VaultysClaw/sdk-go/wag"
)

const (
	grantTypeJWTBearer     = "urn:ietf:params:oauth:grant-type:jwt-bearer"
	grantTypeTokenExchange = "urn:ietf:params:oauth:grant-type:token-exchange"
	tokenTypeJWT           = "urn:ietf:params:oauth:token-type:jwt"
	tokenTypeWAG           = "urn:ietf:params:oauth:token-type:wag"
	challengeService       = "wag"
)

// Response is a token response (RFC 6749 §5.1).
type Response struct {
	AccessToken string `json:"access_token"`
	TokenType   string `json:"token_type"`
	ExpiresIn   int64  `json:"expires_in"`
	Scope       string `json:"scope"`
}

// RequestError is a refusal by an authorization server. Code is an OAuth error
// code.
type RequestError struct{ Code, Description string }

func (e *RequestError) Error() string {
	return fmt.Sprintf("tokens: refused (%s): %s", e.Code, e.Description)
}

// Grants is where grants come from: a *vconn.ClientConn, or Workload.
//
// It may also implement `ProofIdentity() *vaultysid.VaultysID`, the key a server
// that knows VaultysID asks a proof of, and `RequestAccessToken(ctx, resource,
// scope, jkt string) (*Response, error)`, a shorter way to its own control
// plane's tokens than HTTP.
type Grants interface {
	RequestGrant(ctx context.Context, audience, scope string) (string, error)
}

type directGrants interface {
	RequestAccessToken(ctx context.Context, resource, scope, jkt string) (*Response, error)
}

type provenGrants interface{ ProofIdentity() *vaultysid.VaultysID }

// Workload gets grants for a program that already receives a token from its own
// system, such as a Kubernetes service account or a GitHub Actions job. An admin
// must have mapped that identity to an Actor.
type Workload struct {
	// Issuer is the control plane's public URL.
	Issuer string
	// Token returns the system's token, requested for the audience Issuer. It is
	// called for each grant, so read it anew: platforms replace it regularly.
	Token func(ctx context.Context) (string, error)

	HTTPClient        *http.Client
	AllowLoopbackHTTP bool // http://localhost, for a local stack only
}

// RequestGrant implements Grants with a token exchange (RFC 8693).
func (w *Workload) RequestGrant(ctx context.Context, audience, scope string) (string, error) {
	r := newRemote(w.HTTPClient, w.AllowLoopbackHTTP)
	server, err := r.discover(ctx, w.Issuer)
	if err != nil {
		return "", err
	}
	token, err := w.Token(ctx)
	if err != nil {
		return "", err
	}
	answer, err := r.token(ctx, server, map[string]string{
		"grant_type":           grantTypeTokenExchange,
		"subject_token":        strings.TrimSpace(token),
		"subject_token_type":   tokenTypeJWT,
		"requested_token_type": tokenTypeWAG,
		"audience":             audience,
		"scope":                scope,
	})
	if err != nil {
		return "", err
	}
	return answer.AccessToken, nil
}

// Request says which token is wanted.
type Request struct {
	// Resource is the service's URL exactly as its authorization server knows it.
	Resource string
	// Scope is space-separated capabilities. It can only narrow.
	Scope string
	// AuthorizationServer is the issuer URL of the server protecting the service.
	// Empty for one that trusts your own control plane.
	AuthorizationServer string
	// BindToVaultysID asks for a token usable in signed peer messages. The
	// default is one bound to a temporary DPoP key, for HTTP.
	BindToVaultysID bool
}

// Token is a token in hand.
type Token struct {
	Value     string
	Type      string // "Bearer", "DPoP" or "VaultysID"
	Scope     string
	ExpiresAt time.Time
}

// SourceOptions tunes a Source. The zero value suits production.
type SourceOptions struct {
	// PinnedServers gives the VaultysID of authorization servers by issuer URL.
	// Others are taken from their metadata.
	PinnedServers     map[string]string
	HTTPClient        *http.Client
	AllowLoopbackHTTP bool // http://localhost, for a local stack only
}

// Source keeps access tokens for calling services: obtained when first needed,
// renewed before they expire, proven on each request. Safe for concurrent use.
type Source struct {
	grants Grants
	opts   SourceOptions
	remote remote
	now    func() time.Time

	mu      sync.Mutex
	key     *wag.DPoPKey
	servers map[string]*authorizationServer
	entries map[Request]*entry
}

type entry struct {
	token               *Token
	renewAt, usableTill time.Time
	pending             *renewal
}

type renewal struct {
	done  chan struct{}
	token *Token
	err   error
}

func NewSource(grants Grants, opts SourceOptions) *Source {
	return &Source{
		grants: grants, opts: opts, remote: newRemote(opts.HTTPClient, opts.AllowLoopbackHTTP), now: time.Now,
		servers: map[string]*authorizationServer{}, entries: map[Request]*entry{},
	}
}

// Token returns a token valid now. A refusal is a *RequestError.
func (s *Source) Token(ctx context.Context, req Request) (*Token, error) {
	s.mu.Lock()
	e := s.entries[req]
	if e == nil {
		e = &entry{}
		s.entries[req] = e
	}
	now := s.now()
	usable := e.token != nil && now.Before(e.usableTill)
	if usable && now.Before(e.renewAt) {
		defer s.mu.Unlock()
		return e.token, nil
	}
	if e.pending == nil {
		e.pending = &renewal{done: make(chan struct{})}
		// Not tied to this caller's cancellation: others may be waiting for it too.
		go s.renew(context.WithoutCancel(ctx), e, e.pending, req)
	}
	current, pending := e.token, e.pending
	s.mu.Unlock()
	if usable {
		return current, nil
	}
	select {
	case <-pending.done:
		return pending.token, pending.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// Forget drops a token before its time, for instance once a service refused it.
func (s *Source) Forget(req Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.entries, req)
}

func (s *Source) renew(ctx context.Context, e *entry, r *renewal, req Request) {
	ctx, cancel := context.WithTimeout(ctx, 3*requestTimeout)
	defer cancel()
	asked := s.now()
	r.token, r.err = s.fetchToken(ctx, req, asked)

	s.mu.Lock()
	defer s.mu.Unlock()
	if r.err != nil {
		// While the current token still serves, do not ask again on every call.
		e.renewAt = s.now().Add(time.Second)
	} else {
		lifetime := r.token.ExpiresAt.Sub(asked)
		// Token times are whole seconds, so the server's own end may come up to a
		// second before ours.
		usable := lifetime - max(time.Second, lifetime/10)
		e.token, e.usableTill, e.renewAt = r.token, asked.Add(usable), asked.Add(usable*7/10)
	}
	e.pending = nil
	close(r.done)
}

func (s *Source) fetchToken(ctx context.Context, req Request, asked time.Time) (*Token, error) {
	answer, err := s.obtain(ctx, req)
	if err != nil {
		return nil, err
	}
	for _, known := range []string{"Bearer", "DPoP", "VaultysID"} {
		if strings.EqualFold(answer.TokenType, known) {
			return &Token{
				Value: answer.AccessToken, Type: known, Scope: answer.Scope,
				ExpiresAt: asked.Add(time.Duration(max(0, answer.ExpiresIn)) * time.Second),
			}, nil
		}
	}
	// RFC 6749 §7.1: never use a token of a type we do not understand.
	return nil, fmt.Errorf("tokens: unknown token type %q", answer.TokenType)
}

func (s *Source) obtain(ctx context.Context, req Request) (*Response, error) {
	jkt := ""
	if !req.BindToVaultysID {
		key, err := s.dpopKey()
		if err != nil {
			return nil, err
		}
		jkt = key.Thumbprint()
	}
	issuer, own := req.AuthorizationServer, ""
	if w, ok := s.grants.(*Workload); ok {
		own = w.Issuer
	}
	if issuer == "" {
		if direct, ok := s.grants.(directGrants); ok {
			return direct.RequestAccessToken(ctx, req.Resource, req.Scope, jkt)
		}
		if issuer = own; issuer == "" {
			return nil, errors.New("tokens: name the AuthorizationServer of this service")
		}
	}

	server, err := s.server(ctx, issuer)
	if err != nil {
		return nil, err
	}
	audience := issuer
	if issuer == own {
		audience = "" // the default, which needs no registration
	}
	assertion, err := s.grants.RequestGrant(ctx, audience, req.Scope)
	if err != nil {
		return nil, err
	}
	form := map[string]string{
		"grant_type": grantTypeJWTBearer, "assertion": assertion, "resource": req.Resource, "scope": req.Scope,
	}
	if proven, ok := s.grants.(provenGrants); ok && server.ChallengeEndpoint != "" {
		_, vid, err := wag.ReadOwnGrant(assertion)
		if err != nil {
			return nil, err
		}
		if vid != "" {
			if err := s.prove(ctx, server, proven.ProofIdentity(), assertion, jkt, form); err != nil {
				return nil, err
			}
		}
	}
	return s.remote.token(ctx, server, form)
}

func (s *Source) dpopKey() (*wag.DPoPKey, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.key == nil {
		key, err := wag.GenerateDPoPKey()
		if err != nil {
			return nil, err
		}
		s.key = key
	}
	return s.key, nil
}

func (s *Source) server(ctx context.Context, issuer string) (*authorizationServer, error) {
	s.mu.Lock()
	found := s.servers[issuer]
	s.mu.Unlock()
	if found != nil {
		return found, nil
	}
	found, err := s.remote.discover(ctx, issuer)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	s.servers[issuer] = found
	s.mu.Unlock()
	return found, nil
}

// prove runs the VaultysID exchange over HTTP (docs/WAG_TOKENS.md §5.1) and adds
// its result to the token request.
func (s *Source) prove(ctx context.Context, server *authorizationServer, holder *vaultysid.VaultysID, assertion, jkt string, form map[string]string) error {
	c := challenger.NewChallenger(holder, &challenger.ChallengerOptions{
		Version: challenger.ProtocolV1, TimeWindow: time.Minute,
	})
	opening, err := c.Init("p2p", challengeService)
	if err != nil {
		return err
	}
	raw, err := challenger.Serialize(opening)
	if err != nil {
		return err
	}
	body, _ := json.Marshal(map[string]string{"challenge": base64.RawURLEncoding.EncodeToString(raw)})
	status, answer, err := s.remote.do(ctx, http.MethodPost, server.ChallengeEndpoint,
		http.Header{"Content-Type": {"application/json"}}, string(body))
	if err != nil {
		return err
	}
	if status != http.StatusOK {
		return refusal(status, answer)
	}
	var opened struct{ Session, Challenge string }
	if err := json.Unmarshal(answer, &opened); err != nil {
		return fmt.Errorf("tokens: unreadable challenge: %w", err)
	}
	half, err := base64.RawURLEncoding.DecodeString(opened.Challenge)
	if err != nil {
		return fmt.Errorf("tokens: unreadable challenge: %w", err)
	}
	completed, did, err := complete(c, half)
	if err != nil {
		return err
	}
	expected, pinned := s.opts.PinnedServers[server.Issuer]
	if !pinned {
		expected = server.DID
	}
	if expected == "" || did != expected {
		return fmt.Errorf("tokens: %s did not prove the VaultysID expected of it", server.Issuer)
	}
	proof, err := wag.SignProof(holder, assertion, completed, server.Issuer, jkt, s.now())
	if err != nil {
		return err
	}
	form["vaultysid_session"] = opened.Session
	form["vaultysid_challenge"] = base64.RawURLEncoding.EncodeToString(completed)
	form["vaultysid_proof"] = proof
	return nil
}

// complete checks the server's half and returns the finished exchange, with the
// server's DID.
func complete(c *challenger.Challenger, half []byte) (completed []byte, did string, err error) {
	// The Go VaultysID package panics on the signature of a hybrid post-quantum
	// identity, and here the identity is the server's choice.
	defer func() {
		if recover() != nil {
			err = errors.New("tokens: the server's VaultysID cannot be verified in Go")
		}
	}()
	last, err := c.Accept(half)
	if err != nil {
		return nil, "", fmt.Errorf("tokens: the server's VaultysID proof does not verify: %w", err)
	}
	if last == nil || !c.IsComplete() {
		return nil, "", errors.New("tokens: the VaultysID exchange did not finish")
	}
	remoteID, err := c.GetRemoteVaultysID()
	if err != nil {
		return nil, "", err
	}
	completed, err = challenger.Serialize(last)
	return completed, remoteID.DID(), err
}

// token calls a token endpoint. Empty parameters are left out.
func (r remote) token(ctx context.Context, server *authorizationServer, params map[string]string) (*Response, error) {
	form := url.Values{}
	for name, value := range params {
		if value != "" {
			form.Set(name, value)
		}
	}
	status, raw, err := r.postForm(ctx, server.TokenEndpoint, form, nil)
	if err != nil {
		return nil, err
	}
	if status != http.StatusOK {
		return nil, refusal(status, raw)
	}
	var answer Response
	if json.Unmarshal(raw, &answer) != nil || answer.AccessToken == "" {
		return nil, fmt.Errorf("tokens: %s sent an unreadable token response", server.Issuer)
	}
	return &answer, nil
}

func refusal(status int, raw []byte) error {
	var body struct {
		Error       string `json:"error"`
		Description string `json:"error_description"`
	}
	_ = json.Unmarshal(raw, &body)
	if body.Error == "" {
		body.Error = "server_error"
	}
	if body.Description == "" {
		body.Description = fmt.Sprintf("the authorization server answered %d", status)
	}
	return &RequestError{Code: body.Error, Description: body.Description}
}

// Authorize adds the headers that authenticate r. A DPoP proof is for that
// method and URL only, so call it last and once per attempt.
//
// The URL must be on the resource's own origin: a token is never sent elsewhere.
func (s *Source) Authorize(r *http.Request, req Request) error {
	resource, err := url.Parse(req.Resource)
	if err != nil {
		return fmt.Errorf("tokens: resource: %w", err)
	}
	if origin(r.URL) != origin(resource) {
		return fmt.Errorf("tokens: %s is not where %s is: the token was not sent", origin(r.URL), req.Resource)
	}
	token, err := s.Token(r.Context(), req)
	if err != nil {
		return err
	}
	switch token.Type {
	case "VaultysID":
		return errors.New("tokens: a token bound to a VaultysID is for signed messages, not HTTP")
	case "DPoP":
		key, err := s.dpopKey()
		if err != nil {
			return err
		}
		method := r.Method
		if method == "" {
			method = http.MethodGet
		}
		proof, err := key.Sign(method, r.URL.String(), token.Value, s.now())
		if err != nil {
			return err
		}
		r.Header.Set("DPoP", proof)
	}
	r.Header.Set("Authorization", token.Type+" "+token.Value)
	return nil
}

func origin(u *url.URL) string {
	port := u.Port()
	if port == "" {
		port = map[string]string{"https": "443", "http": "80"}[u.Scheme]
	}
	return u.Scheme + "://" + strings.ToLower(u.Hostname()) + ":" + port
}

// Client returns an HTTP client that authenticates every request to the
// resource. It follows no redirect, since a proof is for one URL.
func (s *Source) Client(req Request) *http.Client {
	base := http.DefaultTransport
	timeout := time.Duration(0)
	if c := s.opts.HTTPClient; c != nil {
		timeout = c.Timeout
		if c.Transport != nil {
			base = c.Transport
		}
	}
	return &http.Client{
		Transport:     &transport{source: s, req: req, base: base},
		Timeout:       timeout,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

type transport struct {
	source *Source
	req    Request
	base   http.RoundTripper
}

func (t *transport) RoundTrip(r *http.Request) (*http.Response, error) {
	signed := r.Clone(r.Context()) // a RoundTripper must not change its request
	if err := t.source.Authorize(signed, t.req); err != nil {
		if r.Body != nil {
			r.Body.Close()
		}
		return nil, err
	}
	res, err := t.base.RoundTrip(signed)
	// Revoked, or signed with a key that was replaced: start from a new grant.
	if err == nil && res.StatusCode == http.StatusUnauthorized {
		t.source.Forget(t.req)
	}
	return res, err
}
