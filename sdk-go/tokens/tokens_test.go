package tokens

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/vaultys/vaultysid/go/pkg/challenger"
	"github.com/vaultys/vaultysid/go/pkg/vaultysid"

	"github.com/vaultys/VaultysClaw/sdk-go/authz"
	"github.com/vaultys/VaultysClaw/sdk-go/grant"
	"github.com/vaultys/VaultysClaw/sdk-go/wag"
)

var b64 = base64.RawURLEncoding

type claims = map[string]any

func identity(t *testing.T) *vaultysid.VaultysID {
	t.Helper()
	id, err := vaultysid.GenerateMachine()
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func hash(data []byte) string {
	sum := sha256.Sum256(data)
	return b64.EncodeToString(sum[:])
}

// controlPlane issues and checks tokens as the real one does, minus the database.
type controlPlane struct {
	t       *testing.T
	url     string
	id      *vaultysid.VaultysID // its own
	agent   *vaultysid.VaultysID
	mu      sync.Mutex
	key     *ecdsa.PrivateKey
	kid     string
	did     string
	life    int64
	refuse  bool
	active  bool
	down    bool
	asked   atomic.Int32
	keyRead atomic.Int32
}

func newControlPlane(t *testing.T) *controlPlane {
	cp := &controlPlane{t: t, id: identity(t), agent: identity(t), life: 60, active: true}
	cp.did = cp.id.DID()
	cp.replaceKey("k1")
	srv := httptest.NewServer(cp)
	t.Cleanup(srv.Close)
	cp.url = srv.URL
	return cp
}

func (cp *controlPlane) replaceKey(kid string) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		cp.t.Fatal(err)
	}
	cp.key, cp.kid = key, kid
}

func (cp *controlPlane) sign(typ string, body claims) string {
	h, _ := json.Marshal(claims{"typ": typ, "alg": "ES256", "kid": cp.kid})
	b, _ := json.Marshal(body)
	input := b64.EncodeToString(h) + "." + b64.EncodeToString(b)
	sum := sha256.Sum256([]byte(input))
	r, s, err := ecdsa.Sign(rand.Reader, cp.key, sum[:])
	if err != nil {
		cp.t.Error(err)
	}
	sig := make([]byte, 64)
	r.FillBytes(sig[:32])
	s.FillBytes(sig[32:])
	return input + "." + b64.EncodeToString(sig)
}

func (cp *controlPlane) grant(bound bool) string {
	now := time.Now().Unix()
	body := claims{"iss": cp.url, "sub": cp.agent.DID(), "aud": cp.url, "iat": now, "exp": now + 45, "jti": rand.Text()}
	if bound {
		vid, _ := wag.Thumbprint(cp.agent)
		body["cnf"] = claims{"vid": vid}
	}
	return cp.sign("oauth-wag+jwt", body)
}

func (cp *controlPlane) token(audience, assurance string, cnf claims) string {
	now := time.Now()
	entry := func(id, capability string) claims {
		return claims{"type": "vaultysclaw_grant", "cert_id": id, "capabilities": []string{capability},
			"issued_at_ms": now.UnixMilli() - 1000, "expires_at_ms": nil}
	}
	limited := entry("c2", "file_write")
	limited["scope"] = claims{"resourcePattern": "/tmp/*"}
	body := claims{"iss": cp.url, "sub": cp.agent.DID(), "aud": audience, "iat": now.Unix(), "exp": now.Unix() + cp.life,
		"jti": rand.Text(), "vaultys": claims{"assurance": assurance},
		"authorization_details": []claims{entry("c1", "file_read"), limited}}
	if cnf != nil {
		body["cnf"] = cnf
	}
	return cp.sign("at+jwt", body)
}

var sessions sync.Map

