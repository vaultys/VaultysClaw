package wag

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/vaultys/vaultysid/go/pkg/vaultysid"

	"github.com/vaultys/VaultysClaw/sdk-go/wag/wagtest"
)

func hostControlPlane(t *testing.T, f fixture) *vaultysid.VaultysID {
	t.Helper()
	raw, err := base64.StdEncoding.DecodeString(f.Host.ControlPlaneIDBase64)
	if err != nil {
		t.Fatal(err)
	}
	id, err := vaultysid.FromID(raw, nil)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func TestHostGrantFixture(t *testing.T) {
	f, opts := load(t)
	cp := hostControlPlane(t, f)
	if cp.DID() != f.Host.ControlPlaneDID {
		t.Fatalf("control plane DID = %s, want %s", cp.DID(), f.Host.ControlPlaneDID)
	}
	for _, c := range f.Host.Grants {
		t.Run(c.Name, func(t *testing.T) {
			now := opts.Now
			if c.NowMs != 0 {
				now = time.UnixMilli(c.NowMs)
			}
			_, err := VerifyHostGrant(c.Grant, cp, now)
			if got := outcome(err); got != c.Expect {
				t.Fatalf("got %s, want %s (%v)", got, c.Expect, err)
			}
		})
	}
}

func TestHostGrantFields(t *testing.T) {
	f, opts := load(t)
	cp := hostControlPlane(t, f)
	g, err := VerifyHostGrant(f.Host.Grants[0].Grant, cp, opts.Now)
	if err != nil {
		t.Fatal(err)
	}
	want, err := certificatesFromDetails(f.Host.Expected.Grants, f.Host.Expected.Subject)
	if err != nil {
		t.Fatal(err)
	}
	got, _ := json.Marshal(g.Certificates) // compared as JSON: the opaque srt block keeps its spacing
	expected, _ := json.Marshal(want)
	if g.SealedAt.UnixMilli() != f.Host.Expected.SealedAt || g.Subject != f.Host.Expected.Subject || string(got) != string(expected) {
		t.Fatalf("got %+v", g)
	}
	if len(g.Certificates[0].ResourceLimits.SRT) == 0 {
		t.Fatal("the OS confinement block must reach the host")
	}
	empty, err := VerifyHostGrant(f.Host.Grants[1].Grant, cp, opts.Now)
	if err != nil || len(empty.Certificates) != 0 {
		t.Fatalf("got %+v, %v", empty, err)
	}
}

func TestAcceptHostGrant(t *testing.T) {
	cp, err := vaultysid.GenerateMachine()
	if err != nil {
		t.Fatal(err)
	}
	const host = "did:vaultys:host"
	now := time.Now()
	rights := wagtest.Certificate{"capabilities": []string{"file_read"}}
	older := wagtest.HostGrant(t, cp, host, now.Add(-time.Second), rights)
	revoked := wagtest.HostGrant(t, cp, host, now)

	if _, err := AcceptHostGrant(older, "", cp, host, now); err != nil {
		t.Fatalf("first grant: %v", err)
	}
	if _, err := AcceptHostGrant(revoked, older, cp, host, now); err != nil {
		t.Fatalf("newer grant: %v", err)
	}
	if _, err := AcceptHostGrant(older, revoked+"\n", cp, host, now); !errors.Is(err, ErrOlderGrant) {
		t.Fatalf("a grant from before a revocation must not undo it, got %v", err)
	}
	if _, err := AcceptHostGrant(revoked, revoked, cp, host, now); err != nil {
		t.Fatalf("the same grant again: %v", err)
	}
	if _, err := AcceptHostGrant(older, "an old certificate", cp, host, now); err != nil {
		t.Fatalf("an unreadable file must be replaced: %v", err)
	}
	if _, err := AcceptHostGrant(older, "", cp, "did:vaultys:other", now); err == nil {
		t.Fatal("another host's grant was accepted")
	}
}
