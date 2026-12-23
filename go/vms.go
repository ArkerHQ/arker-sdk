package arker

import (
	"context"
	"errors"
	"iter"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// Resources sizes a VM. Omit a field to inherit the source's value.
type Resources struct {
	VCPU      *int     `json:"vcpu,omitempty"`
	MemoryMiB *int     `json:"memory_mib,omitempty"`
	DiskMiB   *int     `json:"disk_mib,omitempty"`
	VGPU      *float64 `json:"vgpu,omitempty"`
}

// AutoscalingRule bounds one resource. A VM's disk rule leaves Min out.
type AutoscalingRule struct {
	Min int `json:"min,omitempty"`
	Max int `json:"max"`
}

// AutoscalingUpdate replaces rules by resource: "vcpu", "memory_mib" or
// "disk_mib". A nil rule removes that resource's rule; a resource left out
// keeps its rule.
type AutoscalingUpdate map[string]*AutoscalingRule

// RegistryAuth pulls Image from a private registry. Used for that one pull and
// never stored.
type RegistryAuth struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

// ForkRequest creates a VM from exactly one source: SourceVMID, SourceVMName,
// Image, or Dockerfile.
//
// Arker hashes the whole canonicalised request into the idempotency identity,
// so a field that varies between two otherwise identical retries turns a replay
// into a 409.
type ForkRequest struct {
	PoolID        string `json:"pool_id,omitempty"`
	PoolName      string `json:"pool_name,omitempty"`
	SourceVMID    string `json:"source_vm_id,omitempty"`
	SourceVMName  string `json:"source_vm_name,omitempty"`
	SourceOrgID   string `json:"source_org_id,omitempty"`
	SourceOrgName string `json:"source_org_name,omitempty"`
	Image         string `json:"image,omitempty"`

	Name        string `json:"name,omitempty"`
	Description string `json:"description,omitempty"`
	// Metadata is a change applied over the metadata the new VM copies from a
	// source its organization owns: a nil value removes its key.
	Metadata      map[string]*string `json:"metadata,omitempty"`
	Public        *bool              `json:"public,omitempty"`
	SSHPublicKeys []string           `json:"ssh_public_keys,omitempty"`
	Resources     *Resources         `json:"resources,omitempty"`
	Platforms     []string           `json:"platforms,omitempty"`
	// Layers is the state inherited from the source. Omit it, or pass
	// ["disk","memory"], for a warm fork that resumes where the source left off.
	Layers     []string `json:"layers,omitempty"`
	Disk       *bool    `json:"disk,omitempty"`
	Durable    *bool    `json:"durable,omitempty"`
	NestedVirt *bool    `json:"nestedvirt,omitempty"`
	// Systemd boots an image fork with systemd as PID 1.
	Systemd         *bool         `json:"systemd,omitempty"`
	QueueingTimeout *int          `json:"queueing_timeout,omitempty"`
	Policies        *PolicyUpdate `json:"policies,omitempty"`
	RegistryAuth    *RegistryAuth `json:"registry_auth,omitempty"`
	// Command starts as a background run on the new VM's default session.
	Command              string            `json:"command,omitempty"`
	ResourcesAutoscaling AutoscalingUpdate `json:"resources_autoscaling,omitempty"`

	// Dockerfile is the path or the text of a single-stage Dockerfile. The SDK
	// builds it: it forks the image FROM names, applies the other instructions
	// to the new VM, and deletes that VM if one fails.
	Dockerfile string `json:"-"`
	// Context is the local directory COPY reads. The default is the
	// Dockerfile's own directory, or the working directory for Dockerfile text.
	Context string `json:"-"`

	// IdempotencyKey names this fork: forking again with the same key returns
	// the same VM. Fork generates one when it is empty and reports it on the
	// error of a failed call. Set your own when the retry may come from another
	// process. It is a header, never a body field -- unknown body fields are
	// rejected. With a Dockerfile it is refused: a build is many requests, and
	// one that fails deletes its VM.
	IdempotencyKey string `json:"-"`
	// Deprecated: every fork carries a key.
	Idempotency bool `json:"-"`
}

// VM is a handle to one machine. Info is nil on a bare handle from Client.VM
// until Refresh. baseURL is the VM's own regional endpoint, which is not always
// the client's: ListVMs aggregates across regions.
type VM struct {
	ID      string
	Info    *VMInfo
	client  *Client
	baseURL string
}

func (v *VM) path(suffix string) string { return vmPath(v.ID, suffix) }

func (v *VM) do(ctx context.Context, method, path string, body, out any) (int, error) {
	return v.client.do(ctx, call{method: method, path: path, base: v.baseURL, body: body, out: out})
}

// BaseURL is the regional endpoint this VM is served from.
func (v *VM) BaseURL() string { return v.baseURL }

// VM returns a handle without contacting the API.
func (c *Client) VM(vmID string) *VM {
	return &VM{ID: vmID, client: c, baseURL: c.baseURL}
}

// newVM binds a decoded VMInfo to the endpoint vmBaseURL picks for it.
func (c *Client) newVM(info *VMInfo, reachedThrough string) *VM {
	return &VM{ID: info.VMID, Info: info, client: c, baseURL: c.vmBaseURL(info, reachedThrough)}
}

// vmBaseURL is where a VM's calls go: its own region when the placement is
// known and the client is not pinned, else the endpoint it was reached
// through. A pinned client (a test or private deployment) is never sent to a
// public regional endpoint. The same rule in every SDK;
// tests/vm-endpoint-cases.json is the shared definition.
func (c *Client) vmBaseURL(info *VMInfo, reachedThrough string) string {
	if !c.pinned && info.Provider != "" && info.Region != "" {
		return computeBaseURL(info.Provider, info.Region)
	}
	return reachedThrough
}

// Fork creates a VM from a source.
//
// A call that gets no answer is sent again with the same idempotency key, so it
// makes one VM. Calling Fork again makes another, unless you pass the key the
// error carries: see ForkRequest.IdempotencyKey.
func (c *Client) Fork(ctx context.Context, req ForkRequest) (*VM, error) {
	if req.Dockerfile != "" {
		return c.forkDockerfile(ctx, req)
	}
	if req.Context != "" {
		return nil, errors.New("arker: Context is only valid with Dockerfile")
	}
	key := strings.TrimSpace(req.IdempotencyKey)
	if key == "" {
		key = newIdempotencyKey("sdk-fork-")
	}
	base, err := c.BaseURL()
	if err != nil {
		return nil, err
	}
	var info VMInfo
	_, err = c.do(ctx, call{
		method: http.MethodPost, path: "/v1/fork", base: base, body: req, key: key, out: &info, repeatable: true,
		queueing: req.QueueingTimeout,
	})
	if err == nil && strings.TrimSpace(info.VMID) == "" {
		err = errors.New("arker: fork returned no vm_id")
	}
	if err != nil {
		var apiErr *Error
		if !errors.As(err, &apiErr) {
			// The VM may exist, whatever ended the call: report the key that finds it.
			err = &UnknownOutcomeError{http.MethodPost, "/v1/fork", key, err}
		}
		return nil, err
	}
	return c.newVM(&info, base), nil
}

// GetVM fetches one VM. found is false on 404.
func (c *Client) GetVM(ctx context.Context, vmID string) (*VM, bool, error) {
	vm := c.VM(vmID)
	switch err := vm.Refresh(ctx); {
	case IsNotFound(err):
		return nil, false, nil
	case err != nil:
		return nil, false, err
	}
	return vm, true, nil
}

// VMList is one page of VMs.
type VMList struct {
	VMs        []*VM
	NextCursor string
}

// ListVMs pages the org's VMs. It goes through the CONTROL PLANE so it can
// aggregate across providers and regions, and so it works without placement.
func (c *Client) ListVMs(ctx context.Context, opts ListVMsOptions) (*VMList, error) {
	page, err := c.listVMs(ctx, opts)
	if err != nil {
		return nil, err
	}
	list := &VMList{VMs: make([]*VM, 0, len(page.VMs)), NextCursor: page.NextCursor}
	for i := range page.VMs {
		list.VMs = append(list.VMs, c.newVM(&page.VMs[i], c.baseURL))
	}
	return list, nil
}

// AllVMs walks every page of ListVMs, from opts.Cursor on. It stops after the
// first error.
func (c *Client) AllVMs(ctx context.Context, opts ListVMsOptions) iter.Seq2[*VM, error] {
	return pages(opts.Cursor, func(cursor string) ([]*VM, string, error) {
		next := opts
		next.Cursor = cursor
		page, err := c.ListVMs(ctx, next)
		if err != nil {
			return nil, "", err
		}
		return page.VMs, page.NextCursor, nil
	})
}

// pages yields the rows of every page that fetch returns, following its cursor.
func pages[T any](cursor string, fetch func(cursor string) ([]T, string, error)) iter.Seq2[T, error] {
	return func(yield func(T, error) bool) {
		cursor := cursor // ranging again starts again
		for {
			rows, next, err := fetch(cursor)
			if err != nil {
				var none T
				yield(none, err)
				return
			}
			for _, row := range rows {
				if !yield(row, nil) {
					return
				}
			}
			if next == "" || next == cursor {
				return
			}
			cursor = next
		}
	}
}

// Refresh re-reads this VM into Info.
func (v *VM) Refresh(ctx context.Context) error {
	info, err := v.getVM(ctx)
	if err != nil {
		return err
	}
	v.Info = info
	v.baseURL = v.client.vmBaseURL(info, v.baseURL)
	return nil
}

// Fork creates a child of this VM.
func (v *VM) Fork(ctx context.Context, req ForkRequest) (*VM, error) {
	req.SourceVMID = v.ID
	return v.client.Fork(ctx, req)
}

// UpdateRequest patches a VM. Every field is optional and a nil one is left
// unchanged.
//
// The pointers are what make "clear it" expressible. A plain value with
// omitempty cannot: the empty string and empty slice the API reads as "clear
// this" are exactly the values encoding/json drops.
//
//	Description:   arker.Ptr("")   // clears it
//	SSHPublicKeys: &[]string{}     // removes every authorized key
//
// Use the empty string, NOT a JSON null, to clear the description. openapi
// documents null as equivalent, but a null is silently ignored -- verified
// against a live deployment: PATCH {"description":null} left the value intact
// while {"description":""} cleared it.
type UpdateRequest struct {
	Description *string `json:"description,omitempty"`
	// Metadata writes the keys it names and keeps the rest. A nil value removes
	// its key.
	Metadata      map[string]*string `json:"metadata,omitempty"`
	Resources     *Resources         `json:"resources,omitempty"`
	SSHPublicKeys *[]string          `json:"ssh_public_keys,omitempty"`
	Policies      *PolicyUpdate      `json:"policies,omitempty"`
	// ResourcesAutoscaling replaces the rules it names; see AutoscalingUpdate.
	ResourcesAutoscaling AutoscalingUpdate `json:"resources_autoscaling,omitempty"`

	// Immutable freezes the VM for good: it can still be viewed, listed,
	// forked and deleted, but anything that changes or starts it is refused,
	// and its forks are mutable. Only true is accepted, so false is simply
	// left out. Send it alone; a running VM fails with resource_busy.
	Immutable bool `json:"immutable,omitempty"`
}

// Update changes this VM's description, metadata, resources, authorized SSH keys and/or
// network policy, or makes it immutable, and returns the updated record.
func (v *VM) Update(ctx context.Context, req UpdateRequest) (*VMInfo, error) {
	info, err := v.patchVM(ctx, req)
	if err != nil {
		return nil, err
	}
	v.Info = info
	return info, nil
}

// query builds a URL query from optional values, dropping the unset ones.
type query struct{ values url.Values }

func newQuery() *query { return &query{url.Values{}} }

func (q *query) str(key, value string) {
	if value != "" {
		q.values.Set(key, value)
	}
}

func (q *query) num(key string, value int) {
	if value != 0 {
		q.values.Set(key, strconv.Itoa(value))
	}
}

func (q *query) numPtr(key string, value *int) {
	if value != nil {
		q.values.Set(key, strconv.Itoa(*value))
	}
}

func (q *query) boolPtr(key string, value *bool) {
	if value != nil {
		q.values.Set(key, strconv.FormatBool(*value))
	}
}

func (q *query) csv(key string, values []string) {
	if len(values) > 0 {
		q.values.Set(key, strings.Join(values, ","))
	}
}

func (q *query) each(key string, values []string) {
	for _, value := range values {
		q.values.Add(key, value)
	}
}

func (q *query) fields(key string, values map[string]string) {
	for name, value := range values {
		q.values.Set(key+"["+name+"]", value)
	}
}

func (q *query) on(path string) string {
	if encoded := q.values.Encode(); encoded != "" {
		return path + "?" + encoded
	}
	return path
}