func (cp *controlPlane) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	cp.mu.Lock()
	defer cp.mu.Unlock()
	answer := func(status int, body any) { writeJSON(w, status, body) }
	if cp.down {
		answer(503, claims{})
		return
	}
	switch r.URL.Path {
	case "/.well-known/oauth-authorization-server":
		answer(200, claims{"issuer": cp.url, "token_endpoint": cp.url + "/token", "jwks_uri": cp.url + "/jwks",
			"introspection_endpoint": cp.url + "/introspect", "vaultysid_challenge_endpoint": cp.url + "/challenge",
			"vaultysid_did": cp.did})
	case "/jwks":
		cp.keyRead.Add(1)
		point, _ := cp.key.PublicKey.Bytes()
		answer(200, claims{"keys": []claims{{"kty": "EC", "crv": "P-256", "alg": "ES256", "kid": cp.kid,
			"x": b64.EncodeToString(point[1:33]), "y": b64.EncodeToString(point[33:])}}})
	case "/introspect":
		if id, secret, _ := r.BasicAuth(); id != "svc" || secret != "secret" {
			answer(401, claims{})
			return
		}
		answer(200, claims{"active": cp.active})
	case "/challenge":
		var body struct{ Challenge string }
		_ = json.NewDecoder(r.Body).Decode(&body)
		opening, _ := b64.DecodeString(body.Challenge)
		c := challenger.NewChallenger(cp.id, &challenger.ChallengerOptions{Version: challenger.ProtocolV1, TimeWindow: time.Minute})
		half, err := c.Accept(opening)
		if err != nil {
			cp.t.Errorf("opening: %v", err)
		}
		raw, _ := challenger.Serialize(half)
		sessions.Store(cp.url, c)
		answer(200, claims{"session": cp.url, "challenge": b64.EncodeToString(raw)})
	case "/token":
		cp.asked.Add(1)
		if cp.refuse {
			answer(400, claims{"error": "invalid_grant", "error_description": "Suspended"})
			return
		}
		if r.FormValue("grant_type") == grantTypeTokenExchange {
			if r.FormValue("subject_token") != "ci-token" {
				cp.t.Errorf("subject_token %q", r.FormValue("subject_token"))
			}
			answer(200, claims{"access_token": cp.grant(false), "token_type": "N_A", "expires_in": 45})
			return
		}
		assurance, kind := "vouched", "Bearer"
		var cnf claims
		if _, vid, _ := wag.ReadOwnGrant(r.FormValue("assertion")); vid != "" {
			assurance, kind = "verified", "DPoP"
			cnf = claims{"jkt": cp.checkProof(r)}
		}
		answer(200, claims{"access_token": cp.token(r.FormValue("resource"), assurance, cnf), "token_type": kind, "expires_in": cp.life})
	default:
		answer(404, claims{})
	}
}

func (cp *controlPlane) checkProof(r *http.Request) string {
	found, _ := sessions.LoadAndDelete(r.FormValue("vaultysid_session"))
	c, ok := found.(*challenger.Challenger)
	completed, _ := b64.DecodeString(r.FormValue("vaultysid_challenge"))
	if !ok {
		cp.t.Error("no session")
		return ""
	}
	if _, err := c.Accept(completed); err != nil || !c.IsComplete() {
		cp.t.Errorf("exchange not complete: %v", err)
	}
	holder, err := c.GetRemoteVaultysID()
	if err != nil || holder.DID() != cp.agent.DID() {
		cp.t.Errorf("wrong holder: %v", err)
	}
	if _, err := grant.Open(holder, r.FormValue("vaultysid_proof")); err != nil {
		cp.t.Errorf("proof: %v", err)
	}
	return cp.lastJKT(r)
}

// lastJKT reads the key the proof certifies.
func (cp *controlPlane) lastJKT(r *http.Request) string {
	holder := cp.agent
	raw, err := grant.Open(holder, r.FormValue("vaultysid_proof"))
	if err != nil {
		return ""
	}
	_, after, _ := strings.Cut(string(raw), "\xa3jkt\xd9\x2b") // msgpack: "jkt", then a 43-byte string
	if len(after) < 43 {
		cp.t.Error("no jkt in the proof")
		return ""
	}
	return after[:43]
}

// agentGrants is an Actor without its connection.
type agentGrants struct{ cp *controlPlane }

func (a agentGrants) RequestGrant(context.Context, string, string) (string, error) {
	return a.cp.grant(true), nil
}
func (a agentGrants) ProofIdentity() *vaultysid.VaultysID { return a.cp.agent }

func (cp *controlPlane) request(resource string) Request {
	return Request{Resource: resource, AuthorizationServer: cp.url}
}

var local = SourceOptions{AllowLoopbackHTTP: true}

