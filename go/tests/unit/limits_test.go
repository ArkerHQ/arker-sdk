package unit

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ArkerHQ/arker-sdk/go"
)

const busy = `{"error":{"code":"capacity_unavailable","message":"full","retry_after_seconds":%s,"recovery":{"work":"not_started"}}}`

func limitedClient(t *testing.T, retry *arker.Retry, h http.HandlerFunc) *arker.Client {
	t.Helper()
	server := httptest.NewServer(h)
	t.Cleanup(server.Close)
	c, err := arker.New(arker.Options{APIKey: "k", BaseURL: server.URL, Retry: retry})
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestQueueingTimeoutKeepsAskingUntilItEnds(t *testing.T) {
	var left []float64
	c := limitedClient(t, &arker.Retry{Attempts: 2}, func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			QueueingTimeout float64 `json:"queueing_timeout"`
			Command         string  `json:"command"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.Command != "true" {
			t.Errorf("body %+v: %v", body, err)
		}
		left = append(left, body.QueueingTimeout)
		w.WriteHeader(http.StatusServiceUnavailable)
		fmt.Fprintf(w, busy, "0.6")
	})
	started := time.Now()
	_, err := c.VM("vm_1").Run(context.Background(), arker.RunRequest{Command: "true", QueueingTimeout: arker.Ptr(2)})
	if took := time.Since(started); err == nil || took < time.Second || took > 2*time.Second {
		t.Errorf("gave up after %v: %v", took, err)
	}
	if len(left) != 4 || left[0] != 2 || left[3] != 1 {
		t.Errorf("each attempt asked to queue for %v s", left)
	}
}

func TestMaxDelayCapsTheWaitTheServerAsksFor(t *testing.T) {
	asked := 0
	c := limitedClient(t, &arker.Retry{Attempts: 3, MaxDelay: time.Millisecond}, func(w http.ResponseWriter, _ *http.Request) {
		asked++
		w.WriteHeader(http.StatusServiceUnavailable)
		fmt.Fprintf(w, busy, "30")
	})
	started := time.Now()
	if _, _, err := c.GetVM(context.Background(), "vm_1"); err == nil || asked != 3 || time.Since(started) > 5*time.Second {
		t.Errorf("asked %d times in %v: %v", asked, time.Since(started), err)
	}
}

// net/http sends a request with an Idempotency-Key again by itself when a
// connection it used before drops. Only the shared retry rule may decide that.
func TestADroppedRunWithAKeyIsSentOnce(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	var runs atomic.Int32
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				reader := bufio.NewReader(conn)
				for {
					req, err := http.ReadRequest(reader)
					if err != nil {
						return
					}
					_, _ = io.Copy(io.Discard, req.Body)
					if strings.HasSuffix(req.URL.Path, "/runs") {
						if req.Header.Get("Idempotency-Key") != "run-1" {
							t.Error("the key did not arrive")
						}
						runs.Add(1)
						return // drop the connection
					}
					fmt.Fprint(conn, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}")
				}
			}()
		}
	}()
	c, err := arker.New(arker.Options{APIKey: "k", BaseURL: "http://" + listener.Addr().String()})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := c.GetVM(context.Background(), "vm_1"); err != nil { // leaves a connection to reuse
		t.Fatal(err)
	}
	_, err = c.VM("vm_1").Run(context.Background(), arker.RunRequest{Command: "true", IdempotencyKey: "run-1"})
	if err == nil || runs.Load() != 1 {
		t.Fatalf("sent %d times: %v", runs.Load(), err)
	}
}

func TestAFailedDownloadKeepsTheSignedURLOutOfItsError(t *testing.T) {
	c := limitedClient(t, nil, func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprint(w, `{"presigned_url":"http://127.0.0.1:1/f?X-Amz-Signature=secret"}`)
	})
	_, err := c.VM("vm_1").ReadFile(context.Background(), "/f")
	if err == nil || strings.Contains(err.Error(), "secret") || !strings.Contains(err.Error(), "/f") {
		t.Fatalf("got %v", err)
	}
}

func TestGetRunIsCompletedOnlyOnceTheRunIs(t *testing.T) {
	for state, completed := range map[string]bool{
		"pending": false, "running": false, "completed": true, "failed": true, "cancelled": true,
	} {
		c := limitedClient(t, nil, func(w http.ResponseWriter, _ *http.Request) {
			fmt.Fprintf(w, `{"run_id":"run_1","state":%q,"exit_code":null,"stdout":"so far","stdout_encoding":"utf-8"}`, state)
		})
		run, err := c.VM("vm_1").GetRun(context.Background(), "run_1")
		if err != nil {
			t.Fatal(err)
		}
		if run.Completed() != completed || run.State != state || run.Stdout != "so far" {
			t.Errorf("a %s run reports Completed() = %v, state %q, output %q", state, run.Completed(), run.State, run.Stdout)
		}
	}
}
