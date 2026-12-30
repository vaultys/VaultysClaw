package wag

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/vaultys/vaultysid/go/pkg/vaultysid"
	"github.com/vmihailenco/msgpack/v5"

	"github.com/vaultys/VaultysClaw/sdk-go/grant"
)

// hostClockTolerance is packages/wag's HOST_CLOCK_TOLERANCE.
const hostClockTolerance = 5 * time.Minute

// ErrOldGrant is returned for what a host held before host grants existed: a
// signed certificate. It is replaced as soon as the host connects.
var ErrOldGrant error = &Error{Code: WrongType, Message: "not a host grant; if it dates from an older version, it is replaced the next time this host connects to an up-to-date control plane"}

// hostSeal is the control plane's statement over one token.
type hostSeal struct {
	Type      string `msgpack:"type"`
	V         int    `msgpack:"v"`
	Subject   string `msgpack:"sub"`
	TokenHash string `msgpack:"tokenHash"`
	Keys      string `msgpack:"keys"`
	IssuedAt  int64  `msgpack:"issuedAt"`
}

// HostGrant is what an Actor that enforces its own rights holds: the proxy, or
// the supervisor or hooks of a coding harness (docs/WAG_TOKENS.md §6.4).
//
// Certificates may be empty. That is a real answer, "you have no rights", and
// how a revocation reaches a host.
type HostGrant struct {
	AccessToken
	// SealedAt is how fresh the rights are, by the control plane's clock.
	SealedAt time.Time
}

// VerifyHostGrant checks a host's grant offline, against the pinned control
// plane and nothing else.
//
// It does not say how old a grant may be: that is the host's staleness setting,
// applied to SealedAt at each decision. Certificates carry their own expiry and
// authz.Resolve applies it.
func VerifyHostGrant(token string, controlPlane *vaultysid.VaultysID, now time.Time) (*HostGrant, error) {
	parts := strings.Split(token, "~")
	if len(parts) == 1 {
		return nil, ErrOldGrant
	}
	if len(parts) != 2 {
		return nil, refuse(Malformed, "a host grant has two parts")
	}

	raw, err := grant.Open(controlPlane, parts[1])
	if err != nil {
		return nil, refuse(BadSignature, "the seal is not the control plane's")
	}
	var seal hostSeal
	if err := msgpack.Unmarshal(raw, &seal); err != nil {
		return nil, refuse(Malformed, "unreadable seal")
	}
	if seal.Type != "host_grant" || seal.V != 1 {
		return nil, refuse(WrongType, "not the seal of a host grant")
	}
	if seal.TokenHash != hash64([]byte(parts[0])) {
		return nil, refuse(ProofMismatch, "the seal is for another token")
	}
	keys, err := ParseKeySet([]byte(seal.Keys))
	if err != nil {
		return nil, err
	}

	t, err := VerifyAccessToken(parts[0], VerifyOptions{
		Keys: keys, Issuer: controlPlane.DID(), Audience: seal.Subject,
		// A laptop's clock may be minutes slow. This also ends the grant that
		// much early, out of a year.
		Now: now.Add(hostClockTolerance),
	})
	if err != nil {
		return nil, err
	}
	if t.Subject != seal.Subject {
		return nil, refuse(WrongAudience, "the grant is for another host")
	}
	return &HostGrant{AccessToken: *t, SealedAt: time.UnixMilli(seal.IssuedAt)}, nil
}

// ErrOlderGrant means a genuine grant was overtaken by the one already held.
var ErrOlderGrant = errors.New("wag: this grant is older than the one held")

// AcceptHostGrant decides whether a grant just received may replace held, the
// content of the file it would overwrite ("" when there is none).
//
// It must verify and be for this host. It must also not be older than what is
// held: two pushes can cross, and a grant from before a revocation must not undo
// it. A held grant that does not verify protects nothing and is replaced.
func AcceptHostGrant(token, held string, controlPlane *vaultysid.VaultysID, holderDID string, now time.Time) (*HostGrant, error) {
	g, err := VerifyHostGrant(token, controlPlane, now)
	if err != nil {
		return nil, err
	}
	if g.Subject != holderDID {
		return nil, fmt.Errorf("wag: the grant is for %s, not for this host (%s)", g.Subject, holderDID)
	}
	if old, err := VerifyHostGrant(strings.TrimSpace(held), controlPlane, now); err == nil &&
		old.Subject == g.Subject && old.SealedAt.After(g.SealedAt) {
		return nil, ErrOlderGrant
	}
	return g, nil
}
