package vconn

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"github.com/vaultys/vaultysid/go/pkg/vaultysid"

	"github.com/vaultys/VaultysClaw/sdk-go/tokens"
	"github.com/vaultys/VaultysClaw/sdk-go/wag"
)

// Asking the control plane for tokens over the connection (docs/WAG_TOKENS.md
// §5.2). Together these methods make a ClientConn a tokens.Grants, so
// tokens.NewSource(conn, …) is usually all an application needs.

// ErrNotConnected is returned while there is no authenticated connection. Run
// reconnects on its own, so trying again later is the right reaction.
var ErrNotConnected = errors.New("vconn: not connected to the control plane")

const tokenTimeout = 10 * time.Second

type tokenSession struct {
	conn *websocket.Conn
	// challenge is the completed `auth` exchange exactly as this client last sent
	// it: what a proof made on this connection must cover.
	challenge []byte
	closed    chan struct{}

	mu      sync.Mutex
	waiting map[string]chan Envelope
}

// openTokenSession makes conn the one token requests use, and returns what ends
// that, failing the requests still waiting.
func (c *ClientConn) openTokenSession(conn *websocket.Conn, lastRound string) func() {
	challenge, _ := base64.StdEncoding.DecodeString(lastRound) // our own encoding
	s := &tokenSession{conn: conn, challenge: challenge, closed: make(chan struct{}), waiting: map[string]chan Envelope{}}
	c.tokMu.Lock()
	c.session = s
	c.tokMu.Unlock()
	return func() {
		c.tokMu.Lock()
		c.session = nil
		c.tokMu.Unlock()
		close(s.closed)
	}
}

func (c *ClientConn) tokenSession() (*tokenSession, error) {
	c.tokMu.Lock()
	defer c.tokMu.Unlock()
	if c.session == nil {
		return nil, ErrNotConnected
	}
	return c.session, nil
}

func (c *ClientConn) deliverTokenAnswer(env Envelope) {
	s, err := c.tokenSession()
	var ref struct {
		InReplyTo string `json:"inReplyTo"`
	}
	if err != nil || env.Decode(&ref) != nil {
		return
	}
	s.mu.Lock()
	answer := s.waiting[ref.InReplyTo]
	delete(s.waiting, ref.InReplyTo)
	s.mu.Unlock()
	if answer != nil {
		answer <- env // buffered, and sent to once
	}
}

func (c *ClientConn) askForToken(ctx context.Context, s *tokenSession, kind MessageType, payload, into any) error {
	ctx, cancel := context.WithTimeout(ctx, tokenTimeout)
	defer cancel()
	env, err := NewEnvelope(kind, payload)
	if err != nil {
		return err
	}
	answer := make(chan Envelope, 1)
	s.mu.Lock()
	s.waiting[env.MessageID] = answer
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.waiting, env.MessageID)
		s.mu.Unlock()
	}()
	if err := c.writeJSON(s.conn, env); err != nil {
		return err
	}
	select {
	case env := <-answer:
		if env.Type == MsgTokenFailed {
			var failed struct {
				Error  string `json:"error"`
				Reason string `json:"reason"`
			}
			if err := env.Decode(&failed); err != nil {
				return err
			}
			return &tokens.RequestError{Code: failed.Error, Description: failed.Reason}
		}
		return json.Unmarshal(env.Payload, into)
	case <-s.closed:
		return ErrNotConnected
	case <-ctx.Done():
		return ctx.Err()
	}
}

// ProofIdentity is the key this Actor proves its identity with.
func (c *ClientConn) ProofIdentity() *vaultysid.VaultysID { return c.cfg.Identity.VaultysID() }

// RequestGrant asks for a Workload Authorization Grant naming this Actor: a
// signed statement of who it is, usable once within 45 seconds. audience is the
// issuer URL of the authorization server it is for, which an admin must have
// registered, or "" for the control plane's own. scope is space-separated and
// can only narrow.
func (c *ClientConn) RequestGrant(ctx context.Context, audience, scope string) (string, error) {
	s, err := c.tokenSession()
	if err != nil {
		return "", err
	}
	return c.requestGrant(ctx, s, audience, scope)
}

func (c *ClientConn) requestGrant(ctx context.Context, s *tokenSession, audience, scope string) (string, error) {
	var issued struct {
		Assertion string `json:"assertion"`
	}
	err := c.askForToken(ctx, s, MsgWAGRequest, struct {
		Audience string `json:"audience,omitempty"`
		Scope    string `json:"scope,omitempty"`
	}{audience, scope}, &issued)
	return issued.Assertion, err
}

// RequestAccessToken returns an access token for a service that trusts our
// control plane. The connection's handshake is the VaultysID proof, so nothing
// goes over HTTP. With jkt the token is bound to that DPoP key, for HTTP.
// Without, it is bound to this VaultysID, for a peer that checks the signature
// of each message.
func (c *ClientConn) RequestAccessToken(ctx context.Context, resource, scope, jkt string) (*tokens.Response, error) {
	// One session throughout: a proof made for one connection is worth nothing on
	// the next.
	s, err := c.tokenSession()
	if err != nil {
		return nil, err
	}
	assertion, err := c.requestGrant(ctx, s, "", scope)
	if err != nil {
		return nil, err
	}
	audience, _, err := wag.ReadOwnGrant(assertion)
	if err != nil {
		return nil, err
	}
	proof, err := wag.SignProof(c.ProofIdentity(), assertion, s.challenge, audience, jkt, time.Now())
	if err != nil {
		return nil, err
	}
	var issued tokens.Response
	err = c.askForToken(ctx, s, MsgAccessTokenRequest, struct {
		Assertion string `json:"assertion"`
		Proof     string `json:"proof"`
		Resource  string `json:"resource"`
		Scope     string `json:"scope,omitempty"`
	}{assertion, proof, resource, scope}, &issued)
	if err != nil {
		return nil, err
	}
	return &issued, nil
}
