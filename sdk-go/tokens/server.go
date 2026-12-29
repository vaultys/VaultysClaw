// Package tokens connects Go programs to the control plane's access tokens
// (docs/WAG_TOKENS.md §7.3), on both sides of a call:
//
//   - Guard protects an API or an MCP server;
//   - Source obtains tokens for calling one, renews them and proves them.
//
// It is the counterpart of packages/sdk's TokenGuard and TokenSource. The
// formats and their verification are in sdk-go/wag, which does no I/O.
package tokens

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	requestTimeout = 10 * time.Second
	maxAnswer      = 1 << 20
)

// authorizationServer is what one publishes about itself (RFC 8414).
type authorizationServer struct {
	Issuer                string `json:"issuer"`
	TokenEndpoint         string `json:"token_endpoint"`
	JWKSURI               string `json:"jwks_uri"`
	IntrospectionEndpoint string `json:"introspection_endpoint"`
	// ChallengeEndpoint is present when the server can check a VaultysID.
	ChallengeEndpoint string `json:"vaultysid_challenge_endpoint"`
	DID               string `json:"vaultysid_did"`
}

// remote is how this package talks to a server it relies on: https, bounded in
// time and size, and never sent on to another address.
type remote struct {
	client            *http.Client
	allowLoopbackHTTP bool
}

func newRemote(client *http.Client, allowLoopbackHTTP bool) remote {
	c := http.Client{}
	if client != nil {
		c = *client
	}
	c.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return remote{client: &c, allowLoopbackHTTP: allowLoopbackHTTP}
}

// checkURL refuses anything but https, except http on a loopback host when that
// was asked for.
func (r remote) checkURL(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return nil, fmt.Errorf("tokens: not an absolute URL: %q", raw)
	}
	if u.User != nil || u.Fragment != "" {
		return nil, fmt.Errorf("tokens: %q must have no credentials or fragment", raw)
	}
	host := u.Hostname()
	loopback := host == "localhost" || host == "127.0.0.1" || host == "::1"
	if u.Scheme == "https" || (u.Scheme == "http" && loopback && r.allowLoopbackHTTP) {
		return u, nil
	}
	return nil, fmt.Errorf("tokens: %q must use https", raw)
}

// do sends a request and returns the status and body.
func (r remote) do(ctx context.Context, method, target string, header http.Header, body string) (int, []byte, error) {
	if _, err := r.checkURL(target); err != nil {
		return 0, nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, target, strings.NewReader(body))
	if err != nil {
		return 0, nil, err
	}
	for name, values := range header {
		req.Header[name] = values
	}
	req.Header.Set("Accept", "application/json")
	res, err := r.client.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, maxAnswer))
	return res.StatusCode, raw, err
}

func (r remote) postForm(ctx context.Context, target string, form url.Values, header http.Header) (int, []byte, error) {
	h := header.Clone()
	if h == nil {
		h = http.Header{}
	}
	h.Set("Content-Type", "application/x-www-form-urlencoded")
	return r.do(ctx, http.MethodPost, target, h, form.Encode())
}

func (r remote) discover(ctx context.Context, issuer string) (*authorizationServer, error) {
	u, err := r.checkURL(issuer)
	if err != nil {
		return nil, err
	}
	origin, path := u.Scheme+"://"+u.Host, strings.TrimSuffix(u.EscapedPath(), "/")
	for _, location := range []string{
		origin + "/.well-known/oauth-authorization-server" + path,
		origin + path + "/.well-known/openid-configuration",
	} {
		status, raw, err := r.do(ctx, http.MethodGet, location, nil, "")
		if err != nil {
			return nil, err
		}
		if status == http.StatusNotFound {
			continue
		}
		var found authorizationServer
		if status != http.StatusOK || json.Unmarshal(raw, &found) != nil {
			return nil, fmt.Errorf("tokens: %s is unreadable (HTTP %d)", location, status)
		}
		// A document about another issuer says nothing about this one.
		if found.Issuer != issuer {
			return nil, fmt.Errorf("tokens: %s describes another issuer", location)
		}
		return &found, nil
	}
	return nil, fmt.Errorf("tokens: %s publishes no authorization server metadata", issuer)
}
