package unit

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ArkerHQ/arker-sdk/go"
)

const forkVM = `{"vm_id":"vm_child","owner_org_id":"org","state":"idle"}`

func testClient(t *testing.T, h http.HandlerFunc) (*arker.Client, func()) {
	t.Helper()
	srv := httptest.NewServer(h)
	c, err := arker.New(arker.Options{
		APIKey:  "ark_live_test",
		BaseURL: srv.URL,
		Retry:   &arker.Retry{Attempts: 4, BaseDelay: time.Millisecond, MaxDelay: time.Millisecond},
	})
	if err != nil {
		t.Fatalf("new client: %v", err)
	}
	return c, srv.Close
}

// ── Idempotency ─────────────────────────────────────────────────────────

func TestForkCarriesAGeneratedKey(t *testing.T) {
	var key string
	var body map[string]any
	c, done := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		key = r.Header.Get("Idempotency-Key")
		_ = json.NewDecoder(r.Body).Decode(&body)
		fmt.Fprint(w, forkVM)
	})
	defer done()

	if _, err := c.Fork(context.Background(), arker.ForkRequest{SourceVMName: "base"}); err != nil {
		t.Fatalf("fork: %v", err)
	}
	if key == "" {
		t.Fatal("fork sent no Idempotency-Key")
	}
	if len(key) > 64 {
		t.Fatalf("generated key is %d chars; the server rejects >64", len(key))
	}
	// A header, not a contract field: the server's validator rejects unknown
	// body keys, so a leak here would 400 every fork.
	if _, leaked := body["IdempotencyKey"]; leaked {
		t.Fatal("IdempotencyKey leaked into the request body")
	}
	if _, leaked := body["idempotency_key"]; leaked {
		t.Fatal("idempotency_key leaked into the request body")
	}
}

func TestForkRetryReusesTheSameIdempotencyKey(t *testing.T) {
	// The load-bearing one. A fresh key per attempt looks identical in every
	// other test -- a key is sent, it is well formed, the fork succeeds -- and
	// still builds the duplicate VM this exists to prevent.
	var keys []string
	var n int32
	c, done := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		keys = append(keys, r.Header.Get("Idempotency-Key"))
		if atomic.AddInt32(&n, 1) == 1 {
			w.WriteHeader(http.StatusBadGateway)
			fmt.Fprint(w, `{"error":{"code":"bad_gateway","message":"lost"}}`)
			return
		}
		fmt.Fprint(w, forkVM)
	})
	defer done()

	if _, err := c.Fork(context.Background(), arker.ForkRequest{SourceVMName: "base"}); err != nil {
		t.Fatalf("fork: %v", err)
	}
	if len(keys) != 2 {
		t.Fatalf("expected a retry, got %d attempt(s)", len(keys))
	}
	// Non-empty as well as equal: two blank keys are also "the same key".
	if keys[0] == "" {
		t.Fatal("fork sent an empty Idempotency-Key")
	}
	if keys[0] != keys[1] {
		t.Fatalf("retry changed the key: %q then %q", keys[0], keys[1])
	}
}

func TestForkUsesAnExplicitKeyVerbatim(t *testing.T) {
	var key string
	c, done := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		key = r.Header.Get("Idempotency-Key")
		fmt.Fprint(w, forkVM)
	})
	defer done()

	_, err := c.Fork(context.Background(), arker.ForkRequest{SourceVMName: "base", IdempotencyKey: "caller-chosen"})
	if err != nil {
		t.Fatalf("fork: %v", err)
	}
	if key != "caller-chosen" {
		t.Fatalf("key was %q, want caller-chosen", key)
	}
}

func TestTwoForksDoNotShareAGeneratedKey(t *testing.T) {
	var keys []string
	c, done := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		keys = append(keys, r.Header.Get("Idempotency-Key"))
		fmt.Fprint(w, forkVM)
	})
	defer done()

	for range 2 {
		if _, err := c.Fork(context.Background(), arker.ForkRequest{SourceVMName: "base"}); err != nil {
			t.Fatalf("fork: %v", err)
		}
	}
	if keys[0] == keys[1] {
		t.Fatal("separate forks shared a key; two deliberate machines would collapse into one")
	}
}

