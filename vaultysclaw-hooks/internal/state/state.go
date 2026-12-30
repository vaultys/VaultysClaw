// Package state is everything vaultysclaw-hooks reads from disk: where its
// files live on each OS, its local configuration, and the signed policy
// artefacts a decision is taken from.
//
// There is no daemon and no socket. Every hook invocation reads and verifies
// these files itself, which is what keeps the package portable — a file works
// the same on macOS, Linux and Windows, a unix socket does not.
package state

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/user"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/vaultys/VaultysClaw/sdk-go/authz"
	"github.com/vaultys/VaultysClaw/sdk-go/grant"
	"github.com/vaultys/VaultysClaw/sdk-go/rules"
	"github.com/vaultys/VaultysClaw/sdk-go/toolgate"
	"github.com/vaultys/VaultysClaw/sdk-go/wag"
)

// File names inside a state directory. The token and anchor names match
// vaultysclaw-sensor's, so an artefact provisioned for one works for the other.
const (
	ConfigFile   = "config.json"
	AnchorFile   = "control-plane-anchor.json"
	GrantFile    = "grant.token"
	RulesFile    = "rules.token"
	SpoolFile    = "audit.jsonl"
	IdentityFile = "identity.key"
	AgentFile    = "agent.json"
)

// Scope is where hooks are installed and where their state lives.
type Scope string

const (
	// ScopeMachine installs into each harness's admin-managed settings and keeps
	// state in a system directory. Needs administrator rights, and is the only
	// scope that resists an agent editing its own configuration.
	ScopeMachine Scope = "machine"
	// ScopeUser installs into the current user's settings. For development and
	// trials: anything running as that user can undo it.
	ScopeUser Scope = "user"
)

// ParseScope validates a --scope flag.
func ParseScope(s string) (Scope, error) {
	switch Scope(strings.ToLower(strings.TrimSpace(s))) {
	case ScopeMachine:
		return ScopeMachine, nil
	case ScopeUser, "":
		return ScopeUser, nil
	}
	return "", fmt.Errorf("unknown scope %q (want machine or user)", s)
}

// DefaultDir is the state directory for a scope on this OS.
func DefaultDir(scope Scope) (string, error) {
	if scope == ScopeMachine {
		switch runtime.GOOS {
		case "darwin":
			return "/Library/Application Support/VaultysClaw/hooks", nil
		case "windows":
			base := os.Getenv("ProgramData")
			if base == "" {
				base = `C:\ProgramData`
			}
			return filepath.Join(base, "VaultysClaw", "hooks"), nil
		default:
			return "/etc/vaultysclaw/hooks", nil
		}
	}
	base, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(base, "vaultysclaw-hooks"), nil
}

// Paths are the files one invocation uses.
type Paths struct {
	Dir    string
	Config string
	Anchor string
	Grant  string
	Rules  string
	// Identity is this host's VaultysId secret, and Agent the control-plane
	// coordinates written by `enroll`. Both are read by the agent only.
	Identity string
	Agent    string
	// Spool is the audit file this process appends to. It lives outside Dir,
	// because a machine-scope Dir is deliberately not writable by the user the
	// harness runs as — and the hook runs as that user. SpoolDir is the
	// directory the agent drains, which at machine scope holds one file per
	// user.
	Spool    string
	SpoolDir string
}

// PathsFor lays out the files for a scope and state directory.
func PathsFor(scope Scope, dir string) Paths {
	spoolDir := SpoolDir(scope)
	return Paths{
		Dir:      dir,
		Config:   filepath.Join(dir, ConfigFile),
		Anchor:   filepath.Join(dir, AnchorFile),
		Grant:    filepath.Join(dir, GrantFile),
		Rules:    filepath.Join(dir, RulesFile),
		Identity: filepath.Join(dir, IdentityFile),
		Agent:    filepath.Join(dir, AgentFile),
		Spool:    filepath.Join(spoolDir, spoolName(scope)),
		SpoolDir: spoolDir,
	}
}

