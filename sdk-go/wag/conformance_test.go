package wag

import (
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"flag"
	"os"
	"reflect"
	"testing"
	"time"

	"github.com/vaultys/vaultysid/go/pkg/vaultysid"

	"github.com/vaultys/VaultysClaw/sdk-go/authz"
	"github.com/vaultys/VaultysClaw/sdk-go/grant"
)

// The Go half of the token contract; packages/wag/__tests__/conformance.test.ts
// is the other. A failure is never fixed by editing a fixture.
const (
	fixturePath      = "../../conformance/wag-fixture.json"
	proofFixturePath = "../../conformance/wag-proof-fixture.json"
	vectorsPath      = "../../conformance/permission-vectors.json"
)

var update = flag.Bool("update", false, "rewrite conformance/wag-proof-fixture.json")

type fixture struct {
	NowMs         int64           `json:"nowMs"`
	Issuer        string          `json:"issuer"`
	Audience      string          `json:"audience"`
	JWKS          json.RawMessage `json:"jwks"`
	HolderSeedHex string          `json:"holderSeedHex"`
	Holders       []struct {
		Name            string `json:"name"`
		IDBase64        string `json:"idBase64"`
		VID             string `json:"vid"`
		IsTokenHolder   bool   `json:"isTokenHolder"`
		UnsupportedInGo bool   `json:"unsupportedInGo"`
	} `json:"holders"`
	AccessTokens []struct {
		Name   string `json:"name"`
		Token  string `json:"token"`
		Expect string `json:"expect"`
		NowMs  int64  `json:"nowMs"`
	} `json:"accessTokens"`
	ExpectedToken struct {
		Subject   string          `json:"subject"`
		JTI       string          `json:"jti"`
		Assurance Assurance       `json:"assurance"`
		Workspace string          `json:"workspace"`
		IssuedAt  int64           `json:"issuedAt"`
		ExpiresAt int64           `json:"expiresAt"`
		Grants    json.RawMessage `json:"grants"`
	} `json:"expectedToken"`
	DPoP struct {
		Method      string `json:"method"`
		URL         string `json:"url"`
		AccessToken string `json:"accessToken"`
		JKT         string `json:"jkt"`
		Proofs      []struct {
			Name   string `json:"name"`
			Proof  string `json:"proof"`
			Expect string `json:"expect"`
			NowMs  int64  `json:"nowMs"`
			URL    string `json:"url"`
			JKT    string `json:"jkt"`
		} `json:"proofs"`
	} `json:"dpop"`
	Host struct {
		ControlPlaneIDBase64 string `json:"controlPlaneIdBase64"`
		ControlPlaneDID      string `json:"controlPlaneDid"`
		Grants               []struct {
			Name   string `json:"name"`
			Grant  string `json:"grant"`
			Expect string `json:"expect"`
			NowMs  int64  `json:"nowMs"`
		} `json:"grants"`
		Expected struct {
			Subject  string          `json:"subject"`
			SealedAt int64           `json:"sealedAt"`
			Grants   json.RawMessage `json:"grants"`
		} `json:"expected"`
	} `json:"host"`
	GrantDetails map[string]json.RawMessage `json:"grantDetails"`
	WAG          struct {
		Token           string `json:"token"`
		ChallengeBase64 string `json:"challengeBase64"`
	} `json:"wag"`
}

func readJSON(t *testing.T, path string, into any) {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, into); err != nil {
		t.Fatalf("%s: %v", path, err)
	}
}

func load(t *testing.T) (fixture, VerifyOptions) {
	t.Helper()
	var f fixture
	readJSON(t, fixturePath, &f)
	if len(f.AccessTokens) < 30 || len(f.DPoP.Proofs) < 9 || len(f.Host.Grants) < 20 {
		t.Fatal("the fixture is truncated")
	}
	keys, err := ParseKeySet(f.JWKS)
	if err != nil {
		t.Fatal(err)
	}
	return f, VerifyOptions{Keys: keys, Issuer: f.Issuer, Audience: f.Audience, Now: time.UnixMilli(f.NowMs)}
}

