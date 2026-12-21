package unit

import (
	"context"
	"encoding/json"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/ArkerHQ/arker-sdk/go"
)

// specOperation is what the SDK must send for one operation in openapi.json.
type specOperation struct {
	Query []string // sorted, without deprecated parameters
	// Writable body properties, and the subset that is not deprecated.
	Body, CurrentBody []string
}

// specOperations reads openapi.json. The pool worker protocol is spoken by
// workers, not by the SDK, so its operations are left out.
func specOperations(t *testing.T) map[string]specOperation {
	t.Helper()
	raw, err := os.ReadFile("../../../openapi.json")
	if err != nil {
		t.Fatal(err)
	}
	type parameter struct {
		Ref        string `json:"$ref"`
		Name       string `json:"name"`
		In         string `json:"in"`
		Deprecated bool   `json:"deprecated"`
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
			Parameters map[string]parameter `json:"parameters"`
			Schemas    map[string]schema    `json:"schemas"`
		} `json:"components"`
	}
	if err := json.Unmarshal(raw, &spec); err != nil {
		t.Fatal(err)
	}
	refName := func(ref string) string { return ref[strings.LastIndex(ref, "/")+1:] }
	var properties func(schema) map[string]schema
	properties = func(s schema) map[string]schema {
		if s.Ref != "" {
			return properties(spec.Components.Schemas[refName(s.Ref)])
		}
		out := map[string]schema{}
		for _, variant := range s.OneOf {
			maps.Copy(out, properties(variant))
		}
		maps.Copy(out, s.Properties)
		return out
	}
	found := map[string]specOperation{}
	for _, item := range spec.Paths {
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
				RequestBody struct {
					Content map[string]struct {
						Schema schema `json:"schema"`
					} `json:"content"`
				} `json:"requestBody"`
			}
			if err := json.Unmarshal(raw, &op); err != nil {
				t.Fatal(err)
			}
			var out specOperation
			workerProtocol := false
			for _, p := range append(slices.Clone(shared), op.Parameters...) {
				workerProtocol = workerProtocol || refName(p.Ref) == "WorkerIncarnation"
				if p.Ref != "" {
					p = spec.Components.Parameters[refName(p.Ref)]
				}
				if p.In == "query" && !p.Deprecated {
					out.Query = append(out.Query, p.Name)
				}
			}
			if workerProtocol {
				continue
			}
			if body, ok := op.RequestBody.Content["application/json"]; ok {
				for name, p := range properties(body.Schema) {
					if !p.ReadOnly {
						out.Body = append(out.Body, name)
					}
					if !p.ReadOnly && !p.Deprecated {
						out.CurrentBody = append(out.CurrentBody, name)
					}
				}
			}
			slices.Sort(out.Query)
			found[op.OperationID] = out
		}
	}
	return found
}

// sent is what one request carried: its query keys, sorted, and the top-level
// keys of its JSON body.
type sent struct{ query, body []string }

// capture runs call against a server that answers every request with 418, and
// returns what each request carried.
func capture(t *testing.T, call func(context.Context, *arker.Client) error) []sent {
	t.Helper()
	var requests []sent
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req sent
		for key := range r.URL.Query() {
			// `metadata[team]` is one key of the parameter `metadata`.
			name, _, _ := strings.Cut(key, "[")
			req.query = append(req.query, name)
		}
		slices.Sort(req.query)
		var body map[string]json.RawMessage
		if raw, _ := io.ReadAll(r.Body); json.Unmarshal(raw, &body) == nil {
			req.body = slices.Collect(maps.Keys(body))
		}
		requests = append(requests, req)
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
	return requests
}

func ptr[T any](v T) *T { return &v }