// SpoolDir is where audit spools live for a scope.
//
// Machine scope uses one shared, sticky, world-writable directory, so every
// user's hook can append to its own file and the agent — running as a service —
// can drain them all. User scope keeps it in the user's cache.
func SpoolDir(scope Scope) string {
	if scope == ScopeMachine {
		switch runtime.GOOS {
		case "darwin":
			return "/Library/Logs/VaultysClaw/hooks"
		case "windows":
			base := os.Getenv("ProgramData")
			if base == "" {
				base = `C:\ProgramData`
			}
			return filepath.Join(base, "VaultysClaw", "hooks-spool")
		default:
			return "/var/log/vaultysclaw-hooks"
		}
	}
	base, err := os.UserCacheDir()
	if err != nil || base == "" {
		base = os.TempDir()
	}
	return filepath.Join(base, "vaultysclaw-hooks")
}

func spoolName(scope Scope) string {
	if scope != ScopeMachine {
		return SpoolFile
	}
	who := "user"
	if u, err := user.Current(); err == nil && u.Username != "" {
		who = u.Username
	}
	// Usernames may carry a domain ("CORP\alice") — keep the file name flat.
	who = strings.NewReplacer("\\", "_", "/", "_", ":", "_").Replace(who)
	return "audit-" + who + ".jsonl"
}

// Mode is how a decision is applied.
type Mode string

const (
	// ModeObserve decides and records, and never blocks. The default.
	ModeObserve Mode = "observe"
	// ModeEnforce blocks what the policy refuses, and fails closed: a decision
	// point this package cannot evaluate is refused, not waved through.
	ModeEnforce Mode = "enforce"
)

// Config is the local, unsigned configuration. Like the safety floor it may
// only make things stricter than the signed policy — nothing here can grant.
type Config struct {
	Mode Mode `json:"mode"`
	// MaxStatusAgeSeconds bounds how old the grant may be when it backs a
	// decision. Same meaning as everywhere else in VaultysClaw: 0 is the
	// strictest (nothing cached is acceptable), negative is unbounded.
	MaxStatusAgeSeconds int `json:"maxStatusAgeSeconds"`
	// FailClosed denies governed calls once the status is stale.
	FailClosed bool `json:"failClosed"`
	// FloorPaths replaces toolgate.DefaultFloorPaths when non-empty.
	FloorPaths []string `json:"floorPaths,omitempty"`
}

// DefaultConfig is what an absent config file means.
//
// Observe mode, and an unbounded age: with no agent running to renew the grant, a
// bound would turn every decision into "stale" noise in the audit trail.
func DefaultConfig() Config {
	return Config{Mode: ModeObserve, MaxStatusAgeSeconds: -1, FailClosed: true}
}

// LoadConfig reads the config file, or returns DefaultConfig when it is absent.
func LoadConfig(path string) (Config, error) {
	cfg := DefaultConfig()
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return cfg, nil
	}
	if err != nil {
		return cfg, err
	}
	if err := json.Unmarshal(data, &cfg); err != nil {
		return DefaultConfig(), fmt.Errorf("state: parsing %s: %w", path, err)
	}
	switch cfg.Mode {
	case ModeObserve, ModeEnforce:
	case "":
		cfg.Mode = ModeObserve
	default:
		// An unknown mode is a typo or a newer config. Enforce is the only
		// reading that cannot widen anything — but it can break a fleet, so it
		// is reported rather than silently chosen.
		return cfg, fmt.Errorf("state: %s: unknown mode %q (want observe or enforce)", path, cfg.Mode)
	}
	return cfg, nil
}

// Policy is the verified signed policy in force.
type Policy struct {
	// Certs is empty both before provisioning and once every right is gone;
	// SyncedAt tells them apart.
	Certs []authz.Certificate
	Rules *rules.Set
	// SyncedAt is when the control plane last said so, by its own clock. Zero
	// when this host holds no grant.
	SyncedAt time.Time
	// AnchorDID is the control plane the artefacts were verified against;
	// empty when no anchor is pinned yet.
	AnchorDID string
}

