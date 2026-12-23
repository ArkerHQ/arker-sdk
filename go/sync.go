package arker

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// ReadFile reads a file out of this VM.
//
// Python and TypeScript expose read and write as one `sync(path, data?)`; Go
// has no optional argument, and splitting them also removes the nil-versus-
// empty ambiguity when writing a zero-length file.
func (v *VM) ReadFile(ctx context.Context, path string) ([]byte, error) {
	var out struct {
		Content      string `json:"content"`
		Encoding     string `json:"encoding"`
		PresignedURL string `json:"presigned_url"`
	}
	if _, err := v.client.do(ctx, call{
		method: http.MethodPost, path: v.path("/sync"), base: v.baseURL,
		body: map[string]string{"op": "read", "path": path}, out: &out, repeatable: true,
	}); err != nil {
		return nil, err
	}
	if out.PresignedURL == "" {
		if out.Encoding == "base64" {
			return base64.StdEncoding.DecodeString(out.Content)
		}
		return []byte(out.Content), nil
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, out.PresignedURL, nil)
	if err != nil {
		return nil, err
	}
	resp, err := v.client.http.Do(req)
	if err != nil {
		// The signed URL in the *url.Error is a credential.
		var failed *url.Error
		if errors.As(err, &failed) {
			err = failed.Err
		}
		return nil, fmt.Errorf("arker: download %s: %w", path, err)
	}
	status, raw, err := drain(resp)
	if err != nil {
		return nil, err
	}
	if status >= http.StatusBadRequest {
		return nil, decodeError(status, raw)
	}
	return raw, nil
}

// WriteFile writes data to path in this VM, creating parent directories.
func (v *VM) WriteFile(ctx context.Context, path string, data []byte) error {
	return v.writeChunks(ctx, path, int64(len(data)), bytes.NewReader(data))
}

// writeChunks keeps each request within the server's chunk and body limits.
func (v *VM) writeChunks(ctx context.Context, path string, size int64, source io.Reader) error {
	const chunkSize = 4 << 20
	uploadID := newIdempotencyKey("sync_")
	for start := int64(0); start < max(size, 1); start += chunkSize {
		end := min(start+chunkSize, size)
		chunk := make([]byte, end-start)
		if _, err := io.ReadFull(source, chunk); err != nil {
			return err
		}
		entry := map[string]any{
			"path": path, "size": size, "upload_id": uploadID,
			"content": base64.StdEncoding.EncodeToString(chunk), "start": start, "end": end,
		}
		complete, err := v.writeChunk(ctx, entry)
		if err != nil {
			return err
		}
		if end == size && !complete {
			return &Error{Code: "internal", StatusCode: 200, Message: "sync write did not complete"}
		}
	}
	return nil
}

// writeChunk sends one chunk, again while the API answers that the file is
// unavailable. complete is whether the whole file is written.
func (v *VM) writeChunk(ctx context.Context, entry map[string]any) (complete bool, err error) {
	for attempt := 0; ; attempt++ {
		var out struct {
			Results []struct {
				Complete bool       `json:"complete"`
				Written  bool       `json:"written"`
				Error    *errorBody `json:"error"`
			} `json:"results"`
		}
		if _, err := v.client.do(ctx, call{
			method: http.MethodPost, path: v.path("/sync"), base: v.baseURL,
			body: map[string]any{"op": "write", "writes": []any{entry}}, out: &out,
		}); err != nil {
			return false, err
		}
		if len(out.Results) != 1 {
			return false, &Error{Code: "internal", StatusCode: 200, Message: "sync write response missing result"}
		}
		result := out.Results[0]
		if result.Error == nil {
			return result.Complete && result.Written, nil
		}
		failure := result.Error.decode(http.StatusOK)
		again := failure.Code == "unavailable" && (failure.work == "" || failure.work == "not_started")
		if !again || !v.client.backoff(ctx, attempt, failure, time.Time{}) {
			return false, failure
		}
	}
}

// SyncDirResult reports what a SyncDir call moved.
type SyncDirResult struct {
	Sent      int
	Skipped   int
	BytesSent int64
	// ManifestTruncated means the server hit its walk cap. Past the cap every
	// omitted file looks absent, so the diff re-uploads it: correct, but the
	// delta sync silently degrades to a full one.
	ManifestTruncated bool
}

