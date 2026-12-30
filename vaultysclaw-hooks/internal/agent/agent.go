package agent

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/vaultys/VaultysClaw/sdk-go/grant"
	"github.com/vaultys/VaultysClaw/sdk-go/identity"
	"github.com/vaultys/VaultysClaw/sdk-go/toolgate"
	"github.com/vaultys/VaultysClaw/sdk-go/vconn"
	"github.com/vaultys/VaultysClaw/sdk-go/wag"

	"github.com/vaultys/vaultysclaw-hooks/internal/coverage"
	"github.com/vaultys/vaultysclaw-hooks/internal/state"
)

// RequestedCapabilities is what this Actor asks for at registration: the
// capabilities toolgate actually gates, so an admin approving it sees exactly
// what it intends to decide.
func RequestedCapabilities() []string {
	return []string{
		string(toolgate.CapFileRead), string(toolgate.CapFileWrite), string(toolgate.CapCodeExecution),
		string(toolgate.CapInternetAccess), string(toolgate.CapKnowledgeSearch), string(toolgate.CapAPICall),
		string(toolgate.CapAgentComm),
	}
}

// Options configures Run.
type Options struct {
	Scope   state.Scope
	Paths   state.Paths
	Version string
	Logger  *slog.Logger
	// FlushInterval is how often the spool is drained. Defaults to 10s.
	FlushInterval time.Duration
	// Coverage, when set, computes the host's coverage report, sent as
	// hook_coverage when it changes and at least every coverageEvery.
	Coverage func() coverage.Report
}

// Run connects and serves until ctx is cancelled, reconnecting on its own.
func Run(ctx context.Context, o Options) error {
	log := o.Logger
	if log == nil {
		log = slog.Default()
	}
	coords, err := LoadCoordinates(o.Paths)
	if err != nil {
		return err
	}
	anchor, err := grant.LoadAnchor(o.Paths.Anchor)
	if errors.Is(err, grant.ErrNoAnchor) {
		return fmt.Errorf("agent: no control-plane anchor at %s — re-run `vaultysclaw-hooks enroll`", o.Paths.Anchor)
	}
	if err != nil {
		return err
	}
	id, err := identity.LoadOrCreate(o.Paths.Identity)
	if err != nil {
		return err
	}
	interval := o.FlushInterval
	if interval <= 0 {
		interval = 10 * time.Second
	}

	outbox := &Outbox{Dir: o.Paths.SpoolDir, MaxBatch: 200, Grace: 2 * time.Second, Logger: log}
	cov := &CoverageReporter{Compute: o.Coverage}
	received := "" // the last push logged; only the connection's read goroutine uses it
	client := vconn.NewClientConn(vconn.ClientConfig{
		CollectorURL: coords.URL,
		Identity:     id,
		Name:         coords.Name,
		Version:      o.Version,
		// The same kind as vaultysclaw-sensor's supervise role: the control
		// plane's harness panel, kindConfig schema and signed push serve both.
		Kind:                  "harness",
		RequestedCapabilities: RequestedCapabilities(),
		BatchInterval:         interval,
		Logger:                log,
		OnActorConfig: func(payload vconn.ActorConfigPayload) {
			rep, err := ApplyPush(o.Scope, o.Paths, anchor, id.DID(), payload, time.Now())
			if errors.Is(err, wag.ErrOlderGrant) {
				log.Debug("agent: push ignored, a newer one arrived first")
				return
			}
			if err != nil {
				log.Warn("agent: push refused; the last verified policy stays in force", "err", err)
				return
			}
			// Said once and then only on change: the grant is renewed every few
			// minutes, mostly to say the same thing.
			if summary := fmt.Sprint(rep.Rights, rep.RulesWritten, rep.SignedConfig); summary != received || len(rep.Changed) > 0 {
				received = summary
				log.Info("agent: configuration received",
					"rights", rep.Rights, "ruleSet", rep.RulesWritten,
					"signedConfig", rep.SignedConfig, "changed", rep.Changed)
				if rep.GrantWritten && len(rep.Rights) == 0 {
					log.Warn("agent: the control plane grants this host nothing — every governed tool call is refused in enforce mode. " +
						"Either its certificate was revoked, expired or suspended, or it was approved without any capability.")
				}
			}
			if len(rep.Refused) > 0 {
				log.Warn("agent: parts of the push were refused", "refused", rep.Refused)
			}
		},
		// Renewing the grant is what keeps it fresh, and catches a push this host
		// missed.
		ConfigRefresh: func() time.Duration {
			cfg, err := state.LoadConfig(o.Paths.Config)
			if err != nil {
				cfg = state.DefaultConfig()
			}
			return vconn.ConfigRefreshInterval(cfg.MaxStatusAgeSeconds)
		},
		Outbox: func() ([]vconn.Envelope, func()) {
			msgs, ack := outbox.Next()
			covMsgs, covAck := cov.Next()
			return append(covMsgs, msgs...), func() {
				if covAck != nil {
					covAck()
				}
				if ack != nil {
					ack()
				}
			}
		},
	})

	log.Info("agent: starting",
		"did", id.DID(), "controlPlane", coords.URL, "anchor", anchor.DID(),
		"state", o.Paths.Dir, "spool", o.Paths.SpoolDir)
	client.Run(ctx)
	return nil
}
