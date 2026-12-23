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
		APIKey:         "ark_live_test",
		BaseURL:        srv.URL,
		ControlBaseURL: srv.URL,
		Retry:          &arker.Retry{Attempts: 4, BaseDelay: time.Millisecond, MaxDelay: time.Millisecond},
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

func TestAForkPastTheCallersDeadlineReportsItsKey(t *testing.T) {
	c, done := testClient(t, func(_ http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		<-r.Context().Done()
	})
	defer done()
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	_, err := c.Fork(ctx, arker.ForkRequest{SourceVMName: "base"})
	if !errors.Is(err, context.DeadlineExceeded) || reportedKey(err) == "" {
		t.Fatalf("want the deadline and the key, got %v", err)
	}
}