// SyncDirOptions tunes a directory sync.
type SyncDirOptions struct {
	// Ignore is called with each file's context-relative, slash-separated path;
	// returning true drops it. Applied BEFORE hashing, so an ignored file costs
	// nothing and cannot perturb the diff.
	Ignore func(relPath string) bool
	// Cache, if non-nil, skips re-hashing local files whose size and mtime are
	// unchanged. It never decides remote state, so it cannot cause a stale
	// upload -- worst case it hashes a file it did not need to.
	Cache *SyncCache
}

// SyncCache memoises local file hashes across SyncDir calls. The zero value is
// not usable; call NewSyncCache.
type SyncCache struct {
	mu      sync.Mutex
	entries map[string]cacheEntry
}

type cacheEntry struct {
	size  int64
	mtime int64
	hash  string
}

// NewSyncCache returns a cache to reuse across SyncDir calls.
func NewSyncCache() *SyncCache { return &SyncCache{entries: map[string]cacheEntry{}} }

func (c *SyncCache) get(path string, size, mtime int64) (string, bool) {
	if c == nil {
		return "", false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.entries[path]
	return e.hash, ok && e.size == size && e.mtime == mtime
}

func (c *SyncCache) put(path string, size, mtime int64, hash string) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.entries[path] = cacheEntry{size, mtime, hash}
}

type localFile struct {
	rel, abs string
	size     int64
	mtime    int64
	hash     string
}

// SyncDir compares localDir with remoteDir and uploads new or changed files.
//
// The remote manifest is authoritative, so a failure fails safe: any file the
// manifest omits is simply re-sent next call.
func (v *VM) SyncDir(ctx context.Context, localDir, remoteDir string, opts SyncDirOptions) (*SyncDirResult, error) {
	localRoot, err := filepath.Abs(localDir)
	if err != nil {
		return nil, err
	}
	remoteRoot := "/" + strings.Trim(remoteDir, "/")

	remote, truncated, err := v.remoteManifest(ctx, remoteRoot)
	if err != nil {
		return nil, err
	}

	// Regular files only -- the manifest lists regular files, so a symlink
	// would always look missing and be re-sent forever.
	var files []*localFile
	if err := filepath.Walk(localRoot, func(abs string, info os.FileInfo, err error) error {
		if err != nil || info.IsDir() || !info.Mode().IsRegular() {
			return err
		}
		rel, err := filepath.Rel(localRoot, abs)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		if opts.Ignore != nil && opts.Ignore(rel) {
			return nil
		}
		files = append(files, &localFile{rel: rel, abs: abs, size: info.Size(), mtime: info.ModTime().UnixNano()})
		return nil
	}); err != nil {
		return nil, err
	}
	sort.Slice(files, func(i, j int) bool { return files[i].rel < files[j].rel })

	if err := hashAll(files, opts.Cache); err != nil {
		return nil, err
	}

	// Diff in sorted order so the tarball is reproducible and the counters are
	// deterministic regardless of which hash finished first.
	result := &SyncDirResult{ManifestTruncated: truncated}
	var changed []*localFile
	for _, f := range files {
		if remote[f.rel] == f.hash {
			result.Skipped++
			continue
		}
		changed = append(changed, f)
		result.Sent++
		result.BytesSent += f.size
	}
	if len(changed) == 0 {
		return result, nil
	}
	return result, v.uploadTarball(ctx, changed, remoteRoot)
}

func hashAll(files []*localFile, cache *SyncCache) error {
	sem := make(chan struct{}, hashConcurrency)
	var wg sync.WaitGroup
	var mu sync.Mutex
	var firstErr error
	for _, f := range files {
		if hash, ok := cache.get(f.abs, f.size, f.mtime); ok {
			f.hash = hash
			continue
		}
		wg.Add(1)
		go func(f *localFile) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			hash, err := hashFile(f.abs)
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				if firstErr == nil {
					firstErr = err
				}
				return
			}
			f.hash = hash
			cache.put(f.abs, f.size, f.mtime, hash)
		}(f)
	}
	wg.Wait()
	return firstErr
}

