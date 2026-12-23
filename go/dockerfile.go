package arker

import (
	"context"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io/fs"
	"maps"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/ArkerHQ/arker-sdk/go/internal/clock"
	"github.com/ArkerHQ/arker-sdk/go/internal/dockerfile"
)

// forkDockerfile forks the image FROM names and applies the other instructions
// to the new VM. The SDK drives the build because COPY reads local files.
func (c *Client) forkDockerfile(ctx context.Context, req ForkRequest) (*VM, error) {
	refuse := func(why string) error {
		return &Error{Code: "bad_request", StatusCode: http.StatusBadRequest, Message: "fork: " + why}
	}
	if strings.TrimSpace(req.IdempotencyKey) != "" {
		return nil, refuse("IdempotencyKey is not supported with Dockerfile: a build is many requests, so a key " +
			"cannot make it repeatable. Fork without a key, or fork the image with the key")
	}
	if req.Image+req.SourceVMID+req.SourceVMName+req.SourceOrgID+req.SourceOrgName != "" {
		return nil, refuse("a Dockerfile names its own image: leave out Image and every Source field, " +
			"and use Client.Fork, not VM.Fork")
	}
	text, root := req.Dockerfile, req.Context
	if info, err := os.Stat(req.Dockerfile); err == nil && info.Mode().IsRegular() {
		raw, err := os.ReadFile(req.Dockerfile)
		if err != nil {
			return nil, err
		}
		text = string(raw)
		if root == "" {
			root = filepath.Dir(req.Dockerfile)
		}
	}
	image, steps, err := dockerfile.Parse(text)
	if err != nil {
		return nil, refuse(err.Error())
	}
	// Resolve symlinks, so that every file COPY finds compares with the root.
	root, _ = filepath.Abs(root)
	resolved, _ := filepath.EvalSymlinks(root)
	if info, err := os.Stat(resolved); err != nil || !info.IsDir() {
		return nil, refuse("context is not a directory: " + root)
	}
	ignore, err := os.ReadFile(filepath.Join(resolved, ".dockerignore"))
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return nil, refuse("cannot read .dockerignore: " + err.Error())
	}

	req.Dockerfile, req.Context, req.Image = "", "", image
	vm, err := c.Fork(ctx, req)
	if err != nil {
		return nil, err
	}
	b := build{vm: vm, root: resolved, ignored: dockerfile.Ignore(string(ignore)), queueing: req.QueueingTimeout}
	for _, step := range append([]dockerfile.Step{{Instruction: "FROM"}}, steps...) {
		if err := b.apply(ctx, step); err != nil {
			err = fmt.Errorf("arker: %s step: %w", step.Instruction, err)
			if left := vm.deleteAfterFailedBuild(ctx); left != nil {
				err = fmt.Errorf("%w; VM %s could not be deleted: %v", err, vm.ID, left)
			}
			return nil, err
		}
	}
	return vm, nil
}

// deleteAfterFailedBuild runs even when ctx has ended: nobody else knows the VM.
func (v *VM) deleteAfterFailedBuild(ctx context.Context) (err error) {
	for attempt := range 3 {
		<-clock.After(time.Duration(attempt) * time.Second)
		limited, cancel := context.WithTimeout(context.WithoutCancel(ctx), 20*time.Second)
		err = v.Delete(limited)
		cancel()
		if err == nil {
			break
		}
	}
	return err
}

// build is the state one instruction leaves for the next.
type build struct {
	vm       *VM
	root     string // the context, with symlinks resolved
	ignored  func(path string) bool
	queueing *int
	workdir  string
	user     string
}

