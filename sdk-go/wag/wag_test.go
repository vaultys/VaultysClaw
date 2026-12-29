package wag

import (
	"testing"
	"time"
)

func TestDPoPRoundTrip(t *testing.T) {
	now := time.Now()
	key, err := GenerateDPoPKey()
	if err != nil {
		t.Fatal(err)
	}
	proof, err := key.Sign("GET", "http://Example.com:80?x=1", "at", now)
	if err != nil {
		t.Fatal(err)
	}
	req := DPoPRequest{Method: "GET", URL: "http://example.com/", AccessToken: "at", JKT: key.Thumbprint(), Now: now}
	if _, err := VerifyDPoP(proof, req); err != nil {
		t.Fatal(err)
	}
	// A bearer token has no key to compare with: that must never be a match.
	req.JKT = ""
	if _, err := VerifyDPoP(proof, req); CodeOf(err) != WrongHolder {
		t.Fatalf("got %v", err)
	}
}

func TestUnboundTokenHasNoHolder(t *testing.T) {
	if err := (&AccessToken{}).AssertHolder(nil); err == nil {
		t.Fatal("a nil presenter must be refused")
	}
}

func TestMissingKeySet(t *testing.T) {
	f, opts := load(t)
	opts.Keys = nil
	if _, err := VerifyAccessToken(f.AccessTokens[0].Token, opts); CodeOf(err) != UnknownKey {
		t.Fatalf("got %v", err)
	}
	for _, bad := range []string{`null`, `{}`, `{"keys":null}`, `{"keys":[null]}`, `x`} {
		if _, err := ParseKeySet([]byte(bad)); CodeOf(err) != Malformed {
			t.Fatalf("%s: got %v", bad, err)
		}
	}
}

func FuzzVerifyAccessToken(f *testing.F) {
	f.Add("a.b.c")
	f.Add("e30.e30.")
	f.Fuzz(func(t *testing.T, token string) {
		if _, err := VerifyAccessToken(token, VerifyOptions{Now: time.Unix(0, 0)}); err == nil {
			t.Fatal("accepted without a key set")
		}
	})
}
