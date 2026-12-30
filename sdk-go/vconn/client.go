package vconn

import (
	"context"
	"fmt"
	"log/slog"
	"net/url"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"github.com/vaultys/VaultysClaw/sdk-go/identity"
	"github.com/vaultys/VaultysClaw/sdk-go/telemetry"
)

// ClientConfig configures the sensor-side connection.
type ClientConfig struct {
	CollectorURL string // e.g. "http://host:port" — ws(s):// is derived automatically
	Identity     *identity.Provider

	// Name and Version are sent in the register step (see MsgRegister) —
	// Name is typically the device's hostname or a configured name, shown
	// by both the standalone collector and the real control plane's
	// admin UI.
	Name    string
	Version string
	// Kind is the Actor kind declared in the register step — "openclaw",
	// "mcp", "sensor", "device", "proxy", or any future kind
	// (packages/controlplane/lib/actor-kinds.ts). It decides which capability
	// allow-list the control plane filters an approval against, and which
	// admin panel the Actor gets. Defaults to "openclaw", matching the control
	// plane's own default for an unset kind; the sensor sets "sensor"
	// explicitly.
	Kind string

	MaxQueueSize  int // bounded; oldest events dropped on overflow
	BatchSize     int
	BatchInterval time.Duration

	ReconnectBaseDelay time.Duration
	ReconnectMaxDelay  time.Duration

	// CapabilityStatePath persists the most recently granted capabilities (see
	// CapabilityState) so a process restart doesn't lose them. Empty disables
	// persistence entirely — capabilities then reset to ungranted on every run.
	CapabilityStatePath string
	// RequestedCapabilities is what to ask for via capability_request
	// (docs/CERTIFICATE_WEB_OF_TRUST.md §3.2b) whenever this client has none
	// granted yet, locally or from the control plane. Defaults to
	// ["process_read"], the only capability the sensor currently acts on.
	RequestedCapabilities []string

	// OnActorConfig, when set, is called with each actor_config push
	// (docs/PROXY_ARCHITECTURE.md §12). Nil ignores the message, which is the
	// right behaviour for a client that enforces nothing.
	//
	// The callback runs on the connection's read goroutine, so it must not
	// block: persist and return, and let whatever consumes the artefacts pick
	// them up on its own schedule.
	//
	// **A handler must treat the payload's two halves differently.** GrantToken
	// and RuleSetToken are signed and verifiable offline; KindConfig and Trust
	// are not authenticated at all. Acting on the unsigned half in a way that
	// could *reduce* enforcement hands anyone who can reach the socket the
	// ability to switch this host off — which is precisely the defect
	// docs/PROXY_ARCHITECTURE.md §9 records in the superseded implementation.
	OnActorConfig func(ActorConfigPayload)

	// ConfigRefresh, when set, says how often to ask for a fresh actor_config
	// while connected, on top of the pushes the control plane sends by itself.
	// Read on every BatchInterval tick, so a changed setting applies at once. See
	// ConfigRefreshInterval.
	ConfigRefresh func() time.Duration

	// Outbox, when set, lets a role ship its own message types without this
	// package knowing them. It is called on every BatchInterval tick, after
	// queued telemetry, and returns envelopes ready to send plus an ack that is
	// called once all of them were written to the socket. A failed write skips
	// the ack and drops the connection, so an Outbox backed by durable storage
	// re-offers the same envelopes after reconnecting — delivery is
	// at-least-once, and a receiver must tolerate duplicates.
	Outbox func() (msgs []Envelope, ack func())

	// OnCertStatusResponse, when set, receives each cert_status_response token
	// as it arrives, **unverified**. The token is signed by the control plane;
	// the handler must check it against its pinned anchor
	// (grant.VerifyStatusResponse) before relying on it. Requests go out through
	// Outbox. Runs on the read goroutine, like OnActorConfig: do not block.
	OnCertStatusResponse func(certToken string)

	Logger *slog.Logger
}