func outcome(err error) string {
	if err == nil {
		return "ok"
	}
	if code := CodeOf(err); code != "" {
		return string(code)
	}
	return err.Error()
}

func TestAccessTokenFixture(t *testing.T) {
	f, opts := load(t)
	for _, c := range f.AccessTokens {
		t.Run(c.Name, func(t *testing.T) {
			opts := opts
			if c.NowMs != 0 {
				opts.Now = time.UnixMilli(c.NowMs)
			}
			_, err := VerifyAccessToken(c.Token, opts)
			if got := outcome(err); got != c.Expect {
				t.Fatalf("got %s, want %s (%v)", got, c.Expect, err)
			}
		})
	}
}

func TestAccessTokenFields(t *testing.T) {
	f, opts := load(t)
	got, err := VerifyAccessToken(f.AccessTokens[0].Token, opts)
	if err != nil {
		t.Fatal(err)
	}
	e := f.ExpectedToken
	uses, tokens, requests := 7, 1000, 120
	expires := f.NowMs + 3_600_000
	want := &AccessToken{
		Issuer: f.Issuer, Subject: e.Subject, Audience: f.Audience, JTI: e.JTI,
		IssuedAt: time.Unix(e.IssuedAt, 0), ExpiresAt: time.Unix(e.ExpiresAt, 0),
		Assurance: e.Assurance, Workspace: e.Workspace, Confirmation: Confirmation{VID: f.Holders[0].VID},
		// Spelled out, not read from the fixture: a field dropped on both paths
		// would otherwise go unseen.
		Certificates: []authz.Certificate{
			{
				ID: "cert-standing", AgentDID: e.Subject, Status: authz.StatusActive, IssuedAt: 1_700_000_000_123,
				Capabilities: []authz.Capability{"file_read", "paiement:preparer"},
			},
			{
				ID: "cert-scoped", AgentDID: e.Subject, Status: authz.StatusActive, IssuedAt: 1_700_000_000_456,
				Capabilities: []authz.Capability{"file_write"}, ExpiresAt: &expires, UsedCount: 2,
				Scope: &authz.CertScope{Resource: "file:///a", ResourcePattern: "file:///srv/*", MaxUses: &uses, Purpose: "audit"},
				ResourceLimits: &authz.ResourceLimits{
					MaxTokensPerDay: &tokens, MaxRequestsPerHour: &requests, AllowedDomains: []string{"api.example.com"},
					SRT: json.RawMessage(`{"filesystem":{"denyRead":["~/.ssh"]}}`),
				},
			},
		},
	}
	if !reflect.DeepEqual(got, want) {
		a, _ := json.Marshal(got)
		b, _ := json.Marshal(want)
		t.Fatalf("got\n%s\nwant\n%s", a, b)
	}
}

func TestDPoPFixture(t *testing.T) {
	f, _ := load(t)
	for _, c := range f.DPoP.Proofs {
		t.Run(c.Name, func(t *testing.T) {
			req := DPoPRequest{
				Method: f.DPoP.Method, URL: f.DPoP.URL, AccessToken: f.DPoP.AccessToken, JKT: f.DPoP.JKT,
				Now: time.UnixMilli(f.NowMs),
			}
			if c.NowMs != 0 {
				req.Now = time.UnixMilli(c.NowMs)
			}
			if c.URL != "" {
				req.URL = c.URL
			}
			if c.JKT != "" {
				req.JKT = c.JKT
			}
			_, err := VerifyDPoP(c.Proof, req)
			if got := outcome(err); got != c.Expect {
				t.Fatalf("got %s, want %s (%v)", got, c.Expect, err)
			}
		})
	}
}

