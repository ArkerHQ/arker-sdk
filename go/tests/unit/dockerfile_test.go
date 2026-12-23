package unit

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/ArkerHQ/arker-sdk/go"
	"github.com/ArkerHQ/arker-sdk/go/internal/dockerfile"
)

type dockerfileCases struct {
	Dockerfiles []struct {
		Name, Dockerfile, Image, Error string
		Steps                          []dockerfile.Step
	}
	Dockerignores []struct {
		Name, Dockerignore string
		Ignored, Kept      []string
	}
	Builds []struct {
		Name, Dockerfile, Start, Error string
		Files, Links, Downloads        map[string]string
		Calls                          [][]string
	}
}

func readDockerfileCases(t *testing.T) (cases dockerfileCases) {
	t.Helper()
	raw, err := os.ReadFile("../../../tests/dockerfile-cases.json")
	if err != nil {
		t.Fatalf("read cases: %v", err)
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatalf("parse cases: %v", err)
	}
	if len(cases.Dockerfiles) == 0 || len(cases.Dockerignores) == 0 || len(cases.Builds) == 0 {
		t.Fatal("no cases")
	}
	return cases
}

func wantError(t *testing.T, err error, text string) {
	t.Helper()
	if (err != nil) != (text != "") || err != nil && !strings.Contains(err.Error(), text) {
		t.Errorf("got error %v, want %q", err, text)
	}
}

func TestDockerfileTextCasesSharedByEverySDK(t *testing.T) {
	cases := readDockerfileCases(t)
	for _, tc := range cases.Dockerfiles {
		t.Run(tc.Name, func(t *testing.T) {
			image, steps, err := dockerfile.Parse(tc.Dockerfile)
			wantError(t, err, tc.Error)
			if image != tc.Image || len(steps)+len(tc.Steps) > 0 && !reflect.DeepEqual(steps, tc.Steps) {
				t.Errorf("got %q %+v, want %q %+v", image, steps, tc.Image, tc.Steps)
			}
		})
	}
	for _, tc := range cases.Dockerignores {
		t.Run(tc.Name, func(t *testing.T) {
			ignored := dockerfile.Ignore(tc.Dockerignore)
			for _, path := range tc.Ignored {
				if !ignored(path) {
					t.Errorf("%s was kept", path)
				}
			}
			for _, path := range tc.Kept {
				if ignored(path) {
					t.Errorf("%s was ignored", path)
				}
			}
		})
	}
}

func TestDockerfileBuildCasesSharedByEverySDK(t *testing.T) {
	for _, tc := range readDockerfileCases(t).Builds {
		t.Run(tc.Name, func(t *testing.T) {
			dir := t.TempDir()
			for name, content := range tc.Files {
				write(t, dir, name, content)
				if strings.HasPrefix(content, "#!") {
					if err := os.Chmod(filepath.Join(dir, name), 0o755); err != nil {
						t.Fatal(err)
					}
				}
			}
			for link, target := range tc.Links {
				if err := os.Symlink(target, filepath.Join(dir, link)); err != nil {
					t.Fatal(err)
				}
			}
			c, calls := buildServer(t, tc.Start, tc.Downloads, succeed)
			vm, err := c.Fork(context.Background(), arker.ForkRequest{Dockerfile: tc.Dockerfile, Context: dir})
			wantError(t, err, tc.Error)
			image := strings.Fields(tc.Dockerfile)[1]
			want := append([][]string{{"fork", image}}, tc.Calls...)
			if tc.Error != "" {
				want = append(want, []string{"delete"})
			} else if vm == nil || vm.ID != "vm_child" {
				t.Errorf("got VM %+v", vm)
			}
			wantCalls(t, *calls, want)
		})
	}
}

func wantCalls(t *testing.T, got, want [][]string) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got calls %q\nwant %q", got, want)
	}
}

// downloads answers for example.com and passes every other request on.
type downloads map[string]string

func (d downloads) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.URL.Host != "example.com" {
		return http.DefaultTransport.RoundTrip(r)
	}
	recorder := httptest.NewRecorder()
	if content, ok := d[r.URL.String()]; ok {
		_, _ = io.WriteString(recorder, content)
	} else {
		http.NotFound(recorder, r)
	}
	return recorder.Result(), nil
}

