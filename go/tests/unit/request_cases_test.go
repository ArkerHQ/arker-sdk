package unit

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ArkerHQ/arker-sdk/go"
	"github.com/ArkerHQ/arker-sdk/go/internal/clock"
)

// answer is what the API does with one request in tests/request-cases.json.
type answer struct {
	Status   int
	Body     json.RawMessage
	Text     string
	Drop     bool
	Silent   bool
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
	FailedRuns struct {
		Cases []struct {
			Name   string
			Answer answer
		}
	} `json:"failed_runs"`
	FileErrors struct {
		Cases []struct {
			Name     string
			Error    json.RawMessage
			Requests int
		}
	} `json:"file_errors"`
	Waits struct {
		JitterMS float64 `json:"jitter_ms"`
		Answers  map[string]answer
		Cases    []waitCase
	}
}

type waitCase struct {
	Name, Call string
	Retry      *struct {
		Attempts   int
		MaxDelayMS int `json:"max_delay_ms"`
	}
	QueueingTimeout *int `json:"queueing_timeout"`
	Timeout         *int
	Answers         [][2]any
	SentAt          []float64 `json:"sent_at"`
	QueueingSent    []int     `json:"queueing_sent"`
	EndsAt          float64   `json:"ends_at"`
	Error           string
	Recovery        *arker.RecoveryContext
}

func readRequestCases(t *testing.T) (cases requestCases) {
	t.Helper()
	raw, err := os.ReadFile("../../../tests/request-cases.json")
	if err == nil {
		err = json.Unmarshal(raw, &cases)
	}
	if err != nil || len(cases.Cases) == 0 || len(cases.FailedForks.Cases) == 0 || len(cases.FailedRuns.Cases) == 0 || len(cases.FileErrors.Cases) == 0 || len(cases.Waits.Cases) == 0 {
		t.Fatalf("no request cases: %v", err)
	}
	return cases
}

// answering gives a to the first `times` requests and then succeeds. keys gives
// the idempotency keys of the requests so far.
func answering(t *testing.T, a answer, times int) (c *arker.Client, keys func() []string) {
	t.Helper()
	var mu sync.Mutex
	var sent []string
	keys = func() []string {
		mu.Lock()
		defer mu.Unlock()
		return slices.Clone(sent)
	}
	c, done := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		mu.Lock()
		sent = append(sent, r.Header.Get("Idempotency-Key"))
		mu.Unlock()
		if len(keys()) <= times {
			a.ServeHTTP(w, r)
			return
		}
		fmt.Fprint(w, `{"vm_id":"vm_1","deleted":true,"run_id":"r","state":"completed","exit_code":0,"stdout":"","stderr":"",
			"results":[{"complete":true,"written":true}]}`)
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
				sent := keys()
				if len(sent) != want || (err == nil) != (want == 2) {
					t.Fatalf("made %d requests, want %d (error: %v)", len(sent), want, err)
				}
				if len(slices.Compact(sent)) != 1 {
					t.Fatalf("the key changed between attempts: %q", keys())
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
			if got := reportedKey(err); got == "" || got != keys()[0] {
				t.Fatalf("sent key %q, reported %q: %v", keys()[0], got, err)
			}
		})
	}
}

