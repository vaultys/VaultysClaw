package vconn

import (
	"context"
	"encoding/base64"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/vaultys/VaultysClaw/sdk-go/grant"
	"github.com/vaultys/VaultysClaw/sdk-go/tokens"
)

// A ClientConn is where a tokens.Source gets its grants.
var _ tokens.Grants = (*ClientConn)(nil)

// TestClient_Tokens drives token requests against a mock control plane: answers
// out of order, a refusal, a proof over the right bytes, and a lost connection.
func TestClient_Tokens(t *testing.T) {
	serverID, agentID := newTestIdentity(t), newTestIdentity(t)
	enc := base64.RawURLEncoding.EncodeToString
	assertion := enc([]byte(`{"typ":"oauth-wag+jwt","alg":"ES256","kid":"k"}`)) + "." +
		enc([]byte(`{"aud":"https://cp.example","cnf":{"vid":"x"}}`)) + ".sig"
	upgrader := websocket.Upgrader{}
	httpSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		send := func(kind MessageType, payload any) {
			env, _ := NewEnvelope(kind, payload)
			_ = conn.WriteJSON(env)
		}
		var env Envelope
		_ = conn.ReadJSON(&env) // register
		send(MsgAuthChallenge, AuthChallengePayload{SessionID: "s"})
		hs := NewHandshake(serverID.VaultysID())
		for !hs.IsComplete() {
			var p AuthChallengePayload
			if conn.ReadJSON(&env) != nil || env.Decode(&p) != nil {
				return
			}
			next, err := hs.Accept(p.Data)
			if err != nil {
				t.Errorf("handshake: %v", err)
				return
			}
			if next != "" {
				send(MsgAuthChallenge, AuthChallengePayload{SessionID: "s", Data: next})
			}
		}
		send(MsgAuthComplete, AuthCompletePayload{DID: agentID.DID()})

		for {
			if conn.ReadJSON(&env) != nil {
				return
			}
			var p struct{ Audience, Scope, Proof, Resource string }
			_ = env.Decode(&p)
			switch {
			case env.Type == MsgWAGRequest && p.Audience == "https://unknown.example":
				send(MsgTokenFailed, map[string]string{"inReplyTo": env.MessageID, "error": "invalid_target", "reason": "Unknown"})
			case env.Type == MsgWAGRequest && p.Audience == "https://hang.example":
				return // lose the connection instead of answering
			case env.Type == MsgWAGRequest:
				send(MsgWAGIssued, map[string]any{"inReplyTo": "someone-else", "assertion": "wrong"})
				send(MsgWAGIssued, map[string]any{"inReplyTo": env.MessageID, "assertion": assertion, "expiresIn": 45})
			case env.Type == MsgActorConfigRequest:
				send(MsgActorConfig, map[string]any{"grantToken": "fresh"})
			case env.Type == MsgAccessTokenRequest:
				if _, err := grant.Open(agentID.VaultysID(), p.Proof); err != nil {
					t.Errorf("proof: %v", err)
				}
				send(MsgAccessTokenIssued, map[string]any{"inReplyTo": env.MessageID, "access_token": "at:" + p.Resource, "token_type": "VaultysID", "expires_in": 60})
			}
		}
	}))
	defer httpSrv.Close()

	renewed := make(chan string, 100)
	client := NewClientConn(ClientConfig{
		BatchInterval: 10 * time.Millisecond,
		ConfigRefresh: func() time.Duration { return 0 },
		OnActorConfig: func(p ActorConfigPayload) {
			select {
			case renewed <- *p.GrantToken:
			default:
			}
		},
		CollectorURL: httpSrv.URL, Identity: agentID, Name: "a", Kind: "openclaw",
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := client.RequestGrant(ctx, "", ""); !errors.Is(err, ErrNotConnected) {
		t.Fatalf("before connecting: got %v", err)
	}
	go client.Run(ctx)
	for {
		if _, err := client.tokenSession(); err == nil {
			break
		}
		if ctx.Err() != nil {
			t.Fatal("never connected")
		}
		time.Sleep(5 * time.Millisecond)
	}

	if got, err := client.RequestGrant(ctx, "", ""); err != nil || got != assertion {
		t.Fatalf("grant: %q, %v", got, err)
	}
	token, err := tokens.NewSource(client, tokens.SourceOptions{}).
		Token(ctx, tokens.Request{Resource: "https://api.example", BindToVaultysID: true})
	if err != nil || token.Value != "at:https://api.example" || token.Type != "VaultysID" {
		t.Fatalf("token: %+v, %v", token, err)
	}
	select {
	case got := <-renewed:
		if got != "fresh" {
			t.Fatalf("renewed grant: %q", got)
		}
	case <-ctx.Done():
		t.Fatal("the configuration was never renewed")
	}
	var refused *tokens.RequestError
	if _, err := client.RequestGrant(ctx, "https://unknown.example", ""); !errors.As(err, &refused) || refused.Code != "invalid_target" {
		t.Fatalf("refusal: %v", err)
	}
	if _, err := client.RequestGrant(ctx, "https://hang.example", ""); !errors.Is(err, ErrNotConnected) {
		t.Fatalf("lost connection: %v", err)
	}
}

// A server that never answers, as while an admin has yet to approve.
func TestClient_StopsWhileWaiting(t *testing.T) {
	accepted := make(chan struct{})
	upgrader := websocket.Upgrader{}
	httpSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		close(accepted)
		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				return
			}
		}
	}))
	defer httpSrv.Close()

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan struct{})
	go func() {
		defer close(done)
		NewClientConn(ClientConfig{
			CollectorURL: httpSrv.URL, Identity: newTestIdentity(t), Name: "a", Kind: "harness",
			Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		}).Run(ctx)
	}()
	<-accepted
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return once cancelled")
	}
}

func TestConfigRefreshInterval(t *testing.T) {
	for age, want := range map[int]time.Duration{
		-1: 5 * time.Minute, 0: 15 * time.Second, 30: 15 * time.Second, 300: 100 * time.Second, 86400: 5 * time.Minute,
	} {
		if got := ConfigRefreshInterval(age); got != want {
			t.Errorf("%d: got %s, want %s", age, got, want)
		}
	}
}
