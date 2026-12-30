package grant

import (
	"encoding/base64"
	"encoding/binary"
	"errors"
	"path/filepath"
	"testing"

	"github.com/vaultys/vaultysid/go/pkg/vaultysid"
	"github.com/vmihailenco/msgpack/v5"
)

func signed(t *testing.T, vid *vaultysid.VaultysID) string {
	t.Helper()
	token, err := Sign(vid, map[string]any{"type": "anything", "issuedAt": 1})
	if err != nil {
		t.Fatal(err)
	}
	return token
}

func TestOpenReturnsTheSignedBody(t *testing.T) {
	vid, _ := vaultysid.GenerateMachine()
	raw, err := Open(vid, signed(t, vid))
	if err != nil {
		t.Fatal(err)
	}
	var body map[string]any
	if err := msgpack.Unmarshal(raw, &body); err != nil || body["type"] != "anything" {
		t.Fatalf("body = %v, err = %v", body, err)
	}
}

func TestOpenRejectsAnotherIdentitysSignature(t *testing.T) {
	signer, _ := vaultysid.GenerateMachine()
	other, _ := vaultysid.GenerateMachine()

	_, err := Open(other, signed(t, signer))
	if !errors.Is(err, ErrBadSignature) {
		t.Fatalf("err = %v, want ErrBadSignature", err)
	}
}

func TestOpenRejectsATamperedBody(t *testing.T) {
	vid, _ := vaultysid.GenerateMachine()
	token := signed(t, vid)

	// Flip a byte inside the signed body region and confirm the signature no
	// longer checks out: an attacker who can rewrite local state cannot change
	// what the control plane said.
	raw, err := base64.StdEncoding.DecodeString(token)
	if err != nil {
		t.Fatalf("decoding token: %v", err)
	}
	raw[10] ^= 0xff
	tampered := base64.StdEncoding.EncodeToString(raw)

	if _, err := Open(vid, tampered); err == nil {
		t.Fatal("Open accepted a tampered body")
	}
}

func TestOpenRejectsMalformedEnvelopes(t *testing.T) {
	vid, _ := vaultysid.GenerateMachine()

	// A body length that consumes the entire token leaves no signature. A
	// verifier that accepted this would validate unsigned bytes.
	unsigned := make([]byte, 4+8)
	binary.LittleEndian.PutUint32(unsigned[:4], 8)

	for name, token := range map[string]string{
		"not base64":            "!!!not base64!!!",
		"too short":             base64.StdEncoding.EncodeToString([]byte{1, 2, 3}),
		"length overruns token": base64.StdEncoding.EncodeToString([]byte{0xff, 0xff, 0, 0, 1, 2}),
		"no signature bytes":    base64.StdEncoding.EncodeToString(unsigned),
		"empty":                 "",
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := Open(vid, token); !errors.Is(err, ErrMalformed) {
				t.Fatalf("err = %v, want ErrMalformed", err)
			}
		})
	}
}

func TestAnchorPinsOnFirstUseAndRefusesToChange(t *testing.T) {
	path := filepath.Join(t.TempDir(), "nested", "anchor.json")
	server, _ := vaultysid.GenerateMachine()
	impostor, _ := vaultysid.GenerateMachine()

	if _, err := LoadAnchor(path); !errors.Is(err, ErrNoAnchor) {
		t.Fatalf("LoadAnchor on a fresh host: err = %v, want ErrNoAnchor", err)
	}

	pinned, err := Pin(path, server)
	if err != nil {
		t.Fatalf("Pin: %v", err)
	}
	if pinned.DID() != server.DID() {
		t.Errorf("pinned DID = %s, want %s", pinned.DID(), server.DID())
	}

	// Re-pinning the same identity is the normal path on every reconnect.
	if _, err := Pin(path, server); err != nil {
		t.Fatalf("re-Pin with the same identity: %v", err)
	}

	// A different identity must be refused, not silently accepted.
	if _, err := Pin(path, impostor); !errors.Is(err, ErrAnchorMismatch) {
		t.Fatalf("Pin with a different identity: err = %v, want ErrAnchorMismatch", err)
	}

	// And the refusal must not have rewritten the pin.
	reloaded, err := LoadAnchor(path)
	if err != nil {
		t.Fatalf("LoadAnchor after a refused re-pin: %v", err)
	}
	if reloaded.DID() != server.DID() {
		t.Fatalf("anchor was overwritten: DID = %s, want %s", reloaded.DID(), server.DID())
	}
}

func TestAnchorSurvivesRestartAndStillVerifies(t *testing.T) {
	path := filepath.Join(t.TempDir(), "anchor.json")
	server, _ := vaultysid.GenerateMachine()
	token := signed(t, server)

	if _, err := Pin(path, server); err != nil {
		t.Fatalf("Pin: %v", err)
	}

	// The point of the anchor: after a restart, with no live connection, a
	// reconstructed verify-only identity still validates a grant signed by the
	// real control plane.
	reloaded, err := LoadAnchor(path)
	if err != nil {
		t.Fatalf("LoadAnchor: %v", err)
	}
	if _, err := Open(reloaded.VaultysID(), token); err != nil {
		t.Fatalf("Verify with a reloaded anchor: %v", err)
	}
}

func TestPinFromConfigClosesTheTOFUWindow(t *testing.T) {
	path := filepath.Join(t.TempDir(), "anchor.json")
	server, _ := vaultysid.GenerateMachine()
	idB64 := base64.StdEncoding.EncodeToString(server.ID())

	anchor, err := PinFromConfig(path, idB64)
	if err != nil {
		t.Fatalf("PinFromConfig: %v", err)
	}
	if anchor.DID() != server.DID() {
		t.Errorf("DID = %s, want %s", anchor.DID(), server.DID())
	}

	if _, err := PinFromConfig(path, "not base64!"); err == nil {
		t.Error("PinFromConfig accepted invalid base64")
	}
}