// buildServer records what a build asks of the API. The VM is in the directory
// start, or in the one Docker starts in if that is empty. answer may reply to a
// command itself, and returns false to let it succeed.
func buildServer(t *testing.T, start string, urls downloads, answer func(w http.ResponseWriter, command string) bool) (*arker.Client, *[][]string) {
	t.Helper()
	var calls [][]string
	var archive []byte
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Image, Command, Op string
			Writes             []struct{ Path, Content string }
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		switch {
		case r.Method == http.MethodDelete:
			calls = append(calls, []string{"delete"})
			answer(w, "delete")
		case r.URL.Path == "/v1/fork":
			calls = append(calls, []string{"fork", body.Image})
			fmt.Fprint(w, forkVM)
		case body.Op == "manifest":
			fmt.Fprint(w, `{"entries":[]}`)
		case body.Op == "write":
			data, _ := base64.StdEncoding.DecodeString(body.Writes[0].Content)
			if archive = data; !strings.HasPrefix(body.Writes[0].Path, "/tmp/.arker-") {
				calls = append(calls, []string{"write", body.Writes[0].Path, string(data)})
			}
			fmt.Fprint(w, `{"results":[{"complete":true,"written":true}]}`)
		default:
			if strings.HasSuffix(body.Command, "; pwd") {
				fmt.Fprintf(w, `{"state":"completed","exit_code":0,"stdout":%q}`, start+"\n")
				return
			}
			if _, extract, ok := strings.Cut(body.Command, " -C "); ok {
				root, _, _ := strings.Cut(extract, ";")
				calls = append(calls, append([]string{"sync", root}, tarNames(t, bytes.NewReader(archive), "tar.gz")...))
			} else {
				calls = append(calls, []string{"run", body.Command})
				if answer(w, body.Command) {
					return
				}
			}
			fmt.Fprint(w, `{"run_id":"r1","state":"completed","exit_code":0}`)
		}
	}))
	t.Cleanup(server.Close)
	c, err := arker.New(arker.Options{
		APIKey: "k", BaseURL: server.URL, Retry: fastRetry, HTTPClient: &http.Client{Transport: urls},
	})
	if err != nil {
		t.Fatal(err)
	}
	return c, &calls
}

func succeed(http.ResponseWriter, string) bool { return false }

// The context is the Dockerfile's directory, reached here through a symlink.
func TestDockerfilePathGivesTheContext(t *testing.T) {
	dir, elsewhere := t.TempDir(), t.TempDir()
	write(t, dir, "Dockerfile", "FROM ubuntu\nCOPY . /app\nCOPY out /app\n")
	write(t, dir, ".dockerignore", "*\n!keep.txt\n!out\n")
	write(t, dir, "keep.txt", "k")
	write(t, elsewhere, "secret", "s")
	link := filepath.Join(elsewhere, "link")
	for from, to := range map[string]string{link: dir, filepath.Join(dir, "out"): filepath.Join(elsewhere, "secret")} {
		if err := os.Symlink(to, from); err != nil {
			t.Fatal(err)
		}
	}
	c, calls := buildServer(t, "", nil, succeed)
	_, err := c.Fork(context.Background(), arker.ForkRequest{Dockerfile: filepath.Join(link, "Dockerfile")})
	wantError(t, err, "out names a path outside the build context")
	wantCalls(t, *calls, [][]string{{"fork", "ubuntu"}, {"sync", "/app", "keep.txt"}, {"delete"}})
}

