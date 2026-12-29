// Package wag verifies the control plane's access tokens offline and produces
// the proofs an Actor needs to obtain and use one (docs/WAG_TOKENS.md).
//
// It is the Go half of packages/wag. Both run conformance/wag-fixture.json and
// must return the same error code for every case in it.
//
// What is deliberately not here: issuing tokens and verifying a Workload
// Authorization Grant. Only the control plane does either, and it is written in
// TypeScript.
package wag

import (
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/vaultys/vaultysid/go/pkg/vaultysid"

	"github.com/vaultys/VaultysClaw/sdk-go/grant"
)

// ErrorCode says why a token or a proof was refused. The values are shared with
// packages/wag's WagErrorCode.
type ErrorCode string

const (
	Malformed            ErrorCode = "malformed"
	WrongType            ErrorCode = "wrong_type"
	UnsupportedAlgorithm ErrorCode = "unsupported_algorithm"
	UnknownKey           ErrorCode = "unknown_key"
	BadSignature         ErrorCode = "bad_signature"
	MissingClaim         ErrorCode = "missing_claim"
	UntrustedIssuer      ErrorCode = "untrusted_issuer"
	WrongAudience        ErrorCode = "wrong_audience"
	Expired              ErrorCode = "expired"
	NotYetValid          ErrorCode = "not_yet_valid"
	ProofInvalid         ErrorCode = "proof_invalid"
	ProofExpired         ErrorCode = "proof_expired"
	ProofMismatch        ErrorCode = "proof_mismatch"
	WrongHolder          ErrorCode = "wrong_holder"
	// UnsupportedIdentity is Go-only: a hybrid post-quantum or hardware
	// VaultysID, which the Go implementation cannot verify.
	UnsupportedIdentity ErrorCode = "unsupported_identity"
)

// Error is every refusal this package returns.
type Error struct {
	Code    ErrorCode
	Message string
}

func (e *Error) Error() string { return fmt.Sprintf("wag: %s: %s", e.Code, e.Message) }

// CodeOf returns the code of a refusal, or "" for any other error.
func CodeOf(err error) ErrorCode {
	var e *Error
	if errors.As(err, &e) {
		return e.Code
	}
	return ""
}

func refuse(code ErrorCode, message string) error { return &Error{Code: code, Message: message} }

const clockSkew = 5 // seconds, tolerated with another party

func seconds(t time.Time) float64 { return float64(t.UnixMilli()) / 1000 }

func hash64(data []byte) string {
	sum := sha256.Sum256(data)
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

// Thumbprint returns the `cnf.vid` value of a VaultysID: the base64url SHA-256
// of its public id in version 1. The caller's identity is left untouched.
//
// Only software Ed25519 identities are accepted. The Go VaultysID package parses
// a hybrid post-quantum id without complaint and would then panic on its
// signature, so it is refused here, before it can be trusted for anything.
func Thumbprint(id *vaultysid.VaultysID) (string, error) {
	if id == nil {
		return "", refuse(UnsupportedIdentity, "no identity")
	}
	if id.IsHardware() || len(id.KeyManager.GetPublicKey()) != 32 {
		return "", refuse(UnsupportedIdentity, "only Ed25519 VaultysIDs can be verified in Go")
	}
	// A copy, because changing an identity's version changes its DID.
	public, err := vaultysid.FromID(append([]byte(nil), id.ID()...), nil)
	if err != nil {
		return "", refuse(UnsupportedIdentity, err.Error())
	}
	if err := public.ToVersion(1); err != nil {
		return "", refuse(UnsupportedIdentity, err.Error())
	}
	return hash64(public.ID()), nil
}

// ReadOwnGrant tells the holder of a grant which server it is for, and the
// VaultysID thumbprint it is bound to ("" for none), which says whether that
// server will ask for a proof. It checks nothing: only that server can.
func ReadOwnGrant(assertion string) (audience, vid string, err error) {
	if _, err = readHeader(assertion, "oauth-wag+jwt"); err != nil {
		return "", "", err
	}
	raw, err := b64.DecodeString(strings.Split(assertion, ".")[1])
	claims, ok := parseObject(raw)
	if err != nil || !ok {
		return "", "", refuse(Malformed, "payload is not a JSON object")
	}
	aud := claims["aud"]
	if list, ok := asList(aud); ok && len(list) == 1 {
		aud = list[0]
	}
	if audience, ok = asString(aud); !ok {
		return "", "", refuse(MissingClaim, "missing claim: aud")
	}
	cnf, err := confirmation(claims)
	return audience, cnf.VID, err
}

// proofBody mirrors VaultysIdProofBody in packages/wag/src/proof.ts.
type proofBody struct {
	Type          string `msgpack:"type"`
	V             int    `msgpack:"v"`
	AssertionHash string `msgpack:"assertionHash"`
	ChallengeHash string `msgpack:"challengeHash"`
	Aud           string `msgpack:"aud"`
	JKT           string `msgpack:"jkt,omitempty"`
	IAT           int64  `msgpack:"iat"`
}

// SignProof signs the statement that ties a completed "wag" Challenger exchange
// to one grant and one authorization server.
//
// assertion is the grant exactly as it will be sent, challenge the completed
// certificate, and audience the server's issuer identifier. jkt, when set, is
// the DPoP key the access token should be bound to (see DPoPKey).
func SignProof(holder *vaultysid.VaultysID, assertion string, challenge []byte, audience, jkt string, now time.Time) (string, error) {
	return grant.Sign(holder, proofBody{
		Type:          "vaultysid_proof",
		V:             1,
		AssertionHash: hash64([]byte(assertion)),
		ChallengeHash: hash64(challenge),
		Aud:           audience,
		JKT:           jkt,
		IAT:           now.Unix(),
	})
}
