package unit

import (
	"context"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/ArkerHQ/arker-sdk/go"
)

// The calls that are not generated from openapi.json must send everything it
// declares for them.

func TestHandWrittenBodiesMatchTheContract(t *testing.T) {
	fields := func(request any) (names []string) {
		typ := reflect.TypeOf(request)
		for i := range typ.NumField() {
			if name, _, _ := strings.Cut(typ.Field(i).Tag.Get("json"), ","); name != "" && name != "-" {
				names = append(names, name)
			}
		}
		return names
	}
	sync := capture(t, func(ctx context.Context, c *arker.Client) error {
		_, _ = c.VM("vm_1").ReadFile(ctx, "/f")
		return c.VM("vm_1").WriteFile(ctx, "/f", []byte("x"))
	})
	if len(sync) != 2 {
		t.Fatalf("a read and a write made %d requests", len(sync))
	}
	for op, sent := range map[string][]string{
		// The API refuses a Dockerfile, and so does Fork.
		"fork":      append(fields(arker.ForkRequest{}), "dockerfile"),
		"patchVm":   fields(arker.UpdateRequest{}),
		"createRun": fields(arker.RunRequest{}),
		"sync":      append(sync[0].body, sync[1].body...),
	} {
		spec := specOperations(t)[op]
		if len(spec.Query) > 0 {
			t.Errorf("%s: nothing sends the query parameters %v", op, spec.Query)
		}
		for _, name := range spec.CurrentBody {
			if !slices.Contains(sent, name) {
				t.Errorf("%s: nothing sends %q", op, name)
			}
		}
		for _, name := range sent {
			if !slices.Contains(spec.Body, name) {
				t.Errorf("%s: sends %q, which openapi.json does not declare", op, name)
			}
		}
	}
}

func TestConnectPTYSendsEveryDeclaredParameter(t *testing.T) {
	requests := capture(t, func(ctx context.Context, c *arker.Client) error {
		_, err := c.VM("vm_1").ConnectPTY(ctx, arker.PTYOptions{
			SessionID: "s1", Cols: arker.Ptr(80), Rows: arker.Ptr(24), Command: "/bin/sh", Persist: arker.Ptr(true),
			IdleTimeout: arker.Ptr(60), UseTicket: arker.Ptr(false),
		})
		return err
	})
	// The ticket is minted by the SDK, not passed in.
	want := slices.DeleteFunc(specOperations(t)["attachSessionPty"].Query, func(name string) bool { return name == "ticket" })
	if len(want) == 0 || len(requests) != 1 || !slices.Equal(requests[0].query, want) {
		t.Errorf("sent %v, openapi.json declares %v", requests, want)
	}
}