// ── arker.Retry safety ────────────────────────────────────────────────────────

func TestMutationIsNotRetriedOnTransportFailure(t *testing.T) {
	// The server acts, the response is lost. Retrying blind runs the command
	// twice. The caller must be told the outcome is unknown instead.
	var n int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&n, 1)
		// Kill the connection after the server has "acted".
		hj, ok := w.(http.Hijacker)
		if !ok {
			t.Fatal("no hijacker")
		}
		conn, _, _ := hj.Hijack()
		_ = conn.Close()
	}))
	defer srv.Close()

	c, _ := arker.New(arker.Options{APIKey: "k", BaseURL: srv.URL,
		Retry: &arker.Retry{Attempts: 4, BaseDelay: time.Millisecond, MaxDelay: time.Millisecond}})

	_, err := c.VM("vm_1").Run(context.Background(), arker.RunRequest{Command: "true"})
	if err == nil {
		t.Fatal("a lost response reported success")
	}
	var unknown *arker.UnknownOutcomeError
	if !errors.As(err, &unknown) {
		t.Fatalf("want arker.UnknownOutcomeError, got %T: %v", err, err)
	}
	if got := atomic.LoadInt32(&n); got != 1 {
		t.Fatalf("mutation was retried %d times; the outcome was unknown", got)
	}
}

// forkServer makes one VM per idempotency key, as the API does. It answers the
// first requests with failures, and the rest with the VM.
func forkServer(t *testing.T, failures ...http.HandlerFunc) (*arker.Client, map[string]string) {
	t.Helper()
	vms := map[string]string{}
	var n int
	c, done := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		n++
		key := r.Header.Get("Idempotency-Key")
		if key == "" {
			key = fmt.Sprintf("unkeyed-%d", n)
		}
		if vms[key] == "" {
			vms[key] = fmt.Sprintf("vm_%d", len(vms)+1)
		}
		if n <= len(failures) {
			failures[n-1](w, r)
			return
		}
		fmt.Fprintf(w, `{"vm_id":%q}`, vms[key])
	})
	t.Cleanup(done)
	return c, vms
}

func dropConnection(w http.ResponseWriter, _ *http.Request) {
	conn, _, _ := w.(http.Hijacker).Hijack()
	_ = conn.Close()
}

func cutAnswerShort(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Length", "100")
	fmt.Fprint(w, `{"vm_id":`)
}

// The answer to a repeated key while the first fork is still running.
func stillForking(w http.ResponseWriter, _ *http.Request) {
	w.WriteHeader(http.StatusConflict)
	fmt.Fprint(w, `{"error":{"code":"resource_busy","message":"x","retry_after_seconds":0,"recovery":{"work":"unknown","context":{"vm_id":"vm_1"}}}}`)
}

func TestAForkWhoseAnswerIsLostMakesOneVM(t *testing.T) {
	for name, failures := range map[string][]http.HandlerFunc{
		"connection dropped":        {dropConnection},
		"answer cut short":          {cutAnswerShort},
		"dropped and still forking": {dropConnection, stillForking},
	} {
		t.Run(name, func(t *testing.T) {
			c, vms := forkServer(t, failures...)
			vm, err := c.Fork(context.Background(), arker.ForkRequest{SourceVMName: "base"})
			if err != nil {
				t.Fatalf("fork: %v", err)
			}
			if len(vms) != 1 || vm.ID != "vm_1" {
				t.Fatalf("one fork made %d VMs and returned %s", len(vms), vm.ID)
			}
		})
	}
}