func TestHolderFixture(t *testing.T) {
	f, opts := load(t)
	token, err := VerifyAccessToken(f.AccessTokens[0].Token, opts)
	if err != nil {
		t.Fatal(err)
	}
	for _, h := range f.Holders {
		t.Run(h.Name, func(t *testing.T) {
			raw, err := base64.StdEncoding.DecodeString(h.IDBase64)
			if err != nil {
				t.Fatal(err)
			}
			id, err := vaultysid.FromID(raw, nil)
			if err != nil {
				t.Fatal(err)
			}
			did := id.DID()
			vid, err := Thumbprint(id)
			if h.UnsupportedInGo {
				if CodeOf(err) != UnsupportedIdentity || CodeOf(token.AssertHolder(id)) != UnsupportedIdentity {
					t.Fatalf("must be refused as unsupported, got %q, %v", vid, err)
				}
				return
			}
			if err != nil || vid != h.VID {
				t.Fatalf("thumbprint = %q, %v; want %q", vid, err, h.VID)
			}
			if id.DID() != did {
				t.Fatal("Thumbprint changed the caller's identity")
			}
			want := "wrong_holder"
			if h.IsTokenHolder {
				want = "ok"
			}
			if got := outcome(token.AssertHolder(id)); got != want {
				t.Fatalf("got %s, want %s", got, want)
			}
		})
	}
}

// The permission vectors, through the wire format: a token must decide exactly
// what the ledger it was made from decides.
func TestLedgerMapping(t *testing.T) {
	f, _ := load(t)
	var vectors struct {
		Cases []struct {
			Name   string                `json:"name"`
			Now    int64                 `json:"now"`
			Action authz.RequestedAction `json:"action"`
			Expect authz.Decision        `json:"expect"`
		} `json:"cases"`
	}
	readJSON(t, vectorsPath, &vectors)
	if len(vectors.Cases) == 0 || len(vectors.Cases) != len(f.GrantDetails) {
		t.Fatalf("%d vectors but %d mappings: regenerate wag-fixture.json", len(vectors.Cases), len(f.GrantDetails))
	}
	for _, c := range vectors.Cases {
		t.Run(c.Name, func(t *testing.T) {
			certs, err := certificatesFromDetails(f.GrantDetails[c.Name], "s")
			if err != nil {
				t.Fatal(err)
			}
			if got := authz.Resolve(c.Action, certs, c.Now); got != c.Expect {
				t.Fatalf("got %+v, want %+v", got, c.Expect)
			}
		})
	}
}

type proofFixture struct {
	Comment   []string `json:"$comment"`
	Version   int      `json:"version"`
	Statement string   `json:"statement"`
}

// TestProofFixture signs the proof packages/wag verifies. Ed25519 is
// deterministic and the clock fixed, so the committed bytes must match.
func TestProofFixture(t *testing.T) {
	f, _ := load(t)
	seed, err := hex.DecodeString(f.HolderSeedHex)
	if err != nil {
		t.Fatal(err)
	}
	holder, err := vaultysid.MachineFromEntropy(seed)
	if err != nil {
		t.Fatal(err)
	}
	if vid, err := Thumbprint(holder); err != nil || vid != f.Holders[0].VID {
		t.Fatalf("the seed does not give the fixture's holder: %q, %v", vid, err)
	}
	challenge, err := base64.StdEncoding.DecodeString(f.WAG.ChallengeBase64)
	if err != nil {
		t.Fatal(err)
	}
	statement, err := SignProof(holder, f.WAG.Token, challenge, f.Issuer, f.DPoP.JKT, time.UnixMilli(f.NowMs))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := grant.Open(holder, statement); err != nil {
		t.Fatalf("own proof must verify: %v", err)
	}
	if *update {
		out, err := json.MarshalIndent(proofFixture{
			Comment: []string{
				"Generated by sdk-go/wag/conformance_test.go — do not hand-edit.",
				"Regenerate: cd sdk-go && go test ./wag -run TestProofFixture -update",
				"A VaultysID proof signed by Go for the WAG and challenge of wag-fixture.json,",
				"verified by packages/wag/__tests__/conformance.test.ts.",
			},
			Version: 1, Statement: statement,
		}, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(proofFixturePath, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	var committed proofFixture
	readJSON(t, proofFixturePath, &committed)
	if committed.Statement != statement {
		t.Fatal("the committed proof is not what SignProof produces; regenerate with -update and re-run packages/wag's tests")
	}
}