// protected starts a service behind a guard and returns its URL.
func protected(t *testing.T, cp *controlPlane, change func(*GuardOptions)) string {
	t.Helper()
	var handler http.Handler
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { handler.ServeHTTP(w, r) }))
	t.Cleanup(srv.Close)
	opts := GuardOptions{Issuer: cp.url, Resource: srv.URL, AllowLoopbackHTTP: true}
	if change != nil {
		change(&opts)
	}
	g, err := NewGuard(opts)
	if err != nil {
		t.Fatal(err)
	}
	// Twice, as with one middleware for the whole service and one for a route.
	handler = g.RequireAction(nil)(g.Require("file_read")(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c := CallerFrom(r.Context())
		if c.Can("file_write") || !c.CanOn("file_write", "/tmp/x") || c.CanOn("file_write", "/etc/x") {
			t.Error("a limited certificate was read wrongly")
		}
		_, _ = io.WriteString(w, string(c.Token.Assurance)+" "+c.Token.Subject)
	})))
	return srv.URL
}

func get(t *testing.T, c *http.Client, url string) (int, string) {
	t.Helper()
	res, err := c.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(body)
}

func TestAgentCallsAProtectedService(t *testing.T) {
	cp := newControlPlane(t)
	api := protected(t, cp, func(o *GuardOptions) { o.RequireVerified = true })
	client := NewSource(agentGrants{cp}, local).Client(cp.request(api))
	for _, path := range []string{"", "/a?q=1", "/a%2Fb"} {
		if status, body := get(t, client, api+path); status != 200 || body != "verified "+cp.agent.DID() {
			t.Fatalf("%s: %d %s", path, status, body)
		}
	}
	if cp.asked.Load() != 1 || cp.keyRead.Load() != 1 {
		t.Errorf("asked %d tokens and read keys %d times, want once each", cp.asked.Load(), cp.keyRead.Load())
	}
}

func TestWorkloadIsVouchedFor(t *testing.T) {
	cp := newControlPlane(t)
	api := protected(t, cp, nil)
	source := NewSource(&Workload{
		Issuer: cp.url, AllowLoopbackHTTP: true,
		Token: func(context.Context) (string, error) { return "ci-token\n", nil },
	}, local)
	if status, body := get(t, source.Client(Request{Resource: api}), api); status != 200 || !strings.HasPrefix(body, "vouched") {
		t.Fatalf("%d %s", status, body)
	}
	strict := protected(t, cp, func(o *GuardOptions) { o.RequireVerified = true })
	if status, _ := get(t, source.Client(Request{Resource: strict}), strict); status != 403 {
		t.Fatalf("got %d, want 403", status)
	}
}

func TestTokenIsNeverSentElsewhere(t *testing.T) {
	cp := newControlPlane(t)
	source := NewSource(agentGrants{cp}, local)
	if _, err := source.Client(cp.request("https://api.example")).Get("https://evil.example/"); err == nil || !strings.Contains(err.Error(), "not sent") {
		t.Errorf("got %v", err)
	}
	cp.did = "did:vaultys:other"
	if _, err := source.Token(t.Context(), cp.request("https://api.example")); err == nil || !strings.Contains(err.Error(), "did not prove") {
		t.Errorf("got %v", err)
	}
	pinned := NewSource(agentGrants{cp}, SourceOptions{AllowLoopbackHTTP: true, PinnedServers: map[string]string{cp.url: cp.id.DID()}})
	if _, err := pinned.Token(t.Context(), cp.request("https://api.example")); err != nil {
		t.Error(err)
	}
	if _, err := NewSource(agentGrants{cp}, SourceOptions{}).Token(t.Context(), cp.request("https://api.example")); err == nil || !strings.Contains(err.Error(), "https") {
		t.Errorf("got %v", err)
	}
}