func hashFile(path string) (string, error) {
	fh, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer func() { _ = fh.Close() }()
	sum := sha256.New()
	if _, err := io.Copy(sum, fh); err != nil {
		return "", err
	}
	return hex.EncodeToString(sum.Sum(nil)), nil
}

// remoteManifest fetches {relPath: sha256} under path. A path that does not
// exist yields an empty manifest, so everything is sent.
func (v *VM) remoteManifest(ctx context.Context, path string) (map[string]string, bool, error) {
	var out struct {
		Entries []struct {
			Path string `json:"path"`
			Hash string `json:"hash"`
		} `json:"entries"`
		Truncated bool `json:"truncated"`
	}
	if _, err := v.client.do(ctx, call{
		method: http.MethodPost, path: v.path("/sync"), base: v.baseURL,
		body: map[string]string{"op": "manifest", "path": path}, out: &out, repeatable: true,
	}); err != nil {
		return nil, false, err
	}
	manifest := make(map[string]string, len(out.Entries))
	for _, e := range out.Entries {
		manifest[e.Path] = e.Hash
	}
	return manifest, out.Truncated, nil
}

// uploadTarball applies changed files in one archive.
func (v *VM) uploadTarball(ctx context.Context, changed []*localFile, remoteRoot string) error {
	compress := worthCompressing(changed)
	mode := "tar"
	if compress {
		mode = "tar.gz"
	}
	tmp, err := os.CreateTemp("", "arker-sync-*."+mode)
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(tmp.Name()) }()
	if err := writeTar(tmp, changed, compress); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	info, err := os.Stat(tmp.Name())
	if err != nil {
		return err
	}
	remoteTar := "/tmp/.arker-" + newIdempotencyKey("sync_") + "." + mode
	source, err := os.Open(tmp.Name())
	if err != nil {
		return err
	}
	defer func() { _ = source.Close() }()
	if err := v.writeChunks(ctx, remoteTar, info.Size(), source); err != nil {
		return err
	}
	quote := func(s string) string { return "'" + strings.ReplaceAll(s, "'", "'\"'\"'") + "'" }
	command := "set -e; mkdir -p " + quote(remoteRoot) + "; tar -xf " + quote(remoteTar) + " -C " + quote(remoteRoot) + "; rm -f " + quote(remoteTar)
	result, err := v.Run(ctx, RunRequest{Command: command})
	if err != nil {
		return err
	}
	if result.ExitCode == nil || *result.ExitCode != 0 || result.State == "failed" {
		return &Error{Code: "internal", StatusCode: 200, Message: fmt.Sprintf("sync_dir tar extract failed: %s", result.Stderr)}
	}
	return nil
}

func writeTar(out io.Writer, changed []*localFile, compress bool) error {
	var gz *gzip.Writer
	if compress {
		gz = gzip.NewWriter(out)
		out = gz
	}
	tw := tar.NewWriter(out)
	for _, f := range changed {
		info, err := os.Stat(f.abs)
		if err != nil {
			return err
		}
		header, err := tar.FileInfoHeader(info, "")
		if err != nil {
			return err
		}
		header.Name = f.rel
		if err := tw.WriteHeader(header); err != nil {
			return err
		}
		fh, err := os.Open(f.abs)
		if err != nil {
			return err
		}
		_, err = io.CopyN(tw, fh, info.Size())
		_ = fh.Close()
		if err != nil {
			return err
		}
	}
	if err := tw.Close(); err != nil {
		return err
	}
	if gz != nil {
		return gz.Close()
	}
	return nil
}

// worthCompressing samples file prefixes instead of compressing the full input twice.
func worthCompressing(changed []*localFile) bool {
	var raw, packed int64
	for _, f := range changed[:min(8, len(changed))] {
		fh, err := os.Open(f.abs)
		if err != nil {
			continue // unreadable sample; the tar step will surface it
		}
		chunk := make([]byte, 128<<10)
		n, _ := io.ReadFull(fh, chunk)
		_ = fh.Close()
		if n <= 0 {
			continue
		}
		var buf bytes.Buffer
		gz := gzip.NewWriter(&buf)
		_, _ = gz.Write(chunk[:n])
		_ = gz.Close()
		raw += int64(n)
		packed += int64(buf.Len())
	}
	if raw < compressSampleMin {
		return true
	}
	return float64(packed)/float64(raw) < compressRatio
}
