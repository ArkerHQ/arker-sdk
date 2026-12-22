package unit

import (
	"context"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/ArkerHQ/arker-sdk/go"
)

// The request type each operation's JSON body is encoded from.
var requestBodies = map[string]any{
	"fork":          arker.ForkRequest{},
	"patchVm":       arker.UpdateRequest{},
	"createRun":     arker.RunRequest{},
	"createSession": arker.CreateSessionRequest{},
	"patchSession":  arker.UpdateSessionRequest{},
	"createPool":    arker.CreatePoolRequest{},
	"updatePool":    arker.UpdatePoolRequest{},
	"createApiKey":  arker.CreateAPIKeyRequest{},
}

// Operations whose body the SDK builds from arguments. Together, each
// operation's calls pass every argument its methods take.
var bodyCalls = map[string][]func(context.Context, *arker.Client) error{
	"sync": {
		func(ctx context.Context, c *arker.Client) error {
			_, err := c.VM("vm_1").ReadFile(ctx, "/f")
			return err
		},
		func(ctx context.Context, c *arker.Client) error {
			return c.VM("vm_1").WriteFile(ctx, "/f", []byte("x"))
		},
	},
	"createMount": {func(ctx context.Context, c *arker.Client) error {
		_, err := c.VM("vm_1").CreateMount(ctx, "f", "/mnt")
		return err
	}},
	"createFilesystem": {func(ctx context.Context, c *arker.Client) error {
		_, err := c.CreateFilesystem(ctx, arker.CreateFilesystemRequest{Name: "n", Type: "cache"})
		return err
	}},
	"retirePoolWorker": {func(ctx context.Context, c *arker.Client) error {
		_, err := c.RetirePoolWorker(ctx, "p1", "w1", true)
		return err
	}},
}

// SetPolicies sends PolicyDoc, which is also the shape the API returns and
// carries fields a write does not take.
var bodyNotChecked = map[string]bool{"putVmPolicies": true}

// Body properties the SDK handles itself: the API refuses a Dockerfile, and
// the SDKs build it.
var bodyHandledInClient = map[string]string{"fork": "dockerfile"}

func TestEveryOperationWithABodyIsChecked(t *testing.T) {
	for op, spec := range specOperations(t) {
		_, typed := requestBodies[op]
		_, called := bodyCalls[op]
		if len(spec.Body) > 0 && !typed && !called && !bodyNotChecked[op] {
			t.Errorf("%s takes a JSON body; add it to requestBodies, bodyCalls or bodyNotChecked", op)
		}
	}
}

// Every name a request carries is declared, and together the requests carry
// every current property of the body.
func checkBody(t *testing.T, op string, spec specOperation, names [][]string) {
	t.Helper()
	carried := slices.Concat(names...)
	for _, name := range spec.CurrentBody {
		if !slices.Contains(carried, name) && bodyHandledInClient[op] != name {
			t.Errorf("%s: nothing sends %q", op, name)
		}
	}
	for _, name := range carried {
		if !slices.Contains(spec.Body, name) {
			t.Errorf("%s: sends %q, which openapi.json does not declare", op, name)
		}
	}
}

func TestRequestTypesMatchTheirBodies(t *testing.T) {
	specs := specOperations(t)
	for op, body := range requestBodies {
		var fields []string
		typ := reflect.TypeOf(body)
		for i := range typ.NumField() {
			if name, _, _ := strings.Cut(typ.Field(i).Tag.Get("json"), ","); name != "" && name != "-" {
				fields = append(fields, name)
			}
		}
		checkBody(t, op, specs[op], [][]string{fields})
	}
}

func TestCallsSendEveryDeclaredBodyProperty(t *testing.T) {
	specs := specOperations(t)
	for op, calls := range bodyCalls {
		var names [][]string
		for _, call := range calls {
			requests := capture(t, call)
			if len(requests) != 1 {
				t.Fatalf("%s: want one request, got %d", op, len(requests))
			}
			names = append(names, requests[0].body)
		}
		checkBody(t, op, specs[op], names)
	}
}