func (b *build) apply(ctx context.Context, step dockerfile.Step) error {
	switch step.Instruction {
	case "FROM":
		// Go where Docker starts a build: the image's own WORKDIR, where a VM
		// starts too, or `/` for an image without one, where a VM starts at home.
		start, err := b.output(ctx, `[ "$PWD" != "$HOME" ] || cd /; pwd`)
		b.workdir = firstNonEmpty(start, "/")
		return err
	case "RUN":
		// In a shell of its own, so that a `cd` ends with the step.
		if b.user == "" {
			return b.run(ctx, "(\n"+step.Args[0]+"\n)")
		}
		return b.run(ctx, "su -p "+dockerfile.Quote(b.user)+" -c "+dockerfile.Quote(step.Args[0]))
	case "ENV", "ARG":
		// USER does not wrap these: `su` is a new process, so the session would
		// not keep them.
		var exports string
		for _, pair := range step.Args {
			if name, value, set := strings.Cut(pair, "="); set {
				exports += " " + name + "=" + envValue(value)
			}
		}
		if exports == "" {
			return nil // an ARG with no default stays unset
		}
		return b.run(ctx, "export"+exports)
	case "WORKDIR":
		b.workdir = b.resolve(step.Args[0])
		dir := dockerfile.Quote(b.workdir)
		return b.run(ctx, "mkdir -p "+dir+" && cd "+dir)
	case "USER":
		b.user = step.Args[0]
	case "ADD":
		return b.add(ctx, step)
	case "COPY":
		return b.copy(ctx, step)
	}
	return nil // LABEL, EXPOSE, ENTRYPOINT and CMD do nothing on a VM
}

func (b *build) run(ctx context.Context, command string) error {
	_, err := b.output(ctx, command)
	return err
}

// output is what a command prints. It fails unless the command exits 0.
func (b *build) output(ctx context.Context, command string) (string, error) {
	result, err := b.vm.Run(ctx, RunRequest{Command: command, QueueingTimeout: b.queueing})
	if err != nil {
		return "", err
	}
	problem := "ended with no exit status"
	if result.FailReason == "" {
		problem += ": a program an earlier step started may be holding the session"
	}
	if result.ExitCode != nil {
		if *result.ExitCode == 0 {
			return result.Stdout, nil
		}
		problem = fmt.Sprintf("failed with exit code %d", *result.ExitCode)
	}
	if output := firstNonEmpty(result.FailReason, result.Stderr, result.Stdout); output != "" {
		problem += fmt.Sprintf(": %.400s", output)
	}
	return "", errors.New(problem)
}

