package unit

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/ArkerHQ/arker-sdk/go"
)

// answer is what the API does with one request in tests/request-cases.json.
type answer struct {
	Status   int
	Body     json.RawMessage
	Text     string
	Drop     bool
	CutShort bool `json:"cut_short"`
}

func (a answer) ServeHTTP(w http.ResponseWriter, _ *http.Request) {
	if a.Drop {
		conn, _, _ := w.(http.Hijacker).Hijack()
		_ = conn.Close()
		return
	}
	if a.CutShort {
		w.Header().Set("Content-Length", "100")
	}
	w.WriteHeader(a.Status)
	fmt.Fprint(w, a.Text+string(a.Body))
}

type requestCases struct {
	Cases []struct {
		Name     string
		Answer   answer
		Requests map[string]int
	}
	FailedForks struct {
		Cases []struct {
			Name   string
			Answer answer
		}
	} `json:"failed_forks"`
}

func readRequestCases(t *testing.T) (cases requestCases) {
	t.Helper()
	raw, err := os.ReadFile("../../../tests/request-cases.json")
	if err == nil {
		err = json.Unmarshal(raw, &cases)
	}
	if err != nil || len(cases.Cases) == 0 || len(cases.FailedForks.Cases) == 0 {
		t.Fatalf("no request cases: %v", err)
	}
	return cases
}

// answering gives a to the first `times` requests and then succeeds. keys are
// the idempotency keys of the requests so far.
func answering(t *testing.T, a answer, times int) (c *arker.Client, keys *[]string) {
	t.Helper()
	keys = new([]string)
	c, done := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		*keys = append(*keys, r.Header.Get("Idempotency-Key"))
		if len(*keys) <= times {
			a.ServeHTTP(w, r)
			return
		}
		fmt.Fprint(w, `{"vm_id":"vm_1","deleted":true,"run_id":"r","state":"completed","exit_code":0,"stdout":"","stderr":""}`)
	})
	t.Cleanup(done)
	return c, keys
}

func TestRequestsAreRepeatedByTheRuleEverySDKShares(t *testing.T) {
	ctx := context.Background()
	calls := map[string]func(*arker.Client) error{
		"read": func(c *arker.Client) error { _, _, err := c.GetVM(ctx, "vm_1"); return err },
		"fork": func(c *arker.Client) error {
			_, err := c.Fork(ctx, arker.ForkRequest{SourceVMName: "base"})
			return err
		},
		"run": func(c *arker.Client) error {
			_, err := c.VM("vm_1").Run(ctx, arker.RunRequest{Command: "true"})
			return err
		},
		"run_with_key": func(c *arker.Client) error {
			_, err := c.VM("vm_1").Run(ctx, arker.RunRequest{Command: "true", IdempotencyKey: "run-1"})
			return err
		},
		"delete": func(c *arker.Client) error { return c.VM("vm_1").Delete(ctx) },
	}
	for _, tc := range readRequestCases(t).Cases {
		if len(tc.Requests) != len(calls) {
			t.Fatalf("%s: %d kinds of call, want %d", tc.Name, len(tc.Requests), len(calls))
		}
		for kind, want := range tc.Requests {
			t.Run(strings.ReplaceAll(tc.Name, " ", "_")+"/"+kind, func(t *testing.T) {
				c, keys := answering(t, tc.Answer, 1)
				err := calls[kind](c)
				if len(*keys) != want || (err == nil) != (want == 2) {
					t.Fatalf("made %d requests, want %d (error: %v)", len(*keys), want, err)
				}
				if len(slices.Compact(slices.Clone(*keys))) != 1 {
					t.Fatalf("the key changed between attempts: %q", *keys)
				}
			})
		}
	}
}

func TestAFailedForkReportsItsKey(t *testing.T) {
	for _, tc := range readRequestCases(t).FailedForks.Cases {
		t.Run(tc.Name, func(t *testing.T) {
			c, keys := answering(t, tc.Answer, 100)
			_, err := c.Fork(context.Background(), arker.ForkRequest{SourceVMName: "base"})
			if got := reportedKey(err); got == "" || got != (*keys)[0] {
				t.Fatalf("sent key %q, reported %q: %v", (*keys)[0], got, err)
			}
		})
	}
}

func reportedKey(err error) string {
	var unknown *arker.UnknownOutcomeError
	var apiErr *arker.Error
	switch {
	case errors.As(err, &unknown):
		return unknown.IdempotencyKey
	case errors.As(err, &apiErr):
		return apiErr.IdempotencyKey
	}
	return ""
}
