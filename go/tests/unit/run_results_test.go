package unit

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"

	"github.com/ArkerHQ/arker-sdk/go"
)

// Every SDK replays tests/contract-fixtures/run-results.json.
func TestRunReturnsTheResultEverySDKReturns(t *testing.T) {
	raw, err := os.ReadFile("../../../tests/contract-fixtures/run-results.json")
	if err != nil {
		t.Fatal(err)
	}
	type wanted struct {
		Type       string  `json:"type"`
		RunID      string  `json:"run_id"`
		SessionID  string  `json:"session_id"`
		State      string  `json:"state"`
		ExitCode   *int    `json:"exit_code"`
		Stdout     string  `json:"stdout"`
		Stderr     string  `json:"stderr"`
		FailReason *string `json:"fail_reason"`
	}
	var fixture struct {
		Cases []struct {
			Name    string `json:"name"`
			Options struct {
				TimeToBackground *int `json:"time_to_background"`
			} `json:"options"`
			Responses []struct {
				Method string          `json:"method"`
				Path   string          `json:"path"`
				Status int             `json:"status"`
				Body   json.RawMessage `json:"body"`
			} `json:"responses"`
			Expect wanted `json:"expect"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &fixture); err != nil || len(fixture.Cases) == 0 {
		t.Fatalf("%d cases: %v", len(fixture.Cases), err)
	}
	for _, tc := range fixture.Cases {
		t.Run(tc.Name, func(t *testing.T) {
			sent := 0
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if sent == len(tc.Responses) || r.Method != tc.Responses[sent].Method || r.URL.Path != tc.Responses[sent].Path {
					t.Errorf("request %d is %s %s", sent, r.Method, r.URL.Path)
					w.WriteHeader(http.StatusTeapot)
					return
				}
				w.WriteHeader(max(http.StatusOK, tc.Responses[sent].Status))
				_, _ = w.Write(tc.Responses[sent].Body)
				sent++
			}))
			defer server.Close()
			c, err := arker.New(arker.Options{APIKey: "k", BaseURL: server.URL})
			if err != nil {
				t.Fatal(err)
			}
			got, err := c.VM("vm_1").Run(context.Background(), arker.RunRequest{Command: "x", TimeToBackground: tc.Options.TimeToBackground})
			if err != nil || sent != len(tc.Responses) {
				t.Fatalf("%d of %d requests: %v", sent, len(tc.Responses), err)
			}
			result := wanted{got.Type, got.RunID, got.SessionID, got.State, got.ExitCode, got.Stdout, got.Stderr, nil}
			if got.FailReason != "" {
				result.FailReason = &got.FailReason
			}
			have, _ := json.Marshal(result)
			want, _ := json.Marshal(tc.Expect)
			if string(have) != string(want) {
				t.Errorf("got  %s\nwant %s", have, want)
			}
		})
	}
}