// envValue is the shell word for an ENV or ARG value or a heredoc's content,
// where $$ is a literal dollar.
func envValue(value string) string {
	if !strings.Contains(value, "$") {
		return dockerfile.Quote(value)
	}
	return `"` + strings.NewReplacer(`$$`, `\$`, `\`, `\\`, `"`, `\"`, "`", "\\`").Replace(value) + `"`
}

// resolve makes a path in the VM absolute, from the current WORKDIR.
func (b *build) resolve(dest string) string {
	if path.IsAbs(dest) {
		return path.Clean(dest)
	}
	return path.Join(b.workdir, dest)
}

// target is where a file called name lands: inside a destination known to be a
// directory, otherwise at the destination itself.
func (b *build) target(dest, name string, several bool) string {
	resolved := b.resolve(dest)
	if several || strings.HasSuffix(dest, "/") || resolved == b.workdir {
		return path.Join(resolved, name)
	}
	return resolved
}

var checksums = map[string]func() hash.Hash{"sha256": sha256.New, "sha384": sha512.New384, "sha512": sha512.New}

// add downloads here, not in the VM, so the image needs no curl.
func (b *build) add(ctx context.Context, step dockerfile.Step) error {
	source, dest := step.Args[0], step.Args[1]
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, source, nil)
	if err != nil {
		return err
	}
	resp, err := b.vm.client.http.Do(req)
	if err != nil {
		return err
	}
	status, data, err := drain(resp)
	if err == nil && status >= http.StatusBadRequest {
		err = errors.New("HTTP " + resp.Status)
	}
	if err != nil {
		return fmt.Errorf("%s: %w", source, err)
	}
	if step.Checksum != "" {
		algorithm, want, _ := strings.Cut(step.Checksum, ":")
		sum := checksums[algorithm]()
		sum.Write(data)
		if got := hex.EncodeToString(sum.Sum(nil)); !strings.EqualFold(got, want) {
			return fmt.Errorf("%s: checksum mismatch, expected %s but the downloaded bytes are %s:%s", source, step.Checksum, algorithm, got)
		}
	}
	return b.vm.WriteFile(ctx, b.target(dest, path.Base(req.URL.Path), false), data)
}

func (b *build) copy(ctx context.Context, step dockerfile.Step) error {
	patterns, dest := step.Args[:len(step.Args)-1], step.Args[len(step.Args)-1]
	var sources []source
	for _, pattern := range patterns {
		found, err := b.find(pattern)
		if err != nil {
			return err
		}
		sources = append(sources, found...)
	}
	several := len(sources)+len(step.Files) > 1
	for _, src := range sources {
		if err := b.send(ctx, src, dest, step.Chmod, several); err != nil {
			return err
		}
	}
	for _, file := range step.Files {
		target := b.target(dest, file[0], several)
		err := b.run(ctx, "mkdir -p "+dockerfile.Quote(path.Dir(target))+" && printf %s "+envValue(file[1])+" > "+
			dockerfile.Quote(target)+" && chmod "+dockerfile.Quote(firstNonEmpty(step.Chmod, "644"), target))
		if err != nil {
			return err
		}
	}
	if step.Chown == "" {
		return nil
	}
	return b.run(ctx, "chown -R "+dockerfile.Quote(step.Chown, b.resolve(dest)))
}

// send writes one file to dest, or a directory's contents into it.
func (b *build) send(ctx context.Context, src source, dest, mode string, several bool) error {
	local := filepath.Join(b.root, filepath.FromSlash(src.real))
	info, err := os.Stat(local)
	if err != nil {
		return err
	}
	if info.IsDir() {
		copied := map[string]bool{} // with the directories they are in
		_, err := b.vm.SyncDir(ctx, local, b.resolve(dest), SyncDirOptions{
			Ignore: func(rel string) bool {
				if b.ignored(path.Join(src.real, rel)) {
					return true
				}
				for ; rel != "."; rel = path.Dir(rel) {
					copied[path.Join(b.resolve(dest), rel)] = true
				}
				return false
			},
		})
		if err != nil || mode == "" || len(copied) == 0 {
			return err
		}
		return b.run(ctx, "chmod "+dockerfile.Quote(append([]string{mode}, slices.Sorted(maps.Keys(copied))...)...))
	}
	data, err := os.ReadFile(local)
	if err != nil {
		return err
	}
	target := b.target(dest, path.Base(src.name), several)
	if err := b.vm.WriteFile(ctx, target, data); err != nil || mode == "" && info.Mode()&0o111 == 0 {
		return err
	}
	return b.run(ctx, "chmod "+dockerfile.Quote(firstNonEmpty(mode, "+x"), target))
}

// source is a path in the context, and the file or directory it leads to: they
// differ for a symlink.
type source struct{ name, real string }

// find lists what a COPY source names, without what .dockerignore drops.
func (b *build) find(arg string) ([]source, error) {
	outside := fmt.Errorf("%s names a path outside the build context %s", arg, b.root)
	if !filepath.IsLocal(arg) {
		return nil, outside
	}
	pattern := path.Clean(filepath.ToSlash(arg))
	matches, err := fs.Glob(os.DirFS(b.root), pattern)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", arg, err)
	}
	// As in a shell, a wildcard does not match a leading dot: `COPY * /app`
	// must not send .env.
	dots := func(name string) int { return strings.Count("/"+name, "/.") }
	matches = slices.DeleteFunc(matches, func(match string) bool { return dots(match) > dots(pattern) })
	if len(matches) == 0 {
		return nil, fmt.Errorf("%s: no such file or directory in the build context", arg)
	}
	var found []source
	for _, match := range matches {
		resolved, err := filepath.EvalSymlinks(filepath.Join(b.root, match))
		if err != nil {
			return nil, err
		}
		real, err := filepath.Rel(b.root, resolved)
		if err != nil || !filepath.IsLocal(real) {
			return nil, outside
		}
		// As in Docker, .dockerignore can leave a symlink out by its own name
		// or by what it leads to.
		if real = filepath.ToSlash(real); !b.ignored(match) && !b.ignored(real) {
			found = append(found, source{match, real})
		}
	}
	return found, nil
}