// ConfigRefreshInterval is how often a host that accepts rights up to
// maxStatusAgeSeconds old should renew them: a third of that, so that two
// attempts can fail first. Bounded, so that a tiny setting does not hammer the
// control plane and an unlimited one still notices a missed push within minutes.
func ConfigRefreshInterval(maxStatusAgeSeconds int) time.Duration {
	const shortest, longest = 15 * time.Second, 5 * time.Minute
	if maxStatusAgeSeconds < 0 {
		return longest
	}
	return min(max(time.Duration(maxStatusAgeSeconds)*time.Second/3, shortest), longest)
}

func (c *ClientConfig) setDefaults() {
	if c.Name == "" {
		// Neutral default now that this is a general-purpose SDK rather than
		// the sensor's own package — an Actor that doesn't name itself shows
		// up in the admin console as this, not as a sensor it isn't.
		c.Name = "vaultysclaw-actor"
	}
	if c.Version == "" {
		c.Version = "0.1.0"
	}
	if c.Kind == "" {
		c.Kind = "openclaw"
	}
	if c.MaxQueueSize <= 0 {
		c.MaxQueueSize = 1000
	}
	if c.BatchSize <= 0 {
		c.BatchSize = 50
	}
	if c.BatchInterval <= 0 {
		c.BatchInterval = 10 * time.Second
	}
	if c.ReconnectBaseDelay <= 0 {
		c.ReconnectBaseDelay = time.Second
	}
	if c.ReconnectMaxDelay <= 0 {
		c.ReconnectMaxDelay = 30 * time.Second
	}
	// Deliberately no default: an SDK that silently asks for a capability the
	// caller never named would be requesting authority on their behalf. An
	// empty list means "ask for nothing" — a valid state, and what a
	// telemetry-only Actor approved with zero capabilities actually holds.
	if c.Logger == nil {
		c.Logger = slog.Default()
	}
}

// ClientConn manages the sensor's connection to the collector: dial, run
// the real VaultysId handshake, wait out pending approval if needed, send
// telemetry once connected, and reconnect with capped backoff on any
// disconnect. A connection failure never crashes the sensor — the local
// queue stays bounded even if the collector is unreachable indefinitely.
type ClientConn struct {
	cfg   ClientConfig
	mu    sync.Mutex
	queue []telemetry.Event

	// capMu/capabilities track what the control plane has actually granted via a completed
	// service:"certificate" exchange (docs/CERTIFICATE_WEB_OF_TRUST.md §3.2b). Loaded from
	// cfg.CapabilityStatePath at construction and re-persisted on every cert_issued, so it
	// survives both reconnects and process restarts (see HasCapability) — it's a durable,
	// independently verifiable certificate, not a session-bound grant, so there's no need to
	// forget it just because the connection dropped.
	capMu        sync.Mutex
	capabilities map[string]bool

	// tokMu guards session: the live connection as far as token requests are
	// concerned, nil while there is none (see tokens.go).
	tokMu   sync.Mutex
	session *tokenSession

	// writeMu serializes writes to the active connection: sendLoop's ticker-driven telemetry
	// flushes and its background reader's cert-round replies both write to the same *websocket.Conn,
	// and gorilla/websocket allows at most one concurrent writer.
	writeMu sync.Mutex
}

func NewClientConn(cfg ClientConfig) *ClientConn {
	cfg.setDefaults()
	c := &ClientConn{cfg: cfg}
	state, err := loadCapabilityState(cfg.CapabilityStatePath)
	if err != nil {
		cfg.Logger.Warn("vconn: failed to load persisted capability state — starting ungranted", "error", err)
	} else if state != nil {
		c.setCapabilities(state.Capabilities)
		cfg.Logger.Info("vconn: restored persisted capabilities", "capabilities", state.Capabilities)
	}
	return c
}

// Enqueue adds an event to the bounded local queue, dropping the oldest
// queued event if already full.
func (c *ClientConn) Enqueue(evt telemetry.Event) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.queue) >= c.cfg.MaxQueueSize {
		c.queue = c.queue[1:]
	}
	c.queue = append(c.queue, evt)
}

