package unit

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/ArkerHQ/arker-sdk/go"
)

// Operations with query parameters that this SDK does not call.
var notCalled = map[string]bool{"listEvents": true, "getVmMetrics": true}

// specQueryParameters maps each operation in openapi.json to the query
// parameters it declares. A sync that adds one fails these tests until the
// SDK sends it.
func specQueryParameters(t *testing.T) map[string][]string {
	t.Helper()
	raw, err := os.ReadFile("../../../openapi.json")
	if err != nil {
		t.Fatal(err)
	}
	type parameter struct {
		Ref  string `json:"$ref"`
		Name string `json:"name"`
		In   string `json:"in"`
	}
	var spec struct {
		Paths      map[string]map[string]json.RawMessage `json:"paths"`
		Components struct {
			Parameters map[string]parameter `json:"parameters"`
		} `json:"components"`
	}
	if err := json.Unmarshal(raw, &spec); err != nil {
		t.Fatal(err)
	}
	resolve := func(p parameter) parameter {
		if p.Ref != "" {
			return spec.Components.Parameters[p.Ref[strings.LastIndex(p.Ref, "/")+1:]]
		}
		return p
	}
	found := map[string][]string{}
	for path, item := range spec.Paths {
		// The pool worker protocol is spoken by workers, not by the SDK.
		if strings.Contains(path, "/workers/") {
			continue
		}
		var shared []parameter
		if raw, ok := item["parameters"]; ok {
			if err := json.Unmarshal(raw, &shared); err != nil {
				t.Fatal(err)
			}
		}
		for method, raw := range item {
			if method == "parameters" {
				continue
			}
			var op struct {
				OperationID string      `json:"operationId"`
				Parameters  []parameter `json:"parameters"`
			}
			if err := json.Unmarshal(raw, &op); err != nil {
				t.Fatal(err)
			}
			var names []string
			for _, p := range append(append([]parameter{}, shared...), op.Parameters...) {
				if p = resolve(p); p.In == "query" {
					names = append(names, p.Name)
				}
			}
			if len(names) > 0 {
				sort.Strings(names)
				found[op.OperationID] = names
			}
		}
	}
	return found
}

// Each call passes every option its method takes.
var queryCalls = map[string]func(context.Context, *arker.Client) error{
	"listVms": func(ctx context.Context, c *arker.Client) error {
		_, err := c.ListVMs(ctx, arker.ListVMsOptions{
			Cursor: "c", Limit: 1, Region: "us-west-2", Provider: "aws", OrgID: "o", State: "running",
			Public: ptr(true), Platform: "p", CreatedAfter: ts, CreatedBefore: ts, PoolID: "p",
		})
		return err
	},
	"listOrgRuns": func(ctx context.Context, c *arker.Client) error {
		_, err := c.ListRuns(ctx, arker.ListOrgRunsOptions{
			Since: ptr(1), Until: ptr(2), VM: "v", VMIDs: []string{"v"}, Search: "s", Limit: 1, Offset: 1,
			Lite: ptr(true), Runtime: "r", Endpoint: "run", Actions: []string{"a"}, Status: []string{"200"},
			StatusMin: ptr(200), StatusMax: ptr(299), Sort: "when", Dir: "asc",
		})
		return err
	},
	"listFilesystems": func(ctx context.Context, c *arker.Client) error {
		_, err := c.ListFilesystems(ctx, arker.ListFilesystemsOptions{Cursor: "c", Limit: 1, NamePrefix: "n"})
		return err
	},
	"listPools": func(ctx context.Context, c *arker.Client) error {
		_, err := c.ListPools(ctx, arker.ListPoolsOptions{Cursor: "c", Limit: 1})
		return err
	},
	"listMounts": func(ctx context.Context, c *arker.Client) error {
		_, err := c.VM("vm_1").ListMounts(ctx, arker.ListMountsOptions{Cursor: "c", Limit: 1, FilesystemID: "f"})
		return err
	},
	"listRuns": func(ctx context.Context, c *arker.Client) error {
		_, err := c.VM("vm_1").ListRuns(ctx, arker.ListRunsOptions{
			Cursor: "c", Limit: 1, State: "running", StartedAfter: ts, StartedBefore: ts, CompletedAfter: ts,
		})
		return err
	},
	"listSessions": func(ctx context.Context, c *arker.Client) error {
		_, err := c.VM("vm_1").ListSessions(ctx, arker.ListSessionsOptions{Cursor: "c", Limit: 1, State: "idle"})
		return err
	},
	// The ticket is minted by the SDK, not passed in, so the header-auth path
	// leaves it out.
	"attachSessionPty": func(ctx context.Context, c *arker.Client) error {
		_, err := c.VM("vm_1").ConnectPTY(ctx, arker.PTYOptions{
			SessionID: "s1", Cols: ptr(80), Rows: ptr(24), Command: "/bin/sh", Persist: ptr(true),
			IdleTimeout: ptr(60), CancelTTLSecs: ptr(60), UseTicket: ptr(false),
		})
		return err
	},
}

const ts = "2026-01-01T00:00:00Z"

func ptr[T any](v T) *T { return &v }

func TestEveryOperationWithQueryParametersIsCalledOrNamed(t *testing.T) {
	declared := specQueryParameters(t)
	for op := range declared {
		if _, ok := queryCalls[op]; !ok && !notCalled[op] {
			t.Errorf("%s declares query parameters; add it to queryCalls or notCalled", op)
		}
	}
	for op := range queryCalls {
		if _, ok := declared[op]; !ok {
			t.Errorf("%s is not an operation with query parameters in openapi.json", op)
		}
	}
}

func TestCallsSendEveryDeclaredQueryParameter(t *testing.T) {
	declared := specQueryParameters(t)
	declared["attachSessionPty"] = without(declared["attachSessionPty"], "ticket")
	for op, call := range queryCalls {
		t.Run(op, func(t *testing.T) {
			var sent []string
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				for key := range r.URL.Query() {
					sent = append(sent, key)
				}
				w.WriteHeader(http.StatusTeapot)
			}))
			defer server.Close()
			client, err := arker.New(arker.Options{
				APIKey: "k", BaseURL: server.URL, ControlBaseURL: server.URL, Retry: &arker.Retry{Attempts: 1},
			})
			if err != nil {
				t.Fatal(err)
			}
			_ = call(context.Background(), client)
			sort.Strings(sent)
			if !reflect.DeepEqual(sent, declared[op]) {
				t.Errorf("sent %v, openapi.json declares %v", sent, declared[op])
			}
		})
	}
}

func without(names []string, drop string) []string {
	var kept []string
	for _, name := range names {
		if name != drop {
			kept = append(kept, name)
		}
	}
	return kept
}
