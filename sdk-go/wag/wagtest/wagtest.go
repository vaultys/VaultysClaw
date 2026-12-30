// Package wagtest makes host grants for tests, as the control plane does.
// Nothing in production issues one from Go.
package wagtest

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"testing"
	"time"

	"github.com/vaultys/vaultysid/go/pkg/vaultysid"

	"github.com/vaultys/VaultysClaw/sdk-go/grant"
)

// Certificate is one entry of authorization_details, under its wire names:
// "capabilities", "scope", "resource_limits". The rest has defaults.
type Certificate map[string]any

// HostGrant returns a grant for holderDID sealed by controlPlane at the given
// time. No certificate means no rights.
func HostGrant(t testing.TB, controlPlane *vaultysid.VaultysID, holderDID string, at time.Time, certs ...Certificate) string {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	details := []Certificate{}
	for _, c := range certs {
		full := Certificate{"type": "vaultysclaw_grant", "cert_id": "cert-1", "issued_at_ms": at.UnixMilli(), "expires_at_ms": nil}
		for name, value := range c {
			full[name] = value
		}
		details = append(details, full)
	}
	b64 := base64.RawURLEncoding.EncodeToString
	encode := func(v any) string {
		raw, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		return b64(raw)
	}
	input := encode(map[string]any{"typ": "at+jwt", "alg": "ES256", "kid": "test"}) + "." + encode(map[string]any{
		"iss": controlPlane.DID(), "sub": holderDID, "aud": holderDID, "client_id": holderDID, "jti": "test",
		"iat": at.Unix(), "exp": at.Unix() + 365*24*3600,
		"authorization_details": details, "vaultys": map[string]string{"assurance": "verified"},
	})
	digest := sha256.Sum256([]byte(input))
	r, s, err := ecdsa.Sign(rand.Reader, key, digest[:])
	if err != nil {
		t.Fatal(err)
	}
	signature := make([]byte, 64)
	r.FillBytes(signature[:32])
	s.FillBytes(signature[32:])
	token := input + "." + b64(signature)

	point, err := key.PublicKey.Bytes()
	if err != nil {
		t.Fatal(err)
	}
	keys, _ := json.Marshal(map[string]any{"keys": []any{map[string]string{
		"kty": "EC", "crv": "P-256", "kid": "test", "alg": "ES256", "x": b64(point[1:33]), "y": b64(point[33:]),
	}}})
	hash := sha256.Sum256([]byte(token))
	seal, err := grant.Sign(controlPlane, map[string]any{
		"type": "host_grant", "v": 1, "sub": holderDID, "tokenHash": b64(hash[:]), "keys": string(keys), "issuedAt": at.UnixMilli(),
	})
	if err != nil {
		t.Fatal(err)
	}
	return token + "~" + seal
}
