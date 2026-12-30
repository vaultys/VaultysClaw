package agent

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/vaultys/vaultysid/go/pkg/vaultysid"

	"github.com/vaultys/VaultysClaw/sdk-go/grant"
	"github.com/vaultys/VaultysClaw/sdk-go/identity"
	"github.com/vaultys/VaultysClaw/sdk-go/vconn"
	"github.com/vaultys/VaultysClaw/sdk-go/wag"
	"github.com/vaultys/VaultysClaw/sdk-go/wag/wagtest"

	"github.com/vaultys/vaultysclaw-hooks/internal/state"
)

// fixture is the settings signed by TypeScript, with a throwaway control-plane
// key that controlPlane derives again.
type fixture struct {
	ServerIDBase64 string `json:"serverIdBase64"`
	Token          string `json:"token"`
}

func loadFixture(t *testing.T) fixture {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "conformance", "kindconfig-fixture.json"))
	if err != nil {
		t.Fatal(err)
	}
	var f fixture
	if err := json.Unmarshal(data, &f); err != nil {
		t.Fatal(err)
	}
	return f
}

func setup(t *testing.T) (state.Paths, *grant.Anchor) {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	p := state.PathsFor(state.ScopeUser, filepath.Join(t.TempDir(), "state"))
	res, err := Enroll(state.ScopeUser, p, Coordinates{
		URL:            "ws://127.0.0.1:1",
		ControlPlaneID: loadFixture(t).ServerIDBase64,
		Name:           "test-host",
	})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(res.DID, "did:vaultys:") {
		t.Fatalf("DID = %q", res.DID)
	}
	anchor, err := grant.LoadAnchor(p.Anchor)
	if err != nil {
		t.Fatal(err)
	}
	return p, anchor
}

const host = "did:vaultys:host"

var rights = wagtest.Certificate{"capabilities": []string{"file_read"}}

func controlPlane(t *testing.T) *vaultysid.VaultysID {
	t.Helper()
	cp, err := vaultysid.MachineFromEntropy(bytes.Repeat([]byte{0x2a}, 32))
	if err != nil {
		t.Fatal(err)
	}
	return cp
}

func hostGrant(t *testing.T, at time.Time, certs ...wagtest.Certificate) string {
	t.Helper()
	return wagtest.HostGrant(t, controlPlane(t), host, at, certs...)
}

func fileExists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

func ptr(s string) *string { return &s }

func TestEnrollRefusesADifferentControlPlane(t *testing.T) {
	p, _ := setup(t)
	_, err := Enroll(state.ScopeUser, p, Coordinates{
		URL:            "ws://127.0.0.1:1",
		ControlPlaneID: otherControlPlaneID(t),
	})
	if err == nil {
		t.Fatal("re-enrolling against another control plane must fail, not re-point the host")
	}
}