// QueueLen reports the number of events currently queued (test/debug aid).
func (c *ClientConn) QueueLen() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.queue)
}

func (c *ClientConn) drain(max int) []telemetry.Event {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.queue) == 0 {
		return nil
	}
	n := max
	if n <= 0 || n > len(c.queue) {
		n = len(c.queue)
	}
	batch := make([]telemetry.Event, n)
	copy(batch, c.queue[:n])
	c.queue = c.queue[n:]
	return batch
}

// HasCapability reports whether the control plane has actually delivered the named capability
// via a completed certificate exchange on the current connection — e.g. cmd/sensor/poll.go gates
// reading local process info on HasCapability("process_read") rather than collecting anything
// before being granted it.
func (c *ClientConn) HasCapability(name string) bool {
	c.capMu.Lock()
	defer c.capMu.Unlock()
	return c.capabilities[name]
}

func (c *ClientConn) setCapabilities(names []string) {
	c.capMu.Lock()
	defer c.capMu.Unlock()
	c.capabilities = make(map[string]bool, len(names))
	for _, n := range names {
		c.capabilities[n] = true
	}
}

// hasAnyCapability reports whether anything at all has been granted yet —
// used to decide whether to proactively ask the control plane for
// RequestedCapabilities rather than silently waiting on an admin.
func (c *ClientConn) hasAnyCapability() bool {
	c.capMu.Lock()
	defer c.capMu.Unlock()
	return len(c.capabilities) > 0
}

func (c *ClientConn) writeJSON(conn *websocket.Conn, v any) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	return conn.WriteJSON(v)
}

// Run connects (and reconnects with capped exponential backoff on any
// failure or disconnect) until ctx is cancelled.
func (c *ClientConn) Run(ctx context.Context) {
	backoff := c.cfg.ReconnectBaseDelay
	for ctx.Err() == nil {
		everConnected, err := c.connectAndServe(ctx)
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			c.cfg.Logger.Warn("vconn: connection attempt ended", "error", err)
		}
		if everConnected {
			backoff = c.cfg.ReconnectBaseDelay
		}

		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}

		if !everConnected {
			backoff *= 2
			if backoff > c.cfg.ReconnectMaxDelay {
				backoff = c.cfg.ReconnectMaxDelay
			}
		}
	}
}