func TestSourceRenews(t *testing.T) {
	cp := newControlPlane(t)
	cp.life = 6
	source := NewSource(agentGrants{cp}, local)
	var offset atomic.Int64
	start := time.Now()
	source.now = func() time.Time { return start.Add(time.Duration(offset.Load())) }
	at := func(d time.Duration) { offset.Store(int64(d)) }
	req := cp.request("https://api.example")

	var wg sync.WaitGroup
	for range 5 {
		wg.Go(func() {
			if _, err := source.Token(t.Context(), req); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	if n := cp.asked.Load(); n != 1 {
		t.Fatalf("asked %d times for callers that came together", n)
	}
	first, _ := source.Token(t.Context(), req)

	// Nearly expired: the caller gets the current one, and a failed renewal costs it nothing.
	cp.mu.Lock()
	cp.refuse = true
	cp.mu.Unlock()
	at(4900 * time.Millisecond)
	if again, err := source.Token(t.Context(), req); err != nil || again.Value != first.Value {
		t.Fatalf("got %v, %v", again, err)
	}
	for cp.asked.Load() < 2 {
		time.Sleep(time.Millisecond)
	}
	// Expired: never served, even though the last attempt has just failed.
	at(5100 * time.Millisecond)
	var refused *RequestError
	if _, err := source.Token(t.Context(), req); !errors.As(err, &refused) || refused.Code != "invalid_grant" {
		t.Fatalf("got %v", err)
	}
	cp.mu.Lock()
	cp.refuse = false
	cp.mu.Unlock()
	if next, err := source.Token(t.Context(), req); err != nil || next.Value == first.Value {
		t.Fatalf("got %v, %v", next, err)
	}
}

func TestIntrospection(t *testing.T) {
	cp := newControlPlane(t)
	api := protected(t, cp, func(o *GuardOptions) { o.ClientID, o.ClientSecret = "svc", "secret" })
	client := NewSource(agentGrants{cp}, local).Client(cp.request(api))
	for _, step := range []struct {
		active bool
		want   int
	}{{true, 200}, {false, 401}, {true, 200}} {
		cp.mu.Lock()
		cp.active = step.active
		cp.mu.Unlock()
		if status, body := get(t, client, api); status != step.want {
			t.Fatalf("got %d %s, want %d", status, body, step.want)
		}
	}
	if cp.asked.Load() != 2 {
		t.Errorf("a refused token must be dropped: asked %d times", cp.asked.Load())
	}
}

func TestGuardRefuses(t *testing.T) {
	cp := newControlPlane(t)
	const api = "https://api.example/v1"
	g, err := NewGuard(GuardOptions{Issuer: cp.url, Resource: api, AllowLoopbackHTTP: true})
	if err != nil {
		t.Fatal(err)
	}
	key, _ := wag.GenerateDPoPKey()
	thief, _ := wag.GenerateDPoPKey()
	bound := cp.token(api, "verified", claims{"jkt": key.Thumbprint()})
	proof := func(k *wag.DPoPKey, url string) string {
		p, err := k.Sign("GET", url, bound, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	good := proof(key, "https://api.example/x")
	evil := b64.EncodeToString([]byte(`{"typ":"at+jwt","alg":"ES256","kid":"x\", scope=\"all\r\n"}`)) + ".e30.x"
	for _, c := range []struct{ name, authorization, dpop, want string }{
		{"nothing", "", "", "required"},
		{"another scheme", "Basic abc", "", "required"},
		{"not a token", "Bearer junk", "", "JWS"},
		{"a grant", "Bearer " + cp.grant(true), "", "at+jwt"},
		{"another service's", "Bearer " + cp.token("https://api.example", "verified", nil), "", "another recipient"},
		{"a header full of quotes", "Bearer " + evil, "", "no key"},
		{"bound, sent as bearer", "Bearer " + bound, "", "as DPoP"},
		{"no proof", "DPoP " + bound, "", "needs a DPoP proof"},
		{"another key", "DPoP " + bound, proof(thief, "https://api.example/x"), "another key"},
		{"another URL", "DPoP " + bound, proof(key, "https://api.example/y"), "another request"},
		{"good", "DPoP " + bound, good, ""},
		{"replayed", "dpop " + bound, good, "already used"},
		{"for signed messages", "Bearer " + cp.token(api, "verified", claims{"vid": "x"}), "", "VaultysID"},
		{"a proof for nothing", "DPoP " + cp.token(api, "verified", nil), good, "as Bearer"},
		{"plain", "Bearer " + cp.token(api, "vouched", nil), "", ""},
	} {
		// The host a request claims is not the one the proof is checked against.
		r := httptest.NewRequest("GET", "http://internal:3000/x", nil)
		r.RequestURI = "/x"
		if c.authorization != "" {
			r.Header.Set("Authorization", c.authorization)
		}
		if c.dpop != "" {
			r.Header.Set("DPoP", c.dpop)
		}
		_, err := g.Authenticate(r)
		if c.want == "" {
			if err != nil {
				t.Errorf("%s: %v", c.name, err)
			}
			continue
		}
		var refused *Refused
		if !errors.As(err, &refused) || refused.Status != 401 || !strings.Contains(refused.Message, c.want) {
			t.Errorf("%s: got %v, want %q", c.name, err, c.want)
			continue
		}
		if !strings.Contains(refused.challenge, `resource_metadata="https://api.example/.well-known/oauth-protected-resource/v1"`) ||
			strings.ContainsAny(refused.challenge, "\r\n") {
			t.Errorf("%s: challenge %q", c.name, refused.challenge)
		}
	}
}

func TestGuardAnswers(t *testing.T) {
	cp := newControlPlane(t)
	g, _ := NewGuard(GuardOptions{Issuer: cp.url, Resource: "https://api.example", AllowLoopbackHTTP: true})
	h := g.RequireAction(func(*http.Request) authz.RequestedAction {
		return authz.RequestedAction{Capability: "file_write", Resource: authz.Res("/etc/x")}
	})(http.NotFoundHandler())
	call := func(path, token string) *httptest.ResponseRecorder {
		r, w := httptest.NewRequest("GET", path, nil), httptest.NewRecorder()
		if token != "" {
			r.Header.Set("Authorization", "Bearer "+token)
		}
		h.ServeHTTP(w, r)
		return w
	}
	if w := call("/.well-known/oauth-protected-resource", ""); w.Code != 200 || !strings.Contains(w.Body.String(), cp.url) {
		t.Errorf("metadata: %d %s", w.Code, w.Body)
	}
	w := call("/x", cp.token("https://api.example", "verified", nil))
	if w.Code != 403 || !strings.Contains(w.Header().Get("WWW-Authenticate"), `scope="file_write"`) {
		t.Errorf("%d %s", w.Code, w.Header())
	}
}

func TestGuardFollowsKeys(t *testing.T) {
	cp := newControlPlane(t)
	g, _ := NewGuard(GuardOptions{Issuer: cp.url, Resource: "https://api.example", AllowLoopbackHTTP: true})
	start := time.Now()
	offset := time.Duration(0)
	g.now = func() time.Time { return start.Add(offset) }
	status := func(token string) int {
		r := httptest.NewRequest("GET", "/", nil)
		r.Header.Set("Authorization", "Bearer "+token)
		_, err := g.Authenticate(r)
		var refused *Refused
		if errors.As(err, &refused) {
			return refused.Status
		}
		return 200
	}
	set := func(change func()) { cp.mu.Lock(); change(); cp.mu.Unlock() }
	mint := func() string { return cp.token("https://api.example", "verified", nil) }
	expect := func(what string, got, want int) {
		t.Helper()
		if got != want {
			t.Fatalf("%s: got %d, want %d", what, got, want)
		}
	}
	old := mint()
	expect("first", status(old), 200)
	set(func() { cp.replaceKey("k2") })
	expect("unknown key, too soon to look again", status(mint()), 401)
	offset = 6 * time.Second
	expect("new key", status(mint()), 200)
	expect("withdrawn key", status(old), 401)
	set(func() { cp.down = true; cp.life = 3600 })
	late := mint()
	offset = 4*time.Minute + 30*time.Second
	expect("control plane down for a while", status(late), 200)
	offset = 6 * time.Minute
	expect("keys too old", status(late), 503)
	set(func() { cp.down = false })
	offset += keysRetry
	expect("back", status(late), 200)
}

func TestNewGuardChecksItsOptions(t *testing.T) {
	for _, o := range []GuardOptions{
		{Issuer: "http://cp.example", Resource: "https://api.example"},
		{Issuer: "http://localhost:1", Resource: "https://api.example"},
		{Issuer: "http://cp.example", Resource: "https://api.example", AllowLoopbackHTTP: true},
		{Issuer: "https://cp.example", Resource: "api.example"},
		{Issuer: "https://cp.example", Resource: "https://api.example", ClientID: "x"},
	} {
		if _, err := NewGuard(o); err == nil {
			t.Errorf("accepted %+v", o)
		}
	}
}
