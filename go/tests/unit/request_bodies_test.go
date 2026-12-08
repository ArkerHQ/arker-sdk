package unit

import (
	"encoding/json"
	"os"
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

// Operations with a JSON body that this SDK does not encode from a request type.
var bodyNotTyped = map[string]string{
	"putVmPolicies":    "takes the policy document itself",
	"sync":             "sends file bytes",
	"createMount":      "takes the filesystem id and path as arguments",
	"createFilesystem": "takes the name as an argument",
}

// Body properties the SDK handles itself: the API refuses a Dockerfile, and
// the SDKs build it.
var bodyHandledInClient = map[string]string{"fork": "dockerfile"}

// specBodies maps each operation with a JSON request body to its writable
// properties, and to the subset that is not deprecated.
func specBodies(t *testing.T) (all, current map[string][]string) {
	t.Helper()
	raw, err := os.ReadFile("../../../openapi.json")
	if err != nil {
		t.Fatal(err)
	}
	type schema struct {
		Ref        string            `json:"$ref"`
		OneOf      []schema          `json:"oneOf"`
		Properties map[string]schema `json:"properties"`
		ReadOnly   bool              `json:"readOnly"`
		Deprecated bool              `json:"deprecated"`
	}
	var spec struct {
		Paths      map[string]map[string]json.RawMessage `json:"paths"`
		Components struct {
			Schemas map[string]schema `json:"schemas"`
		} `json:"components"`
	}
	if err := json.Unmarshal(raw, &spec); err != nil {
		t.Fatal(err)
	}
	var properties func(schema) map[string]schema
	properties = func(s schema) map[string]schema {
		if s.Ref != "" {
			return properties(spec.Components.Schemas[s.Ref[strings.LastIndex(s.Ref, "/")+1:]])
		}
		out := map[string]schema{}
		for _, variant := range s.OneOf {
			for name, p := range properties(variant) {
				out[name] = p
			}
		}
		for name, p := range s.Properties {
			out[name] = p
		}
		return out
	}
	all, current = map[string][]string{}, map[string][]string{}
	for _, item := range spec.Paths {
		if strings.Contains(string(item["parameters"]), "WorkerIncarnation") {
			continue // the pool worker protocol is spoken by workers, not by the SDK
		}
		for method, raw := range item {
			var op struct {
				OperationID string `json:"operationId"`
				RequestBody struct {
					Content map[string]struct {
						Schema schema `json:"schema"`
					} `json:"content"`
				} `json:"requestBody"`
			}
			if method == "parameters" || json.Unmarshal(raw, &op) != nil {
				continue
			}
			body, ok := op.RequestBody.Content["application/json"]
			if !ok {
				continue
			}
			for name, p := range properties(body.Schema) {
				if p.ReadOnly {
					continue
				}
				all[op.OperationID] = append(all[op.OperationID], name)
				if !p.Deprecated {
					current[op.OperationID] = append(current[op.OperationID], name)
				}
			}
		}
	}
	return all, current
}

func jsonFields(v any) []string {
	var names []string
	typ := reflect.TypeOf(v)
	for i := range typ.NumField() {
		name, _, _ := strings.Cut(typ.Field(i).Tag.Get("json"), ",")
		if name != "" && name != "-" {
			names = append(names, name)
		}
	}
	return names
}

func TestEveryOperationWithABodyIsTypedOrNamed(t *testing.T) {
	all, _ := specBodies(t)
	for op := range all {
		if _, ok := requestBodies[op]; !ok && bodyNotTyped[op] == "" {
			t.Errorf("%s takes a JSON body; add its request type to requestBodies or bodyNotTyped", op)
		}
	}
}

// A request type carries every current property of its body, and nothing the
// body does not declare.
func TestRequestTypesMatchTheirBodies(t *testing.T) {
	all, current := specBodies(t)
	for op, body := range requestBodies {
		fields := jsonFields(body)
		for _, name := range current[op] {
			if !slices.Contains(fields, name) && bodyHandledInClient[op] != name {
				t.Errorf("%s: %T has no field for %q", op, body, name)
			}
		}
		for _, name := range fields {
			if !slices.Contains(all[op], name) {
				t.Errorf("%s: %T sends %q, which openapi.json does not declare", op, body, name)
			}
		}
	}
}