// connectAndServe dials, runs the handshake (including waiting out
// pending approval if needed), and then sends telemetry until the
// connection drops or ctx is cancelled. everConnected reports whether
// auth_complete was ever reached, so the caller can decide whether to
// reset its backoff.
func (c *ClientConn) connectAndServe(ctx context.Context) (everConnected bool, err error) {
	wsURL, err := toWebSocketURL(c.cfg.CollectorURL)
	if err != nil {
		return false, err
	}

	dialer := websocket.Dialer{HandshakeTimeout: 10 * time.Second}
	conn, _, err := dialer.DialContext(ctx, wsURL, nil)
	if err != nil {
		return false, fmt.Errorf("dial: %w", err)
	}
	defer conn.Close()
	// Reads below block for as long as an admin takes to approve: only closing
	// the connection lets a cancelled context end them.
	stopWatching := context.AfterFunc(ctx, func() { conn.Close() })
	defer stopWatching()

	// Declare ourselves first and wait for the server's reply — this is
	// packages/controlplane's actual protocol (lib/ws-server.ts's
	// handleConnection sends nothing at all until it receives "register";
	// handleRegister is what replies with the session id). Earlier this
	// unconditionally read an unsolicited "hello" before sending register,
	// which only the now-superseded standalone reference collector
	// (internal/vconn/server.go) ever sent — against the real control
	// plane that first read simply hung forever, since nothing arrives
	// until the server has something to react to.
	regEnv, err := NewEnvelope(MsgRegister, RegisterPayload{Name: c.cfg.Name, Version: c.cfg.Version, Kind: c.cfg.Kind})
	if err != nil {
		return false, err
	}
	if err := conn.WriteJSON(regEnv); err != nil {
		return false, fmt.Errorf("sending register: %w", err)
	}
	var regAck Envelope
	if err := conn.ReadJSON(&regAck); err != nil {
		return false, fmt.Errorf("reading register ack: %w", err)
	}
	if regAck.Type != MsgAuthChallenge {
		return false, fmt.Errorf("unexpected message type %q after register", regAck.Type)
	}
	var ackPayload AuthChallengePayload
	if err := regAck.Decode(&ackPayload); err != nil {
		return false, fmt.Errorf("decoding register ack: %w", err)
	}
	sessionID := ackPayload.SessionID

	hs := NewHandshake(c.cfg.Identity.VaultysID())
	initB64, err := hs.Start()
	if err != nil {
		return false, err
	}
	lastRound := initB64
	initEnv, err := NewEnvelope(MsgAuthChallenge, AuthChallengePayload{SessionID: sessionID, Data: initB64})
	if err != nil {
		return false, err
	}
	if err := conn.WriteJSON(initEnv); err != nil {
		return false, fmt.Errorf("sending init: %w", err)
	}

	// Ask for RequestedCapabilities the moment there's an authenticated channel to ask over —
	// as soon as registration is merely pending (so an admin sees what's wanted while deciding)
	// if nothing's granted yet, or right after auth_complete for a known Actor that still has
	// none. Sent at most once per connection attempt; a no-op once something's already granted,
	// whether restored from disk or from an earlier round on this same connection.
	requestedCaps := false
	sendCapabilityRequest := func() {
		if requestedCaps || c.hasAnyCapability() {
			return
		}
		requestedCaps = true
		req, err := NewEnvelope(MsgCapabilityRequest, CapabilityRequestPayload{RequestedCapabilities: c.cfg.RequestedCapabilities})
		if err != nil {
			c.cfg.Logger.Warn("vconn: encoding capability_request failed", "error", err)
			return
		}
		if err := conn.WriteJSON(req); err != nil {
			c.cfg.Logger.Warn("vconn: sending capability_request failed", "error", err)
			return
		}
		c.cfg.Logger.Info("vconn: requested capabilities — none granted yet", "requested", c.cfg.RequestedCapabilities)
	}

handshakeLoop:
	for {
		var env Envelope
		if err := conn.ReadJSON(&env); err != nil {
			return false, fmt.Errorf("reading message: %w", err)
		}
		switch env.Type {
		case MsgAuthChallenge:
			var payload AuthChallengePayload
			if err := env.Decode(&payload); err != nil {
				return false, fmt.Errorf("decoding handshake payload: %w", err)
			}
			nextB64, err := hs.Accept(payload.Data)
			if err != nil {
				return false, fmt.Errorf("handshake failed: %w", err)
			}
			if nextB64 != "" {
				resp, err := NewEnvelope(MsgAuthChallenge, AuthChallengePayload{SessionID: sessionID, Data: nextB64})
				if err != nil {
					return false, err
				}
				if err := conn.WriteJSON(resp); err != nil {
					return false, fmt.Errorf("sending handshake response: %w", err)
				}
				lastRound = nextB64
			}
		case MsgPendingApproval:
			var payload PendingApprovalPayload
			_ = env.Decode(&payload)
			c.cfg.Logger.Info("vconn: awaiting operator approval", "did", payload.DID)
			// keep waiting — the collector holds this connection open and
			// will send auth_complete or auth_failed once decided.
			sendCapabilityRequest()
		case MsgRegistrationPending:
			var payload RegistrationPendingPayload
			_ = env.Decode(&payload)
			c.cfg.Logger.Info("vconn: awaiting operator approval", "registrationId", payload.RegistrationID, "message", payload.Message)
			// same as MsgPendingApproval, above — the real control plane's
			// naming for the same "handshake ok, awaiting admin" state.
			sendCapabilityRequest()
		case MsgRegistrationApproved:
			var payload RegistrationApprovedPayload
			_ = env.Decode(&payload)
			c.cfg.Logger.Info("vconn: registration approved", "registrationId", payload.RegistrationID)
			// informational only — auth_complete (next message) is what
			// actually ends the handshake loop.
		case MsgAuthComplete:
			var payload AuthCompletePayload
			_ = env.Decode(&payload)
			c.cfg.Logger.Info("vconn: connected", "did", payload.DID)
			// A known Actor reconnecting lands here directly, skipping the pending-approval
			// cases above entirely — if it still has nothing granted (e.g. its very first
			// registration was approved with no capabilities), ask now rather than staying
			// silent forever.
			sendCapabilityRequest()
			break handshakeLoop
		case MsgAuthFailed:
			var payload AuthFailedPayload
			_ = env.Decode(&payload)
			return false, fmt.Errorf("connection refused: %s", payload.Reason)
		default:
			return false, fmt.Errorf("unexpected message type %q", env.Type)
		}
	}

	stopWatching()
	defer c.openTokenSession(conn, lastRound)()
	return true, c.sendLoop(ctx, conn)
}