func TestAFailedForkReportsTheKeyThatRecoversItsVM(t *testing.T) {
	expired := func(w http.ResponseWriter, r *http.Request) { <-r.Context().Done() }
	html := func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, "<html>") }
	for name, failures := range map[string][]http.HandlerFunc{
		"connection dropped": {dropConnection, dropConnection, dropConnection, dropConnection},
		"still forking":      {stillForking, stillForking, stillForking, stillForking},
		"unreadable answer":  {html},
		"no VM id":           {func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, "{}") }},
		"caller's deadline":  {expired},
	} {
		t.Run(name, func(t *testing.T) {
			c, vms := forkServer(t, failures...)
			ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
			defer cancel()
			_, err := c.Fork(ctx, arker.ForkRequest{SourceVMName: "base"})

			var key string
			var unknown *arker.UnknownOutcomeError
			var apiErr *arker.Error
			switch {
			case errors.As(err, &unknown):
				key = unknown.IdempotencyKey
			case errors.As(err, &apiErr):
				key = apiErr.IdempotencyKey
			}
			if name == "caller's deadline" && !errors.Is(err, context.DeadlineExceeded) {
				t.Fatalf("the caller's deadline is hidden: %v", err)
			}
			vm, err := c.Fork(context.Background(), arker.ForkRequest{SourceVMName: "base", IdempotencyKey: key})
			if err != nil {
				t.Fatalf("fork again: %v", err)
			}
			if len(vms) != 1 || vm.ID != "vm_1" {
				t.Fatalf("forking again with key %q made %d VMs", key, len(vms))
			}
		})
	}
}

func TestReadIsRetriedOnTransportFailure(t *testing.T) {
	// A GET is safe to repeat -- no outcome to be unknown about.
	var n int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if atomic.AddInt32(&n, 1) == 1 {
			hj, _ := w.(http.Hijacker)
			conn, _, _ := hj.Hijack()
			_ = conn.Close()
			return
		}
		fmt.Fprint(w, forkVM)
	}))
	defer srv.Close()

	c, _ := arker.New(arker.Options{APIKey: "k", BaseURL: srv.URL,
		Retry: &arker.Retry{Attempts: 4, BaseDelay: time.Millisecond, MaxDelay: time.Millisecond}})

	if _, _, err := c.GetVM(context.Background(), "vm_1"); err != nil {
		t.Fatalf("get: %v", err)
	}
	if got := atomic.LoadInt32(&n); got != 2 {
		t.Fatalf("expected a retry on a read, got %d attempt(s)", got)
	}
}

func TestServerRetryableFalseBeatsTheStatus(t *testing.T) {
	// The API's `retryable` value is authoritative; the status is only a fallback,
	// because the field is frequently absent.
	var n int32
	c, done := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&n, 1)
		w.WriteHeader(http.StatusServiceUnavailable)
		fmt.Fprint(w, `{"error":{"code":"unavailable","message":"no","retryable":false}}`)
	})
	defer done()

	if _, _, err := c.GetVM(context.Background(), "vm_1"); err == nil {
		t.Fatal("expected an error")
	}
	if got := atomic.LoadInt32(&n); got != 1 {
		t.Fatalf("retryable:false was retried %d times", got)
	}
}

func TestMutationIsRetriedOnlyWhenItCannotRunTwice(t *testing.T) {
	for _, tc := range []struct {
		name string
		key  string
		body string
		want int32
		code int
	}{
		{"no recovery", "", `{"error":{"code":"unavailable","message":"x"}}`, 1, 503},
		{"work unknown", "", `{"error":{"code":"unavailable","message":"x","recovery":{"work":"unknown"}}}`, 1, 503},
		{"not started", "", `{"error":{"code":"unavailable","message":"x","recovery":{"work":"not_started"}}}`, 4, 503},
		{"not an envelope", "", `upstream timed out`, 1, 503},
		{"idempotency key", "run-1", `{"error":{"code":"unavailable","message":"x"}}`, 4, 503},
		{"keyed but work unknown", "run-1", `{"error":{"code":"unavailable","message":"x","recovery":{"work":"unknown"}}}`, 1, 503},
		{"busy with a hint, not started", "", `{"error":{"code":"resource_busy","message":"x","retry_after_seconds":0,"recovery":{"work":"not_started"}}}`, 4, 409},
		{"busy with a hint, no recovery", "", `{"error":{"code":"resource_busy","message":"x","retry_after_seconds":0}}`, 1, 409},
		{"busy with no hint", "", `{"error":{"code":"resource_busy","message":"x","recovery":{"work":"not_started"}}}`, 1, 409},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var n int32
			c, done := testClient(t, func(w http.ResponseWriter, r *http.Request) {
				atomic.AddInt32(&n, 1)
				w.WriteHeader(tc.code)
				fmt.Fprint(w, tc.body)
			})
			defer done()

			if _, err := c.VM("vm_1").Run(context.Background(), arker.RunRequest{Command: "true", IdempotencyKey: tc.key}); err == nil {
				t.Fatal("expected an error")
			}
			if got := atomic.LoadInt32(&n); got != tc.want {
				t.Fatalf("sent %d times, want %d", got, tc.want)
			}
		})
	}
}

