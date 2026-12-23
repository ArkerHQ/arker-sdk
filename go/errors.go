package arker

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
)

// Error is an Arker API failure. The envelope is flat, and `retryable` is
// often absent -- absent means unspecified, not false. Branch on Code, never
// on Message.
type Error struct {
	Details    json.RawMessage
	Code       string
	Message    string
	StatusCode int
	Retryable  *bool
	RetryAfter *float64
	// IdempotencyKey is the key the failed request carried, if any. A fork sent
	// again with it returns the VM the first one made.
	IdempotencyKey string
	// RequestID is what to give Arker's support to find the request.
	RequestID string
	// Recovery says whether the work was done, and which VM and run the request
	// left. It is nil when neither the API nor the SDK knows.
	Recovery *RecoveryContext
	cause    error
}

// Unwrap returns what made the SDK stop waiting, such as context.Canceled.
func (e *Error) Unwrap() error { return e.cause }

// work is recovery.work, or "" when the API does not say.
func (e *Error) work() string {
	if e.Recovery == nil {
		return ""
	}
	return e.Recovery.Work
}

func (e *Error) Error() string {
	return fmt.Sprintf("arker api status %d: %s: %s", e.StatusCode, e.Code, e.Message)
}

func statusIs(err error, status int) bool {
	var apiErr *Error
	return errors.As(err, &apiErr) && apiErr.StatusCode == status
}

// IsNotFound reports a 404, which is ORG-SCOPED: another org's resource is
// indistinguishable from one that never existed.
func IsNotFound(err error) bool { return statusIs(err, http.StatusNotFound) }

// IsConflict reports a 409. Code says which: "invalid_state" (Details names
// the requirement, such as "running"), "resource_busy", or for a fork,
// "idempotency_conflict" -- a key reused for a different request.
func IsConflict(err error) bool { return statusIs(err, http.StatusConflict) }

// UnknownOutcomeError means a MUTATION got no usable answer, so whether the
// server acted is unknown. Retrying blind is how one fork becomes
// two VMs: retry only with the same IdempotencyKey, which is empty when the
// request carried none.
type UnknownOutcomeError struct {
	Method         string
	Path           string
	IdempotencyKey string
	Err            error
}

func (e *UnknownOutcomeError) Error() string {
	return fmt.Sprintf(
		"no usable answer to %s %s, so its outcome is unknown: %v. Retry with the "+
			"same IdempotencyKey, or reconcile state first", e.Method, e.Path, e.Err)
}

func (e *UnknownOutcomeError) Unwrap() error { return e.Err }