// sendLoop batches and sends queued telemetry on cfg.BatchInterval, and
// detects disconnection via a background reader (gorilla/websocket supports
// one concurrent reader alongside this loop's writes — both the reader's
// cert-round replies and the ticker's telemetry flushes go through
// writeJSON, which serializes them against each other).
func (c *ClientConn) sendLoop(ctx context.Context, conn *websocket.Conn) error {
	readErrCh := make(chan error, 1)
	go func() {
		// certHS is only ever touched from this single goroutine — no lock needed.
		var certHS *CertHandshake
		for {
			var env Envelope
			if err := conn.ReadJSON(&env); err != nil {
				readErrCh <- err
				return
			}
			switch env.Type {
			case MsgCertChallenge:
				certHS = c.handleCertChallenge(conn, env, certHS)
			case MsgCertIssued:
				var payload CertIssuedPayload
				_ = env.Decode(&payload)
				c.setCapabilities(payload.Capabilities)
				if err := saveCapabilityState(c.cfg.CapabilityStatePath, CapabilityState{
					CertID:       payload.CertID,
					Certificate:  payload.Certificate,
					Capabilities: payload.Capabilities,
				}); err != nil {
					c.cfg.Logger.Warn("vconn: failed to persist capability state", "error", err)
				}
				c.cfg.Logger.Info("vconn: certificate delivered", "certId", payload.CertID, "capabilities", payload.Capabilities)
				certHS = nil
			case MsgActorConfig:
				var payload ActorConfigPayload
				if err := env.Decode(&payload); err != nil {
					// A push that cannot be decoded must not partially apply:
					// half a policy is a policy nobody authored.
					c.cfg.Logger.Warn("vconn: actor_config could not be decoded; keeping the current configuration", "error", err)
					break
				}
				if c.cfg.OnActorConfig != nil {
					c.cfg.OnActorConfig(payload)
				}
			case MsgCertStatusResponse:
				var payload CertStatusPayload
				if err := env.Decode(&payload); err != nil || payload.CertToken == "" {
					c.cfg.Logger.Warn("vconn: malformed cert_status_response ignored", "error", err)
					break
				}
				if c.cfg.OnCertStatusResponse != nil {
					c.cfg.OnCertStatusResponse(payload.CertToken)
				}
			case MsgWAGIssued, MsgAccessTokenIssued, MsgTokenFailed:
				c.deliverTokenAnswer(env)
			case MsgCertFailed:
				var payload CertFailedPayload
				_ = env.Decode(&payload)
				c.cfg.Logger.Warn("vconn: certificate exchange failed", "reason", payload.Reason)
				certHS = nil
			default:
				// Nothing else expected from the control plane post-connect; ignored.
			}
		}
	}()

	ticker := time.NewTicker(c.cfg.BatchInterval)
	defer ticker.Stop()
	configAskedAt := time.Now() // the control plane pushes one on connect

	for {
		select {
		case <-ctx.Done():
			return nil
		case err := <-readErrCh:
			return fmt.Errorf("connection closed: %w", err)
		case <-ticker.C:
			if err := c.flushOnce(conn); err != nil {
				return err
			}
			if err := c.flushOutbox(conn); err != nil {
				return err
			}
			if c.cfg.ConfigRefresh != nil && time.Since(configAskedAt) >= c.cfg.ConfigRefresh() {
				configAskedAt = time.Now()
				env, err := NewEnvelope(MsgActorConfigRequest, struct{}{})
				if err != nil {
					return err
				}
				if err := c.writeJSON(conn, env); err != nil {
					return fmt.Errorf("asking for a fresh configuration: %w", err)
				}
			}
		}
	}
}