// ── Error shape ─────────────────────────────────────────────────────────

func TestDeleteTreatsAbsentAsSuccess(t *testing.T) {
	c, done := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
		fmt.Fprint(w, `{"error":{"code":"not_found","message":"gone"}}`)
	})
	defer done()

	if err := c.VM("vm_gone").Delete(context.Background()); err != nil {
		t.Fatalf("delete of an absent VM must be success, got: %v", err)
	}
}

func TestRestartPostsAndSucceedsOnNoContent(t *testing.T) {
	var posts atomic.Int32
	c, done := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		posts.Add(1)
		if r.Method != http.MethodPost || r.URL.Path != "/v1/vms/vm_1/restart" {
			t.Errorf("restart sent %s %s", r.Method, r.URL.Path)
			http.NotFound(w, r)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	defer done()

	if err := c.VM("vm_1").Restart(context.Background()); err != nil {
		t.Fatalf("restart: %v", err)
	}
	if n := posts.Load(); n != 1 {
		t.Fatalf("restart sent %d requests, want 1", n)
	}
}

func TestConflictIsTyped(t *testing.T) {
	c, done := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusConflict)
		fmt.Fprint(w, `{"error":{"code":"conflict","message":"key reused"}}`)
	})
	defer done()

	_, err := c.Fork(context.Background(), arker.ForkRequest{SourceVMName: "base"})
	if !arker.IsConflict(err) {
		t.Fatalf("want a typed conflict, got %T: %v", err, err)
	}
}

// ── VM handle ───────────────────────────────────────────────────────────
//
// The handle mirrors `vm` in the Python and TypeScript SDKs: methods hang off
// the object, not off the client with an id argument.

func TestVMHandleRunTargetsTheRightVM(t *testing.T) {
	var path string
	var body map[string]any
	c, done := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		path = r.URL.Path
		_ = json.NewDecoder(r.Body).Decode(&body)
		fmt.Fprint(w, `{"exit_code":0,"stdout":"hi\n"}`)
	})
	defer done()

	idx := 7
	out, err := c.VM("vm_1").Run(context.Background(), arker.RunRequest{Command: "echo hi", SessionIdx: &idx})
	if err != nil {
		t.Fatalf("run: %v", err)
	}
	if path != "/v1/vms/vm_1/runs" {
		t.Fatalf("posted to %q", path)
	}
	if got := body["session_idx"]; got != float64(7) {
		t.Fatalf("session_idx was %v; an omitted one means index 0, where a run interrupts the foreground", got)
	}
	if out.ExitCode == nil || *out.ExitCode != 0 {
		t.Fatalf("exit code %v", out.ExitCode)
	}
}

func TestForkFromAHandleSetsTheSource(t *testing.T) {
	var body map[string]any
	c, done := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&body)
		fmt.Fprint(w, forkVM)
	})
	defer done()

	if _, err := c.VM("vm_parent").Fork(context.Background(), arker.ForkRequest{}); err != nil {
		t.Fatalf("fork: %v", err)
	}
	if body["source_vm_id"] != "vm_parent" {
		t.Fatalf("source_vm_id was %v, want vm_parent", body["source_vm_id"])
	}
}

func TestListSessionsTreatsAbsentAsEmpty(t *testing.T) {
	c, done := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
		fmt.Fprint(w, `{"error":{"code":"not_found","message":"gone"}}`)
	})
	defer done()

	list, err := c.VM("vm_gone").ListSessions(context.Background(), arker.ListSessionsOptions{})
	if err != nil {
		t.Fatalf("a 404 must read as empty, got: %v", err)
	}
	if len(list.Sessions) != 0 {
		t.Fatalf("got %d sessions", len(list.Sessions))
	}
}
