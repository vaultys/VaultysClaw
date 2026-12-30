package wag

import (
	"encoding/json"
	"time"

	"github.com/vaultys/vaultysid/go/pkg/vaultysid"

	"github.com/vaultys/VaultysClaw/sdk-go/authz"
)

// Assurance says how the agent was identified when the token was issued.
type Assurance string

const (
	// Vouched: a trusted platform says who the agent is.
	Vouched Assurance = "vouched"
	// Verified: the agent also proved it holds its VaultysID.
	Verified Assurance = "verified"
)

// Confirmation names the key a token is bound to. At most one field is set;
// neither means a plain bearer token.
type Confirmation struct {
	VID string // a VaultysID thumbprint: check with AssertHolder
	JKT string // a DPoP key thumbprint: check with VerifyDPoP
}

// AccessToken is a verified token.
type AccessToken struct {
	Issuer       string
	Subject      string
	Audience     string
	JTI          string
	IssuedAt     time.Time
	ExpiresAt    time.Time
	Assurance    Assurance
	Workspace    string
	Confirmation Confirmation
	// Certificates is what the token carries of the ledger, for authz.Resolve.
	Certificates []authz.Certificate
}

// VerifyOptions is what a verifier has pinned.
type VerifyOptions struct {
	Keys     *KeySet
	Issuer   string
	Audience string    // this resource
	Now      time.Time // time.Now() in production
}

// VerifyAccessToken checks a token offline.
//
// It says the token is genuine, not that its presenter owns it. Follow it with
// AssertHolder or VerifyDPoP, according to Confirmation.
func VerifyAccessToken(token string, opts VerifyOptions) (*AccessToken, error) {
	header, err := readHeader(token, "at+jwt")
	if err != nil {
		return nil, err
	}
	kid, _ := asString(header["kid"])
	key, err := opts.Keys.find(kid)
	if err != nil {
		return nil, err
	}
	claims, err := verifyJWS(token, key)
	if err != nil {
		return nil, err
	}

	t := &AccessToken{}
	if t.Issuer, err = claims.required("iss"); err != nil {
		return nil, err
	}
	if t.Issuer != opts.Issuer {
		return nil, refuse(UntrustedIssuer, "the token comes from another issuer")
	}
	if t.Audience, err = audience(claims, opts.Audience); err != nil {
		return nil, err
	}
	if t.IssuedAt, t.ExpiresAt, err = lifetime(claims, seconds(opts.Now)); err != nil {
		return nil, err
	}
	if t.Subject, err = claims.required("sub"); err != nil {
		return nil, err
	}
	extra, ok := parseObject(claims["vaultys"])
	if !ok {
		return nil, refuse(MissingClaim, "missing claim: vaultys")
	}
	assurance, _ := asString(extra["assurance"])
	t.Assurance = Assurance(assurance)
	if t.Assurance != Vouched && t.Assurance != Verified {
		return nil, refuse(Malformed, "unknown assurance level")
	}
	if t.Workspace, err = extra.optional("workspace"); err != nil {
		return nil, err
	}
	if t.JTI, err = claims.required("jti"); err != nil {
		return nil, err
	}
	if t.Confirmation, err = confirmation(claims); err != nil {
		return nil, err
	}
	if raw, present := claims["authorization_details"]; present {
		if t.Certificates, err = certificatesFromDetails(raw, t.Subject); err != nil {
			return nil, err
		}
	}
	return t, nil
}

// AssertHolder refuses unless presenter is the VaultysID the token is bound to.
// presenter must be an identity whose signature over the current message has
// just been checked.
func (t *AccessToken) AssertHolder(presenter *vaultysid.VaultysID) error {
	vid, err := Thumbprint(presenter)
	if err != nil {
		return err
	}
	if t.Confirmation.VID == "" || t.Confirmation.VID != vid {
		return refuse(WrongHolder, "the token is not bound to this VaultysID")
	}
	return nil
}

func audience(claims object, expected string) (string, error) {
	raw, present := claims["aud"]
	if !present {
		return "", refuse(MissingClaim, "missing claim: aud")
	}
	if list, ok := asList(raw); ok && len(list) == 1 {
		raw = list[0]
	}
	if aud, ok := asString(raw); ok && aud == expected {
		return aud, nil
	}
	return "", refuse(WrongAudience, "the token is for another recipient")
}

// lifetime allows no grace on exp: extending a token extends how long a revoked
// agent is believed.
func lifetime(claims object, now float64) (issued, expires time.Time, err error) {
	iat, err := claims.time("iat")
	if err != nil {
		return
	}
	exp, err := claims.time("exp")
	if err != nil {
		return
	}
	if exp <= now {
		err = refuse(Expired, "the token has expired")
		return
	}
	notBefore := iat
	if _, present := claims["nbf"]; present {
		var nbf float64
		if nbf, err = claims.time("nbf"); err != nil {
			return
		}
		notBefore = max(iat, nbf)
	}
	if notBefore-clockSkew > now {
		err = refuse(NotYetValid, "the token is not valid yet")
		return
	}
	return time.UnixMilli(int64(iat * 1000)), time.UnixMilli(int64(exp * 1000)), nil
}

