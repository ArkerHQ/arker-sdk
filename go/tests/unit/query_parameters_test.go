package unit

import (
	"context"
	"slices"
	"testing"

	"github.com/ArkerHQ/arker-sdk/go"
)

// Operations with query parameters that this SDK does not call.
var notCalled = map[string]bool{"listEvents": true, "getVmMetrics": true}

// Each call passes every option its method takes.
var queryCalls = map[string]func(context.Context, *arker.Client) error{
	"listVms": func(ctx context.Context, c *arker.Client) error {
		_, err := c.ListVMs(ctx, arker.ListVMsOptions{
			Cursor: "c", Limit: 1, Region: "us-west-2", Provider: "aws", OrgID: "o", State: "running",
			Public: ptr(true), Platform: "p", CreatedAfter: ts, CreatedBefore: ts, PoolID: "p",
			Metadata: map[string]string{"team": "infra"},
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
	"attachSessionPty": func(ctx context.Context, c *arker.Client) error {
		_, err := c.VM("vm_1").ConnectPTY(ctx, arker.PTYOptions{
			SessionID: "s1", Cols: ptr(80), Rows: ptr(24), Command: "/bin/sh", Persist: ptr(true),
			IdleTimeout: ptr(60), UseTicket: ptr(false),
		})
		return err
	},
}

const ts = "2026-01-01T00:00:00Z"

func TestEveryOperationWithQueryParametersIsCalledOrNamed(t *testing.T) {
	for op, spec := range specOperations(t) {
		if _, ok := queryCalls[op]; len(spec.Query) > 0 && !ok && !notCalled[op] {
			t.Errorf("%s declares query parameters; add it to queryCalls or notCalled", op)
		}
	}
}

func TestCallsSendEveryDeclaredQueryParameter(t *testing.T) {
	declared := specOperations(t)
	for op, call := range queryCalls {
		t.Run(op, func(t *testing.T) {
			// The ticket is minted by the SDK, not passed in.
			want := slices.DeleteFunc(slices.Clone(declared[op].Query), func(name string) bool {
				return op == "attachSessionPty" && name == "ticket"
			})
			if len(want) == 0 {
				t.Fatalf("%s is not an operation with query parameters in openapi.json", op)
			}
			requests := capture(t, call)
			if len(requests) != 1 || !slices.Equal(requests[0].query, want) {
				t.Errorf("sent %v, openapi.json declares %v", requests, want)
			}
		})
	}
}
