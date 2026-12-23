package arker

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/ArkerHQ/arker-sdk/go/internal/clock"
)

const (
	runPollInitial     = 500 * time.Millisecond
	runPollMax         = 3 * time.Second
	runPollBackoff     = 1.5
	runPollMargin      = 30 * time.Second
	runPollMaxFailures = 10
)

// RunRequest executes a command in a VM. A request that names nothing --
// RunRequest{} -- runs no command and resumes any pending runs.
type RunRequest struct {
	Command string `json:"command,omitempty"`

	// SessionIdx is FIND-OR-CREATE, and omitting it means index 0 -- where a
	// plain run also lands. A run entering a session that holds a live
	// foreground process interrupts it, so anything long-lived needs its own
	// index and probes need another.
	SessionIdx *int   `json:"session_idx,omitempty"`
	SessionID  string `json:"session_id,omitempty"`

	// Timeout is the execution/kill bound in seconds -- how long the command
	// may run before the host kills it. Nil and 0 both mean unbounded. It does
	// not bound the synchronous wait; TimeToBackground does.
	Timeout *int `json:"timeout,omitempty"`
	// TimeToBackground is the HTTP sync window in seconds: how long the call
	// blocks inline before backgrounding the run and returning a pollable
	// run_id. Nil means the server default (300). Set it to 0 to get the
	// background ack back immediately and poll GetRun yourself.
	TimeToBackground *int `json:"time_to_background,omitempty"`
	// QueueingTimeout queues instead of failing fast when capacity is short.
	QueueingTimeout *int `json:"queueing_timeout,omitempty"`

	EndSymbol string `json:"end_symbol,omitempty"`
	Signal    string `json:"signal,omitempty"`

	// Policies changes the VM's network policy before the command runs, and
	// the change is kept afterwards. Run sends it with Update first and runs
	// the command only once it is applied.
	//
	// Deprecated: set the policy with Update before calling Run.
	Policies *PolicyUpdate `json:"policies,omitempty"`

	// EndAfterAllSubprocesses ends the run only after every process Command
	// started has exited, backgrounded and detached ones included. The server
	// refuses it with Signal or EndSymbol, and on a session that already has
	// background processes: a synchronous call fails with code
	// "unsupported_operation", a backgrounded run ends failed with FailReason.
	EndAfterAllSubprocesses *bool `json:"end_after_all_subprocesses,omitempty"`

	// IdempotencyKey asks the server to deduplicate the command. Unlike Fork it
	// is not auto-generated: a run is usually cheap to repeat and only the
	// caller knows whether theirs is. It does not make an ambiguous network
	// failure safe to retry automatically.
	IdempotencyKey string `json:"-"`
}

// RunResult is a run as VM.Run returns it.
//
// A synchronous call always yields Type "completed": if the run outlives its
// sync window, Run polls it to a terminal state under the hood. Only an
// explicit TimeToBackground of 0 yields Type "background", the running ack.
type RunResult struct {
	Type      string `json:"-"` // "completed" | "background"
	RunID     string `json:"run_id,omitempty"`
	SessionID string `json:"session_id,omitempty"`
	State     string `json:"state,omitempty"`

	// Stdout and Stderr are decoded text. StdoutBytes and StderrBytes are
	// exactly what the command wrote -- use those for output that is not text,
	// because decoding replaces undecodable bytes and cannot be undone.
	Stdout      string `json:"-"`
	Stderr      string `json:"-"`
	StdoutBytes []byte `json:"-"`
	StderrBytes []byte `json:"-"`

	// ExitCode is nil when a prompt ended the run before a completion marker
	// arrived -- expected for EndSymbol and REPL commands.
	ExitCode *int `json:"exit_code,omitempty"`
	// FailReason is the PLATFORM explaining a failed run. Stderr is the
	// program's own error output; the two are not the same.
	FailReason string `json:"fail_reason,omitempty"`
}

// Completed reports whether this result carries a finished run.
func (r *RunResult) Completed() bool { return r.Type == "completed" }

func decodeOutput(text, encoding string) []byte {
	if encoding == "base64" {
		if raw, err := base64.StdEncoding.DecodeString(text); err == nil {
			return raw
		}
	}
	return []byte(text)
}

// result decodes a run. background says the server answered 202 Accepted,
// which is the API's OWN discriminator between CompletedRunResponse and
// BackgroundRunResponse -- and the only reliable one. Sniffing the body cannot
// work: `state` is optional on a background ack (only `run_id` is required),
// so an ack that omits it is indistinguishable from a completed run with no
// output.
func (w runWire) result(background bool) *RunResult {
	out := &RunResult{
		Type: "completed", RunID: w.RunID, SessionID: w.SessionID, State: w.State,
		ExitCode: w.ExitCode, FailReason: w.FailReason,
	}
	out.StdoutBytes = decodeOutput(w.Stdout, w.StdoutEncoding)
	out.StderrBytes = decodeOutput(w.Stderr, w.StderrEncoding)
	out.Stdout, out.Stderr = string(out.StdoutBytes), string(out.StderrBytes)
	if background {
		out.Type = "background"
		if out.State == "" {
			out.State = "running"
		}
		return out
	}
	if out.State == "" {
		out.State = "completed"
	}
	// A NEGATIVE exit code means no process status was obtained -- the run was
	// killed or the compute was lost -- which is a failure, not a completion.
	// Python and TypeScript both do this; without it Run() and GetRun() would
	// report different states for the same run.
	if w.ExitCode != nil && *w.ExitCode < 0 {
		out.State = "failed"
	}
	return out
}

