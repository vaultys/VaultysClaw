package wag

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"math"
	"math/big"
	"strings"
	"unicode/utf8"
)

// ES256 only: it is what the control plane signs with, and supporting nothing
// else leaves no algorithm to confuse it with.
const alg = "ES256"

var b64 = base64.RawURLEncoding.Strict()

// object is a JSON object read by exact member name. encoding/json matches
// struct fields case-insensitively, so decoding claims into a struct would let
// "SUB" stand in for "sub" and disagree with every other implementation.
type object map[string]json.RawMessage

func parseObject(raw []byte) (object, bool) {
	var o object
	if !utf8.Valid(raw) || json.Unmarshal(raw, &o) != nil || o == nil {
		return nil, false
	}
	return o, true
}

// The readers below refuse null, which encoding/json would silently accept as
// "leave the zero value".

func asString(raw json.RawMessage) (string, bool) {
	var s *string
	if json.Unmarshal(raw, &s) != nil || s == nil {
		return "", false
	}
	return *s, true
}

func asNumber(raw json.RawMessage) (float64, bool) {
	var n *float64
	if json.Unmarshal(raw, &n) != nil || n == nil {
		return 0, false
	}
	return *n, true
}

// asCount reads a non-negative integer that JavaScript also represents exactly.
func asCount(raw json.RawMessage) (int64, bool) {
	n, ok := asNumber(raw)
	if !ok || n < 0 || n != math.Trunc(n) || n > 1<<53-1 {
		return 0, false
	}
	return int64(n), true
}

func asList(raw json.RawMessage) ([]json.RawMessage, bool) {
	var l []json.RawMessage
	if json.Unmarshal(raw, &l) != nil || l == nil {
		return nil, false
	}
	return l, true
}

func asStrings(raw json.RawMessage) ([]string, bool) {
	list, ok := asList(raw)
	if !ok {
		return nil, false
	}
	out := make([]string, 0, len(list))
	for _, item := range list {
		s, ok := asString(item)
		if !ok {
			return nil, false
		}
		out = append(out, s)
	}
	return out, true
}

func (o object) required(name string) (string, error) {
	if s, ok := asString(o[name]); ok && s != "" {
		return s, nil
	}
	return "", refuse(MissingClaim, "missing claim: "+name)
}

func (o object) optional(name string) (string, error) {
	raw, present := o[name]
	if !present {
		return "", nil
	}
	s, ok := asString(raw)
	if !ok {
		return "", refuse(Malformed, "claim "+name+" must be a string")
	}
	return s, nil
}

func (o object) time(name string) (float64, error) {
	raw, present := o[name]
	if !present {
		return 0, refuse(MissingClaim, "missing claim: "+name)
	}
	n, ok := asNumber(raw)
	if !ok {
		return 0, refuse(Malformed, "claim "+name+" must be a number")
	}
	return n, nil
}

// readHeader refuses the wrong kind of token before any cryptography.
func readHeader(token, typ string) (object, error) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return nil, refuse(Malformed, "not a compact JWS")
	}
	raw, err := b64.DecodeString(parts[0])
	if err != nil {
		return nil, refuse(Malformed, "unreadable header")
	}
	header, ok := parseObject(raw)
	if !ok {
		return nil, refuse(Malformed, "unreadable header")
	}
	actual, _ := asString(header["typ"])
	if strings.TrimPrefix(strings.ToLower(actual), "application/") != typ {
		return nil, refuse(WrongType, "expected a "+typ+" token")
	}
	if a, _ := asString(header["alg"]); a != alg {
		return nil, refuse(UnsupportedAlgorithm, "only "+alg+" is accepted")
	}
	if _, present := header["crit"]; present {
		return nil, refuse(Malformed, "critical header extensions are not supported")
	}
	return header, nil
}

// verifyJWS checks the signature and returns the claims.
func verifyJWS(token string, key *ecdsa.PublicKey) (object, error) {
	parts := strings.Split(token, ".")
	signature, err := b64.DecodeString(parts[2])
	if err != nil || len(signature) != 64 {
		return nil, refuse(BadSignature, "signature verification failed")
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	r, s := new(big.Int).SetBytes(signature[:32]), new(big.Int).SetBytes(signature[32:])
	if !ecdsa.Verify(key, digest[:], r, s) {
		return nil, refuse(BadSignature, "signature verification failed")
	}
	raw, err := b64.DecodeString(parts[1])
	if err != nil {
		return nil, refuse(Malformed, "unreadable payload")
	}
	claims, ok := parseObject(raw)
	if !ok {
		return nil, refuse(Malformed, "payload is not a JSON object")
	}
	return claims, nil
}

func signJWS(header, claims any, key *ecdsa.PrivateKey) (string, error) {
	h, err := json.Marshal(header)
	if err != nil {
		return "", err
	}
	c, err := json.Marshal(claims)
	if err != nil {
		return "", err
	}
	input := b64.EncodeToString(h) + "." + b64.EncodeToString(c)
	digest := sha256.Sum256([]byte(input))
	r, s, err := ecdsa.Sign(rand.Reader, key, digest[:])
	if err != nil {
		return "", err
	}
	signature := make([]byte, 64)
	r.FillBytes(signature[:32])
	s.FillBytes(signature[32:])
	return input + "." + b64.EncodeToString(signature), nil
}

// parseP256 reads the public part of a P-256 JWK.
func parseP256(jwk object) (*ecdsa.PublicKey, bool) {
	kty, _ := asString(jwk["kty"])
	crv, _ := asString(jwk["crv"])
	if kty != "EC" || crv != "P-256" {
		return nil, false
	}
	point := []byte{4}
	for _, name := range []string{"x", "y"} {
		text, _ := asString(jwk[name])
		coordinate, err := b64.DecodeString(text)
		if err != nil || len(coordinate) != 32 {
			return nil, false
		}
		point = append(point, coordinate...)
	}
	key, err := ecdsa.ParseUncompressedPublicKey(elliptic.P256(), point) // checks the point is on the curve
	return key, err == nil
}

// KeySet is the control plane's published keys (its jwks_uri), as pinned by the
// verifier. A token can name a key in it and can never supply one.
type KeySet struct {
	keys []object
}

// ParseKeySet reads a JWK Set. Keys this package cannot use are kept and only
// refused if a token names one, so publishing a new kind of key breaks nobody.
func ParseKeySet(data []byte) (*KeySet, error) {
	set, ok := parseObject(data)
	if !ok {
		return nil, refuse(Malformed, "not a JWK Set")
	}
	list, ok := asList(set["keys"])
	if !ok {
		return nil, refuse(Malformed, "not a JWK Set")
	}
	out := &KeySet{}
	for _, raw := range list {
		key, ok := parseObject(raw)
		if !ok {
			return nil, refuse(Malformed, "unreadable key in the JWK Set")
		}
		out.keys = append(out.keys, key)
	}
	return out, nil
}

func (s *KeySet) find(kid string) (*ecdsa.PublicKey, error) {
	var found []object
	if s != nil {
		for _, key := range s.keys {
			if k, _ := asString(key["kid"]); k == kid {
				found = append(found, key)
			}
		}
	}
	if len(found) != 1 {
		return nil, refuse(UnknownKey, "no key in the set matches this token")
	}
	if a, present := asString(found[0]["alg"]); present && a != alg {
		return nil, refuse(UnsupportedAlgorithm, "the token's algorithm is not the key's")
	}
	key, ok := parseP256(found[0])
	if !ok {
		return nil, refuse(UnsupportedAlgorithm, "the key is not a P-256 key")
	}
	return key, nil
}