func TestApplyPushWritesVerifiedArtefactsAndSignedSettings(t *testing.T) {
	p, anchor := setup(t)
	payload := vconn.ActorConfigPayload{
		GrantToken:      ptr(hostGrant(t, time.Now(), rights)),
		KindConfigToken: ptr(loadFixture(t).Token),
	}
	rep, err := ApplyPush(state.ScopeUser, p, anchor, host, payload, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if !rep.GrantWritten || !rep.SignedConfig {
		t.Fatalf("report = %+v", rep)
	}
	pol, err := state.LoadPolicy(p, time.Now())
	if err != nil || !pol.Provisioned() {
		t.Fatalf("the written grant must load and verify: pol=%+v err=%v", pol, err)
	}
	cfg, err := state.LoadConfig(p.Config)
	if err != nil {
		t.Fatal(err)
	}
	// The fixture signs {mode: explicit, maxStatusAgeSeconds: 3600}.
	if cfg.Mode != state.ModeEnforce || cfg.MaxStatusAgeSeconds != 3600 {
		t.Fatalf("signed settings not applied: %+v", cfg)
	}
}

func TestApplyPushWritesNothingWhenAnyTokenFails(t *testing.T) {
	p, anchor := setup(t)
	good := hostGrant(t, time.Now(), rights)
	payload := vconn.ActorConfigPayload{
		GrantToken:   ptr(good),
		RuleSetToken: ptr("not-a-token"),
	}
	if _, err := ApplyPush(state.ScopeUser, p, anchor, host, payload, time.Now()); err == nil {
		t.Fatal("a push with an unverifiable rule set must be refused")
	}
	if fileExists(p.Grant) {
		t.Fatal("the valid grant must not be written alongside a refused rule set")
	}

	payload = vconn.ActorConfigPayload{GrantToken: ptr(good), KindConfigToken: ptr("forged")}
	if _, err := ApplyPush(state.ScopeUser, p, anchor, host, payload, time.Now()); err == nil || fileExists(p.Grant) {
		t.Fatalf("a forged kindConfig must refuse the whole push (err=%v)", err)
	}
}

func TestNilTokensClearNothing(t *testing.T) {
	p, anchor := setup(t)
	if _, err := ApplyPush(state.ScopeUser, p, anchor, host, vconn.ActorConfigPayload{GrantToken: ptr(hostGrant(t, time.Now(), rights))}, time.Now()); err != nil {
		t.Fatal(err)
	}
	if _, err := ApplyPush(state.ScopeUser, p, anchor, host, vconn.ActorConfigPayload{}, time.Now()); err != nil {
		t.Fatal(err)
	}
	if !fileExists(p.Grant) {
		t.Fatal("an empty push must not erase a working grant")
	}
}

func TestARevocationArrivesAndStays(t *testing.T) {
	p, anchor := setup(t)
	now := time.Now()
	push := func(token string) (PushReport, error) {
		return ApplyPush(state.ScopeUser, p, anchor, host, vconn.ActorConfigPayload{GrantToken: &token}, now)
	}
	earlier := hostGrant(t, now.Add(-time.Second), rights)
	if rep, err := push(earlier); err != nil || len(rep.Rights) != 1 {
		t.Fatalf("rep=%+v err=%v", rep, err)
	}
	if rep, err := push(hostGrant(t, now)); err != nil || !rep.GrantWritten || len(rep.Rights) != 0 {
		t.Fatalf("rep=%+v err=%v", rep, err)
	}
	pol, err := state.LoadPolicy(p, now)
	if err != nil || !pol.Provisioned() || len(pol.Certs) != 0 || pol.SyncedAt.UnixMilli() != now.UnixMilli() {
		t.Fatalf("pol=%+v err=%v", pol, err)
	}
	if _, err := push(earlier); !errors.Is(err, wag.ErrOlderGrant) {
		t.Fatalf("a grant from before the revocation must not undo it: %v", err)
	}
}

// What an upgraded host finds on disk. It must refuse to decide on it, and the
// first push must replace it.
func TestAGrantOfThePreviousFormatIsReplaced(t *testing.T) {
	p, anchor := setup(t)
	old, err := grant.Sign(controlPlane(t), map[string]any{"type": "capability_grant", "certId": "old"})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p.Grant, []byte(old), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := state.LoadPolicy(p, time.Now()); !errors.Is(err, wag.ErrOldGrant) {
		t.Fatalf("err = %v", err)
	}
	if _, err := ApplyPush(state.ScopeUser, p, anchor, host, vconn.ActorConfigPayload{GrantToken: ptr(hostGrant(t, time.Now(), rights))}, time.Now()); err != nil {
		t.Fatal(err)
	}
	if pol, err := state.LoadPolicy(p, time.Now()); err != nil || len(pol.Certs) != 1 {
		t.Fatalf("pol=%+v err=%v", pol, err)
	}
}

func TestUnsignedConfigOnlyTightens(t *testing.T) {
	p, anchor := setup(t)
	push := func(raw string) PushReport {
		t.Helper()
		rep, err := ApplyPush(state.ScopeUser, p, anchor, host, vconn.ActorConfigPayload{KindConfig: json.RawMessage(raw)}, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		return rep
	}
	load := func() state.Config {
		t.Helper()
		c, err := state.LoadConfig(p.Config)
		if err != nil {
			t.Fatal(err)
		}
		return c
	}

	push(`{"mode":"explicit","maxStatusAgeSeconds":600}`)
	if c := load(); c.Mode != state.ModeEnforce || c.MaxStatusAgeSeconds != 600 {
		t.Fatalf("tightening must apply: %+v", c)
	}
	rep := push(`{"mode":"observe","maxStatusAgeSeconds":-1}`)
	if c := load(); c.Mode != state.ModeEnforce || c.MaxStatusAgeSeconds != 600 {
		t.Fatalf("loosening from an unsigned push must be refused: %+v", c)
	}
	if len(rep.Refused) != 2 {
		t.Fatalf("both refusals must be reported, got %v", rep.Refused)
	}
}

func TestStricterAge(t *testing.T) {
	cases := []struct {
		pushed, local int
		want          bool
	}{
		{600, -1, true}, {0, 600, true}, {300, 600, true},
		{900, 600, false}, {-1, 600, false}, {-1, -1, false},
	}
	for _, c := range cases {
		if got := stricterAge(c.pushed, c.local); got != c.want {
			t.Errorf("stricterAge(%d, %d) = %v, want %v", c.pushed, c.local, got, c.want)
		}
	}
}

// otherControlPlaneID is a well-formed VaultysID that is not the pinned one.
func otherControlPlaneID(t *testing.T) string {
	t.Helper()
	id, err := identity.LoadOrCreate(filepath.Join(t.TempDir(), "other.key"))
	if err != nil {
		t.Fatal(err)
	}
	return base64.StdEncoding.EncodeToString(id.VaultysID().ID())
}