// RunRecord is a fetched run, with its output decoded.
type RunRecord struct {
	RunResult
	Command     string `json:"command,omitempty"`
	StartedAt   string `json:"started_at,omitempty"`
	CompletedAt string `json:"completed_at,omitempty"`
	RetryCount  int    `json:"retry_count,omitempty"`
	VMID        string `json:"vm_id,omitempty"`
}

// Run executes a command in this VM.
//
// Synchronous by default. If the run outlives the server's sync window the API
// returns a background ack, and Run then polls GetRun until the run is terminal
// so a synchronous caller always receives the final result. That poll is
// bounded by Timeout plus a margin; exceeding it returns an error with code
// "timeout" while the run keeps executing server-side.
func (v *VM) Run(ctx context.Context, req RunRequest) (*RunResult, error) {
	if req.Policies != nil {
		if _, err := v.Update(ctx, UpdateRequest{Policies: req.Policies}); err != nil {
			return nil, err
		}
		req.Policies = nil
	}
	var wire runWire
	status, err := v.client.do(ctx, call{
		method: http.MethodPost, path: v.path("/runs"), base: v.baseURL,
		body: req, key: strings.TrimSpace(req.IdempotencyKey), out: &wire, queueing: req.QueueingTimeout,
	})
	if err != nil {
		return nil, err
	}
	result := wire.result(status == http.StatusAccepted)
	// The server backgrounds a run that outlived its sync window. Poll it to a
	// terminal state unless the caller explicitly asked to background.
	if result.Type == "background" && !(req.TimeToBackground != nil && *req.TimeToBackground == 0) {
		return v.awaitRun(ctx, result.RunID, req.Timeout)
	}
	return result, nil
}

// awaitRun polls until the run is terminal. An unset or zero Timeout is
// unbounded server-side, so the poll is unbounded with it: giving up at a
// client-side deadline the caller never asked for would abandon a live run.
func (v *VM) awaitRun(ctx context.Context, runID string, timeout *int) (*RunResult, error) {
	var deadline time.Time
	if timeout != nil && *timeout > 0 {
		deadline = clock.Now().Add(time.Duration(*timeout)*time.Second + runPollMargin)
	}
	stopped := func(code, why string, cause error) error {
		return &Error{
			Code:     code,
			Message:  fmt.Sprintf("%s; run %s may still be going server-side -- poll GetRun to retrieve it", why, runID),
			Recovery: &RecoveryContext{Work: "unknown", Context: &RecoveryDetails{VMID: v.ID, RunID: runID}},
			cause:    cause,
		}
	}
	delay, failures := time.Duration(0), 0
	for {
		select {
		case <-ctx.Done():
		case <-clock.After(delay):
		}
		record, err := v.GetRun(ctx, runID)
		switch {
		case err == nil && terminalRunStates[record.State]:
			return &record.RunResult, nil
		case errors.Is(ctx.Err(), context.Canceled):
			return nil, stopped("cancelled", "the caller cancelled the call", ctx.Err())
		case ctx.Err() != nil:
			return nil, stopped("timeout", "the context's deadline passed", ctx.Err())
		case err != nil:
			// Any answered check resets the counter, so a long command and a
			// transient blip both survive; only a service that has stopped
			// responding ends the wait.
			if failures++; failures >= runPollMaxFailures {
				return nil, stopped("unavailable", fmt.Sprintf("%d consecutive poll failures (last: %v)", failures, err), err)
			}
		default:
			failures = 0
		}
		if !deadline.IsZero() && clock.Now().After(deadline) {
			return nil, stopped("timeout", "the run did not reach a terminal state in time", nil)
		}
		delay = min(max(runPollInitial, time.Duration(float64(delay)*runPollBackoff)), runPollMax)
	}
}

// GetRun fetches a past or in-flight run. Output grows while a run is still
// going, so a long task can be followed live rather than read only at the end.
func (v *VM) GetRun(ctx context.Context, runID string) (*RunRecord, error) {
	wire, err := v.getRun(ctx, runID)
	if err != nil {
		return nil, err
	}
	unfinished := wire.State != "" && !terminalRunStates[wire.State]
	return &RunRecord{
		RunResult: *wire.result(unfinished), Command: wire.Command, StartedAt: wire.StartedAt,
		CompletedAt: wire.CompletedAt, RetryCount: wire.RetryCount, VMID: wire.VMID,
	}, nil
}