// Provisioned reports whether this host holds a grant, even one without rights.
func (p Policy) Provisioned() bool { return !p.SyncedAt.IsZero() }

// LoadPolicy reads and verifies the anchor, grant and rule set.
//
// Missing files are not errors: an unprovisioned host has an empty policy,
// which authorizes nothing. A file that is present but does not verify *is* an
// error, and the caller must not fall back to an empty policy in its place —
// an unverifiable rule set dropped silently would drop every deny it carried.
func LoadPolicy(p Paths, now time.Time) (Policy, error) {
	anchor, err := grant.LoadAnchor(p.Anchor)
	if errors.Is(err, grant.ErrNoAnchor) {
		if exists(p.Grant) || exists(p.Rules) {
			return Policy{}, fmt.Errorf("state: signed artefacts present in %s but no control-plane anchor to verify them against", p.Dir)
		}
		return Policy{}, nil
	}
	if err != nil {
		return Policy{}, err
	}

	pol := Policy{AnchorDID: anchor.DID()}

	if token, err := readToken(p.Grant); err == nil {
		g, verr := wag.VerifyHostGrant(token, anchor.VaultysID(), now)
		if verr != nil {
			return Policy{}, fmt.Errorf("state: capability grant %s does not verify against %s: %w", p.Grant, anchor.DID(), verr)
		}
		pol.Certs = g.Certificates
		pol.SyncedAt = g.SealedAt
	} else if !errors.Is(err, os.ErrNotExist) {
		return Policy{}, err
	}

	if token, err := readToken(p.Rules); err == nil {
		set, verr := rules.VerifySet(anchor.VaultysID(), token)
		if verr != nil {
			return Policy{}, fmt.Errorf("state: rule set %s does not verify against %s: %w", p.Rules, anchor.DID(), verr)
		}
		// No attribution: the hook runs inside the harness it governs, so there
		// is one subject and no workload vocabulary to match a subject rule on.
		if err := set.Validate(false); err != nil {
			return Policy{}, fmt.Errorf("state: rule set %s: %w", p.Rules, err)
		}
		pol.Rules = set
	} else if !errors.Is(err, os.ErrNotExist) {
		return Policy{}, err
	}
	return pol, nil
}

// Floor builds the safety floor: the configured (or default) credential paths,
// plus this package's own artefacts, which are protected unconditionally — a
// gate whose grant and settings the governed agent may rewrite gates nothing.
func Floor(cfg Config, p Paths, extraOwn ...toolgate.FloorPath) *toolgate.Floor {
	paths := cfg.FloorPaths
	if len(paths) == 0 {
		paths = toolgate.DefaultFloorPaths
	}
	own := []toolgate.FloorPath{
		{Path: p.Dir, Reason: "vaultysclaw-hooks' own policy directory"},
		{Path: p.SpoolDir, Reason: "vaultysclaw-hooks' own audit trail"},
	}
	return toolgate.NewFloor(paths, append(own, extraOwn...)...)
}

// ToolgateConfig assembles the decision input.
func ToolgateConfig(cfg Config, pol Policy, floor *toolgate.Floor) toolgate.Config {
	mode := toolgate.ModeObserve
	if cfg.Mode == ModeEnforce {
		mode = toolgate.ModeExplicit
	}
	maxAge := time.Duration(cfg.MaxStatusAgeSeconds) * time.Second
	if cfg.MaxStatusAgeSeconds < 0 {
		maxAge = -1
	}
	return toolgate.Config{
		Mode:         mode,
		Certs:        pol.Certs,
		Rules:        pol.Rules,
		Floor:        floor,
		MaxStatusAge: maxAge,
		SyncedAt:     pol.SyncedAt,
		FailClosed:   cfg.FailClosed,
	}
}

func readToken(path string) (string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	token := strings.TrimSpace(string(data))
	if token == "" {
		return "", fmt.Errorf("state: %s is empty", path)
	}
	return token, nil
}

func exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}