// confirmation ignores members it does not know, as RFC 7800 §3.1 requires.
func confirmation(claims object) (Confirmation, error) {
	raw, present := claims["cnf"]
	if !present {
		return Confirmation{}, nil
	}
	cnf, ok := parseObject(raw)
	if !ok {
		return Confirmation{}, refuse(Malformed, "claim cnf must be an object")
	}
	_, hasVID := cnf["vid"]
	_, hasJKT := cnf["jkt"]
	vid, _ := asString(cnf["vid"])
	jkt, _ := asString(cnf["jkt"])
	// An empty or unreadable thumbprint must not read as "no key bound".
	if (hasVID && hasJKT) || (hasVID && vid == "") || (hasJKT && jkt == "") {
		return Confirmation{}, refuse(Malformed, "cnf must hold exactly one key")
	}
	return Confirmation{VID: vid, JKT: jkt}, nil
}

// certificatesFromDetails is the counterpart of packages/wag's function of the
// same name. Entries of another type are skipped. An entry of ours with anything
// missing, mistyped or unknown refuses the whole token: a constraint we cannot
// read is a constraint we would not apply.
func certificatesFromDetails(raw json.RawMessage, subject string) ([]authz.Certificate, error) {
	list, ok := asList(raw)
	if !ok {
		return nil, refuse(Malformed, "authorization_details must be an array")
	}
	certs := []authz.Certificate{}
	for _, item := range list {
		entry, ok := parseObject(item)
		if ok {
			if typ, isString := asString(entry["type"]); !isString || typ != "vaultysclaw_grant" {
				continue
			}
		}
		cert, readable := readGrant(entry)
		if !ok || !readable {
			return nil, refuse(Malformed, "unreadable vaultysclaw_grant entry")
		}
		cert.AgentDID = subject
		certs = append(certs, cert)
	}
	return certs, nil
}

func readGrant(entry object) (cert authz.Certificate, ok bool) {
	for _, name := range []string{"cert_id", "capabilities", "issued_at_ms", "expires_at_ms"} {
		if _, present := entry[name]; !present {
			return cert, false
		}
	}
	cert.Status = authz.StatusActive
	for name, raw := range entry {
		ok := true
		switch name {
		case "type":
		case "cert_id":
			cert.ID, ok = asString(raw)
		case "capabilities":
			var names []string
			names, ok = asStrings(raw)
			for _, c := range names {
				cert.Capabilities = append(cert.Capabilities, authz.Capability(c))
			}
		case "scope":
			cert.Scope, ok = readScope(raw)
		case "resource_limits":
			cert.ResourceLimits, ok = readLimits(raw)
		case "issued_at_ms":
			cert.IssuedAt, ok = asCount(raw)
		case "expires_at_ms":
			if string(raw) != "null" {
				var ms int64
				ms, ok = asCount(raw)
				cert.ExpiresAt = &ms
			}
		case "used_count":
			var n int64
			n, ok = asCount(raw)
			cert.UsedCount = int(n)
		default:
			ok = false
		}
		if !ok {
			return cert, false
		}
	}
	return cert, true
}

func readScope(raw json.RawMessage) (*authz.CertScope, bool) {
	o, ok := parseObject(raw)
	if !ok {
		return nil, false
	}
	scope := &authz.CertScope{}
	for name, value := range o {
		switch name {
		case "resource":
			scope.Resource, ok = asString(value)
		case "resourcePattern":
			scope.ResourcePattern, ok = asString(value)
		case "purpose":
			scope.Purpose, ok = asString(value)
		case "maxUses":
			scope.MaxUses, ok = asIntPointer(value)
		default:
			ok = false
		}
		if !ok {
			return nil, false
		}
	}
	return scope, true
}

func readLimits(raw json.RawMessage) (*authz.ResourceLimits, bool) {
	o, ok := parseObject(raw)
	if !ok {
		return nil, false
	}
	limits := &authz.ResourceLimits{}
	for name, value := range o {
		switch name {
		case "maxTokensPerDay":
			limits.MaxTokensPerDay, ok = asIntPointer(value)
		case "maxRequestsPerHour":
			limits.MaxRequestsPerHour, ok = asIntPointer(value)
		case "allowedDomains":
			limits.AllowedDomains, ok = asStrings(value)
		case "srt":
			_, ok = parseObject(value)
			limits.SRT = value
		default:
			ok = false
		}
		if !ok {
			return nil, false
		}
	}
	return limits, true
}

func asIntPointer(raw json.RawMessage) (*int, bool) {
	n, ok := asCount(raw)
	v := int(n)
	return &v, ok
}
