package wag

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"fmt"
	"net/url"
	"strings"
	"time"
)

const dpopLifetime = 30 // seconds

// DPoPKey is a temporary key for plain HTTP, where a VaultysID cannot sign a JWS
// itself. Have the VaultysID certify it by passing Thumbprint to SignProof.
type DPoPKey struct {
	private *ecdsa.PrivateKey
	x, y    string
}

// GenerateDPoPKey makes a key that lives in memory and should die with the process.
func GenerateDPoPKey() (*DPoPKey, error) {
	private, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("wag: generating a DPoP key: %w", err)
	}
	point, err := private.PublicKey.Bytes()
	if err != nil {
		return nil, fmt.Errorf("wag: encoding a DPoP key: %w", err)
	}
	return &DPoPKey{private: private, x: b64.EncodeToString(point[1:33]), y: b64.EncodeToString(point[33:])}, nil
}

// Thumbprint is the key's `jkt`.
func (k *DPoPKey) Thumbprint() string { return jwkThumbprint(k.x, k.y) }

// jwkThumbprint is RFC 7638 for a P-256 key. Both coordinates are base64url, so
// there is nothing to escape.
func jwkThumbprint(x, y string) string {
	return hash64([]byte(`{"crv":"P-256","kty":"EC","x":"` + x + `","y":"` + y + `"}`))
}

// Sign proves possession of the key for one request.
func (k *DPoPKey) Sign(method, requestURL, accessToken string, now time.Time) (string, error) {
	htu, err := normaliseURL(requestURL)
	if err != nil {
		return "", err
	}
	header := map[string]any{
		"typ": "dpop+jwt", "alg": alg,
		"jwk": map[string]string{"kty": "EC", "crv": "P-256", "x": k.x, "y": k.y},
	}
	return signJWS(header, map[string]any{
		"htm": method, "htu": htu, "ath": hash64([]byte(accessToken)), "iat": now.Unix(), "jti": rand.Text(),
	}, k.private)
}

// DPoPRequest is the request a proof came with. JKT is Confirmation.JKT of the
// verified access token.
type DPoPRequest struct {
	Method, URL, AccessToken, JKT string
	Now                           time.Time
}

// VerifyDPoP checks a proof and returns its jti. A caller that wants strict
// single use must refuse a jti it has seen in the last 30 seconds.
func VerifyDPoP(proof string, req DPoPRequest) (string, error) {
	header, err := readHeader(proof, "dpop+jwt")
	if err != nil {
		return "", err
	}
	// The one token allowed to carry its own key: what matters is that the key is
	// the expected one.
	jwk, ok := parseObject(header["jwk"])
	if _, private := jwk["d"]; !ok || private {
		return "", refuse(ProofInvalid, "a DPoP proof must carry a public key")
	}
	key, ok := parseP256(jwk)
	if !ok {
		return "", refuse(ProofInvalid, "the DPoP key is not a P-256 key")
	}
	x, _ := asString(jwk["x"])
	y, _ := asString(jwk["y"])
	if req.JKT == "" || jwkThumbprint(x, y) != req.JKT {
		return "", refuse(WrongHolder, "the proof was made with another key")
	}
	claims, err := verifyJWS(proof, key)
	if err != nil {
		return "", err
	}
	jti, err := claims.required("jti")
	if err != nil {
		return "", err
	}
	iat, err := claims.time("iat")
	if err != nil {
		return "", err
	}
	if now := seconds(req.Now); iat-clockSkew > now || now-iat > dpopLifetime+clockSkew {
		return "", refuse(ProofExpired, "the proof is outside its time window")
	}
	expectedURL, err := normaliseURL(req.URL)
	if err != nil {
		return "", err
	}
	htm, err := claims.required("htm")
	if err != nil {
		return "", err
	}
	rawHTU, err := claims.required("htu")
	if err != nil {
		return "", err
	}
	htu, err := normaliseURL(rawHTU)
	if err != nil {
		return "", err
	}
	ath, err := claims.required("ath")
	if err != nil {
		return "", err
	}
	if htm != req.Method || htu != expectedURL || ath != hash64([]byte(req.AccessToken)) {
		return "", refuse(ProofMismatch, "the proof is for another request")
	}
	return jti, nil
}

// normaliseURL drops query and fragment and settles case and default port.
func normaliseURL(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return "", refuse(ProofInvalid, "not an absolute URL")
	}
	host := strings.ToLower(u.Host)
	if defaultPort := map[string]string{"https": ":443", "http": ":80"}[u.Scheme]; defaultPort != "" {
		host = strings.TrimSuffix(host, defaultPort)
	}
	path := u.EscapedPath()
	if path == "" {
		path = "/"
	}
	return u.Scheme + "://" + host + path, nil
}
