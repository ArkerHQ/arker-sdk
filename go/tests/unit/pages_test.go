package unit

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"testing"

	"github.com/ArkerHQ/arker-sdk/go"
)

func TestAllWalksEveryPageWithTheSameFilters(t *testing.T) {
	var asked []string
	broken := false
	c, done := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		asked = append(asked, r.URL.RawQuery)
		switch r.URL.Query().Get("cursor") {
		case "":
			fmt.Fprint(w, `{"runs":[{"run_id":"r1"},{"run_id":"r2"}],"next_cursor":"two"}`)
		case "two":
			if broken {
				w.WriteHeader(http.StatusForbidden)
				return
			}
			fmt.Fprint(w, `{"runs":[{"run_id":"r3"}],"next_cursor":null}`)
		}
	})
	defer done()
	walk := func(limit int) (ids []string, err error) {
		for run, failed := range c.VM("vm_1").AllRuns(context.Background(), arker.ListRunsOptions{State: "failed"}) {
			if failed != nil {
				return ids, failed
			}
			if ids = append(ids, run.RunID); len(ids) == limit {
				break
			}
		}
		return ids, nil
	}

	ids, err := walk(0)
	if err != nil || !slices.Equal(ids, []string{"r1", "r2", "r3"}) {
		t.Fatalf("got %v, %v", ids, err)
	}
	if !slices.Equal(asked, []string{"state=failed", "cursor=two&state=failed"}) {
		t.Fatalf("asked %q", asked)
	}
	asked = nil
	if ids, _ = walk(1); len(ids) != 1 || len(asked) != 1 {
		t.Fatalf("stopping after one row asked for %d pages", len(asked))
	}
	broken = true
	if ids, err = walk(0); err == nil || len(ids) != 2 {
		t.Fatalf("a page that fails must end the walk with its error: %v, %v", ids, err)
	}
}

func TestAllEventsSendsOnlyTheLimitWithACursor(t *testing.T) {
	var asked []string
	c, done := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		asked = append(asked, r.URL.RawQuery)
		next := "null"
		if r.URL.Query().Get("cursor") == "" {
			next = `"two"`
		}
		fmt.Fprintf(w, `{"events":[{"id":"e%d"}],"next_cursor":%s}`, len(asked), next)
	})
	defer done()
	events := c.AllEvents(context.Background(), arker.ListEventsOptions{States: []string{"failed"}, Limit: 1})
	for range 2 { // ranging again starts again
		asked = nil
		for _, err := range events {
			if err != nil {
				t.Fatal(err)
			}
		}
		if !slices.Equal(asked, []string{"limit=1&states=failed", "cursor=two&limit=1"}) {
			t.Fatalf("asked %q", asked)
		}
	}
}
