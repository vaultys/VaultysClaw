// Package grant verifies what the control plane signs with its VaultysID,
// offline, against its pinned public key alone (see Anchor): the envelope shared
// by rule sets, pushed settings, certificate statuses and the seal of a host
// grant, and the certificate-status exchange.
//
// The rights a host enforces are not here: see wag.VerifyHostGrant.
package grant

import (
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"

	"github.com/vaultys/vaultysid/go/pkg/vaultysid"
)

var (
	// ErrMalformed means the token is not a packcert envelope at all.
	ErrMalformed = errors.New("grant: malformed certificate token")
	// ErrBadSignature means the envelope is well-formed but was not signed by
	// the identity it was checked against. Never retry, never degrade to
	// unverified use — this is either the wrong trust anchor or a forgery.
	ErrBadSignature = errors.New("grant: signature verification failed")
	// ErrWrongType means the payload verified but is another kind of statement
	// than the one expected.
	ErrWrongType = errors.New("grant: signed statement of the wrong type")
)

// WireLimits mirrors packages/policy's ResourceLimits on the wire.
type WireLimits struct {
	MaxTokensPerDay    *int     `msgpack:"maxTokensPerDay"`
	MaxRequestsPerHour *int     `msgpack:"maxRequestsPerHour"`
	AllowedDomains     []string `msgpack:"allowedDomains"`
}

// WireScope mirrors packages/policy's CertScope on the wire. Optional fields
// are omitted by the TypeScript signer when unset, so every field here must
// tolerate being absent.
type WireScope struct {
	Resource        string `msgpack:"resource"`
	ResourcePattern string `msgpack:"resourcePattern"`
	MaxUses         *int   `msgpack:"maxUses"`
	Purpose         string `msgpack:"purpose"`
}

// unpack splits a packcert token into its msgpack body and raw signature.
//
// The envelope is base64( 4-byte-LE bodyLen | msgpack(body) | signature ),
// defined once in packages/policy/src/certs/codec.ts. Standard base64 with
// padding, matching Node's Buffer.toString("base64") there.
func unpack(token string) (body, signature []byte, err error) {
	combined, err := base64.StdEncoding.DecodeString(token)
	if err != nil {
		return nil, nil, fmt.Errorf("%w: invalid base64: %v", ErrMalformed, err)
	}
	if len(combined) < 5 {
		return nil, nil, fmt.Errorf("%w: token too short (%d bytes)", ErrMalformed, len(combined))
	}

	bodyLen := binary.LittleEndian.Uint32(combined[:4])
	// The declared length must leave room for itself and at least one
	// signature byte. An unsigned body would otherwise "verify" against an
	// empty signature on a permissive verifier.
	if uint64(len(combined)) <= uint64(4)+uint64(bodyLen) {
		return nil, nil, fmt.Errorf(
			"%w: declared body length %d leaves no signature in a %d-byte token",
			ErrMalformed, bodyLen, len(combined),
		)
	}

	return combined[4 : 4+bodyLen], combined[4+bodyLen:], nil
}

// Open verifies token's signature against serverID and returns the raw,
// still-encoded msgpack body.
//
// Exported so other packages can carry their own payload shapes inside the same
// signed envelope without reimplementing it — internal/rules signs rule sets
// this way (docs/PROXY_ARCHITECTURE.md §5.2.0). This package owns the envelope;
// callers own what is inside it.
//
// The returned bytes have had their signature checked and nothing else: the
// caller is responsible for decoding them and validating the result.
func Open(serverID *vaultysid.VaultysID, token string) ([]byte, error) {
	rawBody, signature, err := unpack(token)
	if err != nil {
		return nil, err
	}
	if err := serverID.VerifyChallenge(rawBody, signature); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrBadSignature, err)
	}
	return rawBody, nil
}