// handleCertChallenge advances (or starts) the certificate sub-protocol by one round, replying
// on the same connection. Returns the handshake to carry into the next round (nil once the
// exchange has failed and should be abandoned).
func (c *ClientConn) handleCertChallenge(conn *websocket.Conn, env Envelope, certHS *CertHandshake) *CertHandshake {
	var payload CertChallengePayload
	if err := env.Decode(&payload); err != nil {
		c.cfg.Logger.Warn("vconn: malformed cert_challenge", "error", err)
		return certHS
	}

	var nextB64 string
	var err error
	if certHS == nil {
		certHS = NewCertHandshake(c.cfg.Identity.VaultysID())
		nextB64, err = certHS.Start()
	} else {
		nextB64, err = certHS.Accept(payload.Data)
	}
	if err != nil {
		c.cfg.Logger.Warn("vconn: certificate handshake failed", "error", err)
		return nil
	}
	if nextB64 == "" {
		return certHS
	}

	resp, err := NewEnvelope(MsgCertChallenge, CertChallengePayload{SessionID: payload.SessionID, Data: nextB64})
	if err != nil {
		c.cfg.Logger.Warn("vconn: encoding cert_challenge response failed", "error", err)
		return certHS
	}
	if err := c.writeJSON(conn, resp); err != nil {
		c.cfg.Logger.Warn("vconn: sending cert_challenge response failed", "error", err)
	}
	return certHS
}

func (c *ClientConn) flushOnce(conn *websocket.Conn) error {
	for {
		batch := c.drain(c.cfg.BatchSize)
		if len(batch) == 0 {
			return nil
		}
		env, err := NewEnvelope(MsgSensorTelemetry, SensorTelemetryPayload{Events: batch})
		if err != nil {
			return err
		}
		env.AgentID = c.cfg.Identity.VaultysID().DID()
		if err := c.writeJSON(conn, env); err != nil {
			return fmt.Errorf("sending telemetry: %w", err)
		}
		if len(batch) < c.cfg.BatchSize {
			return nil
		}
	}
}

// flushOutbox sends whatever the role's Outbox offers, acking only after every
// envelope was written.
func (c *ClientConn) flushOutbox(conn *websocket.Conn) error {
	if c.cfg.Outbox == nil {
		return nil
	}
	msgs, ack := c.cfg.Outbox()
	did := c.cfg.Identity.VaultysID().DID()
	for _, env := range msgs {
		env.AgentID = did
		if err := c.writeJSON(conn, env); err != nil {
			return fmt.Errorf("sending %s: %w", env.Type, err)
		}
	}
	if ack != nil {
		ack()
	}
	return nil
}

// toWebSocketURL derives a ws(s):// URL (at path /ws) from an http(s)://
// collector URL, passing ws(s):// URLs through unchanged.
func toWebSocketURL(collectorURL string) (string, error) {
	u, err := url.Parse(collectorURL)
	if err != nil {
		return "", fmt.Errorf("vconn: parsing collector URL: %w", err)
	}
	switch u.Scheme {
	case "http":
		u.Scheme = "ws"
	case "https":
		u.Scheme = "wss"
	case "ws", "wss":
		// already correct
	default:
		return "", fmt.Errorf("vconn: unsupported collector URL scheme %q", u.Scheme)
	}
	u.Path = "/ws"
	return u.String(), nil
}