func TestARunTheAPIEndsSaysWhy(t *testing.T) {
	for _, tc := range readRequestCases(t).FailedRuns.Cases {
		t.Run(tc.Name, func(t *testing.T) {
			c, keys := answering(t, tc.Answer, 100)
			_, err := c.VM("vm_1").Run(context.Background(), arker.RunRequest{Command: "true", IdempotencyKey: "run-1"})
			var got *arker.Error
			if !errors.As(err, &got) || !slices.Equal(keys(), []string{"run-1"}) {
				t.Fatalf("sent keys %q, got %v", keys(), err)
			}
			var want struct {
				Error struct {
					Code      string
					RequestID string `json:"request_id"`
					Details   json.RawMessage
					Recovery  *arker.RecoveryContext
				}
			}
			if err := json.Unmarshal(tc.Answer.Body, &want); err != nil {
				t.Fatal(err)
			}
			if got.Code != want.Error.Code || got.RequestID != want.Error.RequestID || string(got.Details) != string(want.Error.Details) {
				t.Errorf("got %+v, want %+v", got, want.Error)
			}
			if got.Recovery == nil || got.Recovery.Context == nil || got.Recovery.Context.RunID != "run_1" ||
				!reflect.DeepEqual(got.Recovery, want.Error.Recovery) {
				t.Errorf("got recovery %+v, want %+v", got.Recovery, want.Error.Recovery)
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

func TestAFileThatIsUnavailableIsSentAgain(t *testing.T) {
	for _, tc := range readRequestCases(t).FileErrors.Cases {
		t.Run(tc.Name, func(t *testing.T) {
			body := json.RawMessage(`{"results":[{"complete":false,"written":false,"error":` + string(tc.Error) + `}]}`)
			c, keys := answering(t, answer{Status: http.StatusOK, Body: body}, 1)
			err := c.VM("vm_1").WriteFile(context.Background(), "/f", []byte("x"))
			if len(keys()) != tc.Requests || (err == nil) != (tc.Requests == 2) {
				t.Fatalf("made %d requests, want %d (error: %v)", len(keys()), tc.Requests, err)
			}
		})
	}
}

type roundTripper func(*http.Request) (*http.Response, error)

func (f roundTripper) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// waits makes the call of a case on a clock that only the call's own waits move.
// It gives the time of each request and of the end, in milliseconds.
func (tc waitCase) waits(t *testing.T, answers map[string]answer) (sentAt []float64, queueing []int) {
	t.Helper()
	start := time.Now()
	now := start
	elapsed := func() float64 { return float64(now.Sub(start)) / float64(time.Millisecond) }
	realNow, realAfter, transport := clock.Now, clock.After, http.DefaultTransport
	defer func() { clock.Now, clock.After, http.DefaultTransport = realNow, realAfter, transport }()
	clock.Now = func() time.Time { return now }
	clock.After = func(wait time.Duration) <-chan time.Time {
		now = now.Add(wait)
		return time.After(0)
	}
	var next []answer
	for _, named := range tc.Answers {
		for range int(named[1].(float64)) {
			next = append(next, answers[named[0].(string)])
		}
	}
	// The default client uses this transport, so its own time limit applies.
	http.DefaultTransport = roundTripper(func(r *http.Request) (*http.Response, error) {
		sentAt = append(sentAt, elapsed())
		if r.Body != nil {
			var body struct {
				QueueingTimeout *int `json:"queueing_timeout"`
			}
			if json.NewDecoder(r.Body).Decode(&body) == nil && body.QueueingTimeout != nil {
				queueing = append(queueing, *body.QueueingTimeout)
			}
		}
		a := next[0]
		if len(next) > 1 {
			next = next[1:]
		}
		if a.Silent {
			deadline, _ := r.Context().Deadline()
			now = now.Add(time.Until(deadline).Round(time.Second))
			return nil, context.DeadlineExceeded
		}
		w := httptest.NewRecorder()
		a.ServeHTTP(w, r)
		return w.Result(), nil
	})

	opts := arker.Options{APIKey: "k", BaseURL: "http://region.invalid"}
	if tc.Retry != nil {
		opts.Retry = &arker.Retry{Attempts: tc.Retry.Attempts, MaxDelay: time.Duration(tc.Retry.MaxDelayMS) * time.Millisecond}
	}
	c, err := arker.New(opts)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	switch tc.Call {
	case "read":
		_, _, err = c.GetVM(ctx, "vm_1")
	case "run":
		_, err = c.VM("vm_1").Run(ctx, arker.RunRequest{Command: "true", QueueingTimeout: tc.QueueingTimeout, Timeout: tc.Timeout})
	case "write":
		err = c.VM("vm_1").WriteFile(ctx, "/f", []byte("x"))
	case "build":
		_, err = c.Fork(ctx, arker.ForkRequest{Dockerfile: "FROM ubuntu\nRUN false\n"})
	default:
		t.Fatalf("no call named %q", tc.Call)
	}
	var got *arker.Error
	code := ""
	if errors.As(err, &got) {
		code = got.Code
	} else if errors.Is(err, context.DeadlineExceeded) {
		// Go gives a request without an answer the error of net/http.
		code = "unavailable"
	}
	if code != tc.Error {
		t.Errorf("ended with %v, want %q", err, tc.Error)
	}
	if tc.Recovery != nil && !reflect.DeepEqual(got.Recovery, tc.Recovery) {
		t.Errorf("got recovery %+v, want %+v", got.Recovery, tc.Recovery)
	}
	return append(sentAt, elapsed()), queueing
}

func TestCallsWaitAsLongAsInEverySDK(t *testing.T) {
	shared := readRequestCases(t).Waits
	for _, tc := range shared.Cases {
		t.Run(tc.Name, func(t *testing.T) {
			got, queueing := tc.waits(t, shared.Answers)
			want := append(slices.Clone(tc.SentAt), tc.EndsAt)
			if len(got) != len(want) || got[0] != want[0] || !slices.Equal(queueing, tc.QueueingSent) {
				t.Fatalf("sent at %v with %v s to queue\nwant    %v with %v", got, queueing, want, tc.QueueingSent)
			}
			for i := 1; i < len(got); i++ {
				if more := got[i] - got[i-1] - (want[i] - want[i-1]); more < 0 || more > shared.JitterMS {
					t.Fatalf("sent at %v\nwant    %v, and up to %v ms more for each wait", got, want, shared.JitterMS)
				}
			}
		})
	}
	most := 0.0
	for range 100 {
		got, _ := shared.Cases[0].waits(t, shared.Answers)
		most = max(most, got[1]-shared.Cases[0].SentAt[1])
	}
	if most < shared.JitterMS*0.8 || most > shared.JitterMS {
		t.Errorf("the longest of 100 waits was %v ms longer, want up to %v", most, shared.JitterMS)
	}
}