func TestAFailedBuildDeletesItsVM(t *testing.T) {
	for _, tc := range []struct {
		name     string
		failing  int // how many deletes fail first
		cancel   bool
		exit     string
		deletes  int
		messages []string
	}{
		{name: "a failed command", exit: "17", deletes: 1, messages: []string{"RUN step", "17", "no space"}},
		{name: "no exit status", exit: "null", deletes: 1, messages: []string{"no exit status"}},
		{name: "a context that ended", cancel: true, exit: "0", deletes: 1, messages: []string{"context canceled"}},
		{name: "a delete that works later", failing: 2, exit: "1", deletes: 3, messages: []string{"exit code 1"}},
		{name: "a delete that never works", failing: 3, exit: "1", deletes: 3,
			messages: []string{"exit code 1", "vm_child could not be deleted"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			failures := tc.failing
			c, calls := buildServer(t, "", nil, func(w http.ResponseWriter, command string) bool {
				if command == "delete" {
					if failures--; failures >= 0 {
						w.WriteHeader(http.StatusInternalServerError)
					}
					return true
				}
				if tc.cancel {
					cancel()
				}
				fmt.Fprintf(w, `{"run_id":"r1","state":"completed","exit_code":%s,"stderr":"no space"}`, tc.exit)
				return true
			})
			vm, err := c.Fork(ctx, arker.ForkRequest{Dockerfile: "FROM ubuntu\nRUN one\nRUN two\n"})
			if vm != nil || err == nil {
				t.Fatalf("got %v, error %v", vm, err)
			}
			for _, message := range tc.messages {
				if !strings.Contains(err.Error(), message) {
					t.Errorf("error %q does not say %q", err, message)
				}
			}
			want := [][]string{{"fork", "ubuntu"}, {"run", "(\none\n)"}}
			for range tc.deletes {
				want = append(want, []string{"delete"})
			}
			wantCalls(t, *calls, want)
		})
	}
}

func TestABuildThatCannotFindItsDirectoryFails(t *testing.T) {
	for _, exit := range []string{"1", "null"} {
		deleted := false
		c, done := testClient(t, func(w http.ResponseWriter, r *http.Request) {
			if deleted = r.Method == http.MethodDelete; deleted || r.URL.Path == "/v1/fork" {
				fmt.Fprint(w, forkVM)
				return
			}
			fmt.Fprintf(w, `{"state":"completed","exit_code":%s,"stderr":"gone"}`, exit)
		})
		defer done()
		_, err := c.Fork(context.Background(), arker.ForkRequest{Dockerfile: "FROM ubuntu\n"})
		if wantError(t, err, "FROM step"); !deleted {
			t.Errorf("exit %s: the VM was left", exit)
		}
	}
}

func TestABuildThatCannotStartForksNothing(t *testing.T) {
	c, calls := buildServer(t, "", nil, succeed)
	for name, req := range map[string]arker.ForkRequest{
		"a Dockerfile it refuses":        {Dockerfile: "FROM ubuntu\nVOLUME /data\n"},
		"blank Dockerfile text":          {Dockerfile: " \n"},
		"a caller's key":                 {Dockerfile: "FROM ubuntu\n", IdempotencyKey: "k"},
		"an image too":                   {Dockerfile: "FROM ubuntu\n", Image: "debian"},
		"a source VM too":                {Dockerfile: "FROM ubuntu\n", SourceVMID: "vm_1"},
		"a source org too":               {Dockerfile: "FROM ubuntu\n", SourceOrgID: "org_1"},
		"a named source org too":         {Dockerfile: "FROM ubuntu\n", SourceOrgName: "acme"},
		"a named source VM too":          {Dockerfile: "FROM ubuntu\n", SourceVMName: "base"},
		"a context that is not there":    {Dockerfile: "FROM ubuntu\n", Context: filepath.Join(t.TempDir(), "gone")},
		"a context without a Dockerfile": {Image: "ubuntu", Context: t.TempDir()},
	} {
		_, err := c.Fork(context.Background(), req)
		var refused *arker.Error
		if errors.As(err, &refused) != (req.Dockerfile != "") || err == nil || refused != nil && refused.Code != "bad_request" {
			t.Errorf("%s: got %v", name, err)
		}
	}
	wantCalls(t, *calls, nil)
}

func TestBuildStepsQueueAsTheForkDoes(t *testing.T) {
	var queued []any
	c, done := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		queued = append(queued, body["queueing_timeout"])
		if r.URL.Path == "/v1/fork" {
			fmt.Fprint(w, forkVM)
			return
		}
		fmt.Fprint(w, `{"state":"completed","exit_code":0}`)
	})
	defer done()
	if _, err := c.Fork(context.Background(), arker.ForkRequest{Dockerfile: "FROM ubuntu\nRUN a\n", QueueingTimeout: arker.Ptr(900)}); err != nil {
		t.Fatal(err)
	}
	if want := []any{900.0, 900.0, 900.0}; !reflect.DeepEqual(queued, want) {
		t.Fatalf("queueing_timeout was %v, want %v", queued, want)
	}
}
