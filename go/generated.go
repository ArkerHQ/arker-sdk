// Code generated from openapi.json by scripts/generate-openapi. DO NOT EDIT.

package arker

import (
	"context"
	"net/http"
)

// APIKey: An API key. It acts with the role of the user or key that created it,
// limited by `scopes`.
type APIKey struct {
	// API key identifier; starts with the `name` given at creation.
	APIKeyID string `json:"api_key_id"`
	// What the key is limited to: VMs, or one pool.
	Scopes []APIKeyScope `json:"scopes"`
	// When the key was created.
	CreatedAt string `json:"created_at"`
}

type APIKeyList struct {
	// Unrevoked API keys, newest first.
	APIKeys []APIKey `json:"api_keys"`
}

// APIKeyScope: A VM or a pool an API key is limited to.
type APIKeyScope struct {
	// The VM.
	VMID string `json:"vm_id,omitempty"`
	// The pool. The key manages the pool, forks into it by default, and lists only
	// its VMs and runs; the workers of a `self_hosted` pool call with it.
	PoolID string `json:"pool_id,omitempty"`
}

// CreateAPIKeyRequest: A new key has its creator's role.
type CreateAPIKeyRequest struct {
	// A label that starts `api_key_id`: lowercased, other characters than
	// `a-z0-9_-` as `-`, cut to 13 characters.
	Name string `json:"name,omitempty"`
	// What the key is limited to: 1 to 16 VMs of the organization, or one of its
	// pools. Only admins create a key limited to a pool.
	Scopes []APIKeyScope `json:"scopes,omitempty"`
}

type CreateFilesystemRequest struct {
	// Customer-defined resource name.
	Name string `json:"name"`
	// How the filesystem keeps its files. `s3` (the default): every mount reads and
	// writes the same files in object storage. `cache`: for build caches that many
	// VMs write at once. Each mount is a private copy of the filesystem as it was
	// when mounted, as fast as a local disk; when the mount is deleted, or its VM
	// is, the files it created or changed are copied back, the last copy of a file
	// winning, and files it deleted stay. Another mount sees them from its next
	// mount. A VM with a `cache` filesystem mounted cannot be forked or made
	// immutable. Not available in every region.
	Type string `json:"type,omitempty"`
}

// CreatePoolBYOC: Where a `byoc` pool's workers run in your cloud account, in
// the shape of the request's `provider`.
type CreatePoolBYOC struct {
	// AWS account # the workers run in: `aws sts get-caller-identity --query
	// Account --output text`.
	AccountID string `json:"account_id,omitempty"`
	// Subnets the workers launch into
	// (https://console.aws.amazon.com/vpcconsole/home#subnets:, or `aws ec2
	// describe-subnets`). They need outbound internet access only: a route to a NAT
	// gateway, or to an internet gateway with public IPv4 addresses assigned on
	// launch. Left out or empty, every subnet of the account in the pool's region
	// that has such a route; `security_group_ids` then cannot be named.
	SubnetIDs []string `json:"subnet_ids,omitempty"`
	// Security groups for the workers
	// (https://console.aws.amazon.com/vpcconsole/home#SecurityGroups:, or `aws ec2
	// describe-security-groups`). No inbound rules are needed.
	SecurityGroupIDs []string `json:"security_group_ids,omitempty"`
	// AWS instance types to launch, in order of preference: bare-metal types
	// Arker's fleet runs the pool's platform on (`aws ec2
	// describe-instance-type-offerings --filters
	// Name=instance-type,Values='*.metal'`). Defaults to the platform's preferred
	// type.
	//
	// Compute Engine machine types to launch, in order of preference. Left out, the
	// platform's default: `z3-highmem-192-highlssd-metal` for `sapphirerapids`, the
	// only type a pool may name there for now.
	InstanceTypes []string `json:"instance_types,omitempty"`
	// Google Cloud project ID the workers run in: `gcloud config get-value
	// project`.
	ProjectID string `json:"project_id,omitempty"`
	// Subnetwork the workers launch into, in the pool's region: its name
	// (https://console.cloud.google.com/networking/networks/list, or `gcloud
	// compute networks subnets list`), or its full
	// `projects/…/regions/…/subnetworks/…` path when it is shared from another
	// project. The workers need outbound internet access only: Cloud NAT on the
	// subnetwork's region.
	Subnetwork string `json:"subnetwork,omitempty"`
}

// CreatePoolRequest: A regional pool. Run on multi-cloud managed compute, BYOC
// in an arbitrary cloud account, or self-hosted using BLAST. If BYOC or
// self-hosted, a significant discount is applied against on-demand rates and
// organization limits are not applied.
type CreatePoolRequest struct {
	// `managed`: Multi-cloud managed compute.
	//
	// `byoc`: Workers Arker launches in your cloud account.
	//
	// `self_hosted`: Workers you run with BLAST.
	Type string `json:"type"`
	// Pool name, unique and case-insensitive within the pool's region.
	Name string `json:"name,omitempty"`
	// The one platform every VM and worker of the pool runs. Immutable. A `managed`
	// or `byoc` pool takes a platform Arker's fleet serves; a `self_hosted` pool's
	// first worker sets it, `smolvm-<arch>` (`smolvm-x86`, `smolvm-arm`).
	Platform string `json:"platform,omitempty"`
	// Resources requested.
	//
	// Resources requested. Required unless `resources_autoscaling` sets a rule;
	// with one, the size the pool starts at, and absent means each rule's `min` and
	// 0 for a resource without one.
	//
	// Resources requested: a cap on `resources_reserved`. Absent means no cap.
	Resources *PoolResources `json:"resources,omitempty"`
	// Takes only `{}` for now: a factor above 1 is refused with 422
	// unsupported_operation.
	//
	// Defaults to `{}`. Overcommit may be unavailable, and a request that then sets
	// a factor above 1 is refused with 422 unsupported_operation.
	ResourcesOvercommitFactor map[string]float64 `json:"resources_overcommit_factor,omitempty"`
	// Commitments may be unavailable, and a request that then sets one is refused
	// with 422 unsupported_operation; `[]` is always accepted. Each is {starts_at,
	// ends_at}.
	Commitments []PoolCommitment `json:"commitments,omitempty"`
	// The cloud of your account. It decides the shape of `byoc`.
	Provider string `json:"provider,omitempty"`
	// Autoscaling bounds for a pool's CPU, memory and disk. With any rule set,
	// Arker launches and removes whole workers with the pool's load, from the
	// fewest that fit every `min` to the fewest that fit every `max`, at least one,
	// and reports their size, held within each rule, as `resources`; the workers
	// can hold more of a resource than its `max`, and a resource without a rule
	// follows the workers. Rules count each worker at the size of the first of
	// `byoc.instance_types`, so adding the first rule or removing the last can move
	// the pool by about a worker; a rule on a resource that type does not have,
	// such as disk on one without local disks, bounds nothing. Empty keeps the pool
	// at a fixed size. BYOC pools only.
	ResourcesAutoscaling AutoscalingUpdate `json:"resources_autoscaling,omitempty"`
	// What the pool keeps in your cloud account instead of Arker's regional store.
	// Defaults to `["vms"]`.
	Isolation []string `json:"isolation,omitempty"`
	// Where a `byoc` pool's workers run in your cloud account, in the shape of the
	// request's `provider`.
	BYOC *CreatePoolBYOC `json:"byoc,omitempty"`
}

// CreatedAPIKey: A new API key and its secret.
type CreatedAPIKey struct {
	APIKey
	// The key. Shown only in this response.
	Key string `json:"key"`
}

type Filesystem struct {
	// Unique filesystem identifier.
	FilesystemID string `json:"filesystem_id"`
	// Customer-defined resource name.
	Name string `json:"name"`
	// Organization that owns the resource.
	OwnerOrgID string `json:"owner_org_id"`
	// RFC 3339 timestamp when the resource was created.
	CreatedAt string `json:"created_at"`
	// Resource size in bytes.
	SizeBytes *int64 `json:"size_bytes,omitempty"`
	// Region containing the resource or activity.
	Region string `json:"region,omitempty"`
	// How the filesystem keeps its files: `s3` or `cache` (see creating a
	// filesystem).
	Type string `json:"type,omitempty"`
	// Public provider containing the filesystem.
	Provider string `json:"provider,omitempty"`
}

type FilesystemList struct {
	// Filesystems visible to the authenticated caller.
	Filesystems []Filesystem `json:"filesystems"`
	// Cursor for the next page, or null when no further page is available.
	NextCursor string `json:"next_cursor,omitempty"`
}

type Mount struct {
	// Unique mount identifier.
	MountID string `json:"mount_id"`
	// Unique VM identifier.
	VMID string `json:"vm_id"`
	// Unique filesystem identifier.
	FilesystemID string `json:"filesystem_id"`
	// VM-side path where the filesystem is mounted.
	Path string `json:"path"`
	// Region containing the resource or activity.
	Region string `json:"region,omitempty"`
	// Mount state. Creating a mount of an `s3` filesystem returns `attaching`; poll
	// this resource for the outcome. A `cache` filesystem's mount is `mounted` when
	// created.
	//
	// `attaching` - the mount is pending. A stopped VM remains in this state until
	// it resumes.
	//
	// `mounted` - the filesystem is available in the VM.
	//
	// `failed` - the VM cannot mount the filesystem. `state_detail` explains the
	// cause. Transient errors remain in `attaching` while the service retries them.
	State string `json:"state,omitempty"`
	// Why the mount will not converge. Present only when `state` is `failed`.
	StateDetail string `json:"state_detail,omitempty"`
}

type mountCreateRequest struct {
	// Unique filesystem identifier.
	FilesystemID string `json:"filesystem_id"`
	// Path inside the VM.
	Path string `json:"path,omitempty"`
}

type MountList struct {
	// Filesystem mounts matching the request.
	Mounts []Mount `json:"mounts"`
	// Cursor for the next page, or null when no further page is available.
	NextCursor string `json:"next_cursor,omitempty"`
}

// Pool: A regional pool. Run on multi-cloud managed compute, BYOC in an
// arbitrary cloud account, or self-hosted using BLAST. If BYOC or self-hosted,
// a significant discount is applied against on-demand rates and organization
// limits are not applied.
type Pool struct {
	// Pool identifier. Pass it as `pool_id` when forking a VM.
	PoolID string `json:"pool_id"`
	// `managed`: Multi-cloud managed compute.
	//
	// `byoc`: Workers Arker launches in your cloud account.
	//
	// `self_hosted`: Workers you run with BLAST.
	Type string `json:"type"`
	// Pool name, unique and case-insensitive within the pool's region.
	Name *string `json:"name"`
	// Service region the pool lives in: the region of the endpoint that created it.
	Region string `json:"region"`
	// The cloud the pool runs on.
	//
	// The cloud of your account. It decides the shape of `byoc`.
	Provider string `json:"provider,omitempty"`
	// The one platform every VM and worker of the pool runs. Immutable. A `managed`
	// or `byoc` pool takes a platform Arker's fleet serves; a `self_hosted` pool's
	// first worker sets it, `smolvm-<arch>` (`smolvm-x86`, `smolvm-arm`).
	//
	// Set by the first worker to join; null until then.
	Platform *string `json:"platform"`
	// `creating` until the pool's first worker is running (a `managed` pool starts
	// `running`); `running` from then on, also while workers come and go;
	// `deleting` from the delete request until the pool is gone. `reason` says what
	// needs attention.
	State string `json:"state"`
	// What needs attention, or null. For a BYOC pool, indicates what to fix in your
	// cloud account.
	Reason *string `json:"reason"`
	// When the pool was created.
	CreatedAt string `json:"created_at"`
	// Resources requested.
	//
	// Resources requested. Arker launches workers until they cover it. With a rule
	// in `resources_autoscaling`, the size Arker chose within its rules.
	//
	// Resources requested: a cap on `resources_reserved`. Absent means no cap.
	Resources *PoolResources `json:"resources,omitempty"`
	// Resources set aside for the pool: `resources`.
	//
	// What the pool's `running` and `draining` workers contribute, at most
	// `resources`.
	//
	// What the pool's `running` and `draining` workers contribute, at most
	// `resources` when present.
	ResourcesReserved PoolResources `json:"resources_reserved"`
	// What is allocated to the pool's VMs: for `byoc` and `self_hosted`, those on
	// its `running` and `draining` workers.
	ResourcesProvisioned PoolResources `json:"resources_provisioned"`
	// `{}` when the pool overcommits nothing.
	ResourcesOvercommitFactor map[string]float64 `json:"resources_overcommit_factor,omitempty"`
	// Commitments, each {starts_at, ends_at}, oldest first. Commitments may be
	// unavailable in a region; a pool's commitments, where it has any, discount its
	// reserved size, otherwise billed at on-demand rates.
	Commitments []PoolCommitment `json:"commitments,omitempty"`
	// Autoscaling bounds for a pool's CPU, memory and disk. With any rule set,
	// Arker launches and removes whole workers with the pool's load, from the
	// fewest that fit every `min` to the fewest that fit every `max`, at least one,
	// and reports their size, held within each rule, as `resources`; the workers
	// can hold more of a resource than its `max`, and a resource without a rule
	// follows the workers. Rules count each worker at the size of the first of
	// `byoc.instance_types`, so adding the first rule or removing the last can move
	// the pool by about a worker; a rule on a resource that type does not have,
	// such as disk on one without local disks, bounds nothing. Empty keeps the pool
	// at a fixed size. BYOC pools only.
	ResourcesAutoscaling AutoscalingUpdate `json:"resources_autoscaling,omitempty"`
	// What the pool keeps in your cloud account instead of Arker's regional store.
	Isolation []string `json:"isolation,omitempty"`
	// Where a `byoc` pool's workers run in your cloud account, in the shape of the
	// pool's `provider`.
	BYOC *PoolBYOC `json:"byoc,omitempty"`
}

// PoolBYOC: Where a `byoc` pool's workers run in your cloud account, in the
// shape of the pool's `provider`.
type PoolBYOC struct {
	// Whether Arker can act in a `byoc` pool's cloud account: `waiting` until the
	// role or service account its setup creates lets Arker in, then `granted`.
	Access string `json:"access"`
	// AWS account # the workers run in: `aws sts get-caller-identity --query
	// Account --output text`.
	AccountID string `json:"account_id,omitempty"`
	// Subnets the workers launch into
	// (https://console.aws.amazon.com/vpcconsole/home#subnets:, or `aws ec2
	// describe-subnets`). They need outbound internet access only: a route to a NAT
	// gateway, or to an internet gateway with public IPv4 addresses assigned on
	// launch. Empty for a pool that names none: its workers launch into any subnet
	// of the account in the pool's region that has such a route.
	SubnetIDs []string `json:"subnet_ids,omitempty"`
	// Security groups for the workers
	// (https://console.aws.amazon.com/vpcconsole/home#SecurityGroups:, or `aws ec2
	// describe-security-groups`). No inbound rules are needed.
	SecurityGroupIDs []string `json:"security_group_ids,omitempty"`
	// AWS instance types to launch, in order of preference.
	//
	// Compute Engine machine types to launch, in order of preference. Required: the
	// platform's types run from a 4-vCPU VM to a 192-vCPU metal host, so a pool
	// names the ones it means.
	InstanceTypes []string `json:"instance_types"`
	// The IAM role Arker assumes in the account: `ArkerPool-` and the first 8 hex
	// digits of `pool_id`.
	RoleName string `json:"role_name,omitempty"`
	// The external id Arker presents when it assumes `role_name`.
	ExternalID string `json:"external_id,omitempty"`
	// CloudFormation quick-create link that creates `role_name` with `external_id`.
	// Open it signed in to the account.
	//
	// Opens Cloud Shell, where `gcloud` is signed in as you. Run `setup_command`
	// there, or in any shell with `gcloud`.
	SetupURL string `json:"setup_url"`
	// Google Cloud project ID the workers run in: `gcloud config get-value
	// project`.
	ProjectID string `json:"project_id,omitempty"`
	// Subnetwork the workers launch into, in the pool's region: its name
	// (https://console.cloud.google.com/networking/networks/list, or `gcloud
	// compute networks subnets list`), or its full
	// `projects/…/regions/…/subnetworks/…` path when it is shared from another
	// project. The workers need outbound internet access only: Cloud NAT on the
	// subnetwork's region.
	Subnetwork string `json:"subnetwork,omitempty"`
	// The service account Arker impersonates in the project: `arker-pool-` and the
	// first 16 hex digits of `pool_id`, at `project_id`'s `iam.gserviceaccount.com`
	// domain.
	ServiceAccount string `json:"service_account,omitempty"`
	// The `gcloud` commands that set this pool up in the project: they create
	// `service_account`, a second account for the pool's bucket and the bucket
	// itself, and let Arker impersonate both accounts. The first may launch and
	// remove only instances named for this pool, and can list the project's
	// instances and machine types, which is how it finds its own; the second may
	// read and write only this bucket, and sign as itself, which is how a worker
	// makes the URLs large files move through.
	SetupCommand string `json:"setup_command,omitempty"`
}

// PoolCommitment: A period the pool is committed to, from `starts_at` up to but
// not including `ends_at`, lasting at least 24 hours. Commitments do not
// overlap, a new one may not start in the past, and one that has started cannot
// change. During a commitment the pool cannot shrink or be deleted.
type PoolCommitment struct {
	// Start of the period.
	StartsAt string `json:"starts_at"`
	// End of the period.
	EndsAt string `json:"ends_at"`
}

type PoolList struct {
	// Pools owned by the organization, newest first.
	Pools []Pool `json:"pools"`
	// Cursor for the next page, or null when no further page is available.
	NextCursor *string `json:"next_cursor"`
}

// PoolResources: Resources, in the same units as VM resources.
type PoolResources struct {
	// vCPUs.
	VCPU int64 `json:"vcpu"`
	// Memory in MiB.
	MemoryMiB int64 `json:"memory_mib"`
	// Disk in MiB.
	DiskMiB int64 `json:"disk_mib"`
}

type PoolWorker struct {
	// Worker identifier.
	WorkerID string `json:"worker_id"`
	// `creating` is starting and takes no VMs yet; `running` takes new VMs;
	// `draining` keeps its VMs but takes no new ones; `unreachable` has missed its
	// heartbeats or lost its tunnel, and its VMs answer `unavailable` until it
	// returns; `left` has left the pool for good.
	State string `json:"state"`
	// What is allocated to the worker's VMs; nothing unless the worker is `running`
	// or `draining`.
	ResourcesProvisioned PoolResources `json:"resources_provisioned"`
	// What the worker adds to the pool's `resources_reserved`; nothing unless it is
	// `running` or `draining`.
	ResourcesReserved PoolResources `json:"resources_reserved"`
	// When the last heartbeat arrived.
	LastSeenAt string `json:"last_seen_at"`
}

type PoolWorkerList struct {
	// Workers in the pool.
	Workers []PoolWorker `json:"workers"`
}

type retirePoolWorkerRequest struct {
	RevokeAllPoolKeys bool `json:"revoke_all_pool_keys"`
}

type RetiredPoolWorker struct {
	WorkerID           string `json:"worker_id"`
	PoolKeysRevoked    bool   `json:"pool_keys_revoked"`
	ContainmentPending bool   `json:"containment_pending"`
}

type UpdatePoolRequest struct {
	// New pool name, or null to remove it.
	Name *string `json:"name,omitempty"`
	// New requested resources. Growing is always allowed; shrinking, including to
	// zero, only while no commitment is active. On a pool with a rule in
	// `resources_autoscaling`, the size Arker resumes sizing it from.
	Resources *PoolResources `json:"resources,omitempty"`
	// Changes to the pool's autoscaling rules. Removing the last rule keeps the
	// pool at its current `resources`. BYOC pools only.
	ResourcesAutoscaling AutoscalingUpdate `json:"resources_autoscaling,omitempty"`
	// Replaces the pool's factors; `{}` removes them. BYOC pools only: another pool
	// takes only `{}`.
	ResourcesOvercommitFactor *map[string]float64 `json:"resources_overcommit_factor,omitempty"`
	// Commitments may be unavailable, and a request that then sets one is refused
	// with 422 unsupported_operation; `[]` is always accepted. The full list of
	// commitments; one that has started must be kept unchanged. Managed pools only.
	Commitments *[]PoolCommitment `json:"commitments,omitempty"`
}

// CreateAPIKey calls POST /v1/api-keys.
//
// Create an API key, optionally limited to VMs or one pool. The key has its
// creator's role and is returned only once. A key limited to a pool manages
// that pool's keys only; a key limited to VMs manages none.
func (c *Client) CreateAPIKey(ctx context.Context, req CreateAPIKeyRequest) (*CreatedAPIKey, error) {
	var out CreatedAPIKey
	_, err := c.do(ctx, call{
		method: http.MethodPost, base: c.controlURL, path: "/v1/api-keys",
		body: req,
		out:  &out,
	})
	return &out, err
}

// CreateFilesystem calls POST /v1/filesystems.
//
// Create a shared filesystem owned by the authenticated caller's organization.
func (c *Client) CreateFilesystem(ctx context.Context, req CreateFilesystemRequest) (*Filesystem, error) {
	var out Filesystem
	_, err := c.do(ctx, call{
		method: http.MethodPost, path: "/v1/filesystems",
		body: req,
		out:  &out,
	})
	return &out, err
}

// CreateMount calls POST /v1/vms/{id}/mounts.
//
// Mount an existing filesystem into this VM at `path`. Repeating the same
// filesystem and path returns the existing mount. Returns `ErrorResponse` code
// `conflict` if another filesystem occupies the path or this filesystem is
// mounted at another path on the VM.
func (v *VM) CreateMount(ctx context.Context, filesystemID string, path string) (*Mount, error) {
	var out Mount
	_, err := v.client.do(ctx, call{
		method: http.MethodPost, base: v.baseURL, path: "/v1/vms/" + segment(v.ID) + "/mounts",
		body: mountCreateRequest{FilesystemID: filesystemID, Path: path},
		out:  &out,
	})
	return &out, err
}

// CreatePool calls POST /v1/pools.
//
// Create a pool accessible through the regional endpoint used to invoke this
// operation. A `managed` pool starts `running`; a `byoc` or `self_hosted` pool
// starts `creating`. Requires an admin API key not limited to a VM or pool.
// Returns 404 when pools are not enabled for the organization. `self_hosted`
// pools may be unavailable to the organization or in the region, and creating
// one then returns 422 `unsupported_operation`. Returns 429 `quota_exceeded`
// when the organization already has as many pools in the region as its `pools`
// quota allows, or when a `managed` pool would take the organization's
// `managed` pools in the region past its `vcpus`, `ram_mib` or `disk_mib`
// quota.
func (c *Client) CreatePool(ctx context.Context, req CreatePoolRequest) (*Pool, error) {
	var out Pool
	_, err := c.do(ctx, call{
		method: http.MethodPost, path: "/v1/pools",
		body: req,
		out:  &out,
	})
	return &out, err
}

// DeleteFilesystem calls DELETE /v1/filesystems/{filesystem_id}.
//
// Delete a shared filesystem after all VM mounts have been removed.
func (c *Client) DeleteFilesystem(ctx context.Context, filesystemID string) error {
	status, err := c.do(ctx, call{
		method: http.MethodDelete, path: "/v1/filesystems/" + segment(filesystemID),
	})
	if status == http.StatusNotFound {
		return nil
	}
	return err
}

// DeleteMount calls DELETE /v1/vms/{id}/mounts/{mount_id}.
//
// Remove a persistent filesystem mount from a VM.
func (v *VM) DeleteMount(ctx context.Context, mountID string) error {
	status, err := v.client.do(ctx, call{
		method: http.MethodDelete, base: v.baseURL, path: "/v1/vms/" + segment(v.ID) + "/mounts/" + segment(mountID),
	})
	if status == http.StatusNotFound {
		return nil
	}
	return err
}

// DeletePool calls DELETE /v1/pools/{pool_id}.
//
// Do NOT invoke this unless you're sure you want to completely delete the pool.
// Resize to zero in most cases, e.g. to end Arker billing. The pool turns
// `deleting`, its workers are told to leave, every VM in it is deleted, and its
// API keys are revoked once it is gone. Refused during a commitment. Deleting a
// pool that is already deleting answers the same way. Requires an admin API key
// with access to the pool. Returns 404 when pools are not enabled for the
// organization.
func (c *Client) DeletePool(ctx context.Context, poolID string) (*Pool, error) {
	var out Pool
	_, err := c.do(ctx, call{
		method: http.MethodDelete, path: "/v1/pools/" + segment(poolID),
		out: &out,
	})
	return &out, err
}

// GetFilesystem calls GET /v1/filesystems/{filesystem_id}.
//
// Return one shared filesystem visible to the authenticated caller.
func (c *Client) GetFilesystem(ctx context.Context, filesystemID string) (*Filesystem, error) {
	var out Filesystem
	_, err := c.do(ctx, call{
		method: http.MethodGet, path: "/v1/filesystems/" + segment(filesystemID),
		out: &out,
	})
	return &out, err
}

// GetPool calls GET /v1/pools/{pool_id}.
//
// Return one of the organization's pools, including while it is `deleting`.
// Returns 404 when pools are not enabled for the organization.
func (c *Client) GetPool(ctx context.Context, poolID string) (*Pool, error) {
	var out Pool
	_, err := c.do(ctx, call{
		method: http.MethodGet, path: "/v1/pools/" + segment(poolID),
		out: &out,
	})
	return &out, err
}

// ListAPIKeys calls GET /v1/api-keys.
//
// List the organization's unrevoked API keys, newest first. A key limited to a
// pool manages that pool's keys only; a key limited to VMs manages none.
func (c *Client) ListAPIKeys(ctx context.Context) (*APIKeyList, error) {
	var out APIKeyList
	_, err := c.do(ctx, call{
		method: http.MethodGet, base: c.controlURL, path: "/v1/api-keys",
		out: &out,
	})
	return &out, err
}

// ListFilesystemsOptions narrows ListFilesystems. A zero field is not sent.
type ListFilesystemsOptions struct {
	// Opaque pagination cursor returned by the previous page's `next_cursor`.
	Cursor string
	// Maximum items per page. Service caps may apply.
	Limit int
	// Return only filesystems whose names begin with this value.
	NamePrefix string
}

// ListFilesystems calls GET /v1/filesystems.
//
// List shared filesystems visible to the authenticated caller.
func (c *Client) ListFilesystems(ctx context.Context, opts ListFilesystemsOptions) (*FilesystemList, error) {
	q := newQuery()
	q.str("cursor", opts.Cursor)
	q.num("limit", opts.Limit)
	q.str("name_prefix", opts.NamePrefix)
	var out FilesystemList
	_, err := c.do(ctx, call{
		method: http.MethodGet, path: q.on("/v1/filesystems"),
		out: &out,
	})
	return &out, err
}

// ListMountsOptions narrows ListMounts. A zero field is not sent.
type ListMountsOptions struct {
	// Opaque pagination cursor returned by the previous page's `next_cursor`.
	Cursor string
	// Maximum items per page. Service caps may apply.
	Limit int
	// Return only mounts for this filesystem.
	FilesystemID string
}

// ListMounts calls GET /v1/vms/{id}/mounts.
//
// List persistent filesystem mounts for one VM, optionally filtered by
// filesystem.
func (v *VM) ListMounts(ctx context.Context, opts ListMountsOptions) (*MountList, error) {
	q := newQuery()
	q.str("cursor", opts.Cursor)
	q.num("limit", opts.Limit)
	q.str("filesystem_id", opts.FilesystemID)
	var out MountList
	_, err := v.client.do(ctx, call{
		method: http.MethodGet, base: v.baseURL, path: q.on("/v1/vms/" + segment(v.ID) + "/mounts"),
		out: &out,
	})
	return &out, err
}

// ListPoolWorkers calls GET /v1/pools/{pool_id}/workers.
//
// List the workers of a `byoc` or `self_hosted` pool. Unsupported on a
// `managed` pool. Returns 404 when pools are not enabled for the organization.
func (c *Client) ListPoolWorkers(ctx context.Context, poolID string) (*PoolWorkerList, error) {
	var out PoolWorkerList
	_, err := c.do(ctx, call{
		method: http.MethodGet, path: "/v1/pools/" + segment(poolID) + "/workers",
		out: &out,
	})
	return &out, err
}

// ListPoolsOptions narrows ListPools. A zero field is not sent.
type ListPoolsOptions struct {
	// Opaque pagination cursor returned by the previous page's `next_cursor`.
	Cursor string
	// Maximum pools per page.
	Limit int
}

// ListPools calls GET /v1/pools.
//
// List the organization's pools in this region, newest first; at
// https://arker.ai/api without a `region` query parameter, in every region. A
// key limited to a pool lists that pool only. A pool being deleted is listed
// until it is gone. Returns 404 when pools are not enabled for the
// organization.
func (c *Client) ListPools(ctx context.Context, opts ListPoolsOptions) (*PoolList, error) {
	q := newQuery()
	q.str("cursor", opts.Cursor)
	q.num("limit", opts.Limit)
	var out PoolList
	_, err := c.do(ctx, call{
		method: http.MethodGet, base: c.controlURL, path: q.on("/v1/pools"),
		out: &out,
	})
	return &out, err
}

// RetirePoolWorker calls POST /v1/pools/{pool_id}/workers/{worker_id}/retire.
//
// Requires an organization administrator with an unrestricted credential. For
// self-hosted pools, revoke_all_pool_keys must be true. This withdraws shared
// credentials for all workers in the pool and interrupts peers until they have
// new keys. For BYOC, set it to false to retire only this host. Previously
// issued storage grants can remain valid after the response.
func (c *Client) RetirePoolWorker(ctx context.Context, poolID string, workerID string, revokeAllPoolKeys bool) (*RetiredPoolWorker, error) {
	var out RetiredPoolWorker
	_, err := c.do(ctx, call{
		method: http.MethodPost, path: "/v1/pools/" + segment(poolID) + "/workers/" + segment(workerID) + "/retire",
		body: retirePoolWorkerRequest{RevokeAllPoolKeys: revokeAllPoolKeys},
		out:  &out,
	})
	return &out, err
}

// RevokeAPIKey calls DELETE /v1/api-keys/{api_key_id}.
//
// Revoke an API key; requests with it are refused within about 30 seconds. A
// key limited to a pool manages that pool's keys only; a key limited to VMs
// manages none.
func (c *Client) RevokeAPIKey(ctx context.Context, apiKeyID string) error {
	_, err := c.do(ctx, call{
		method: http.MethodDelete, base: c.controlURL, path: "/v1/api-keys/" + segment(apiKeyID),
	})
	return err
}

// UpdatePool calls PATCH /v1/pools/{pool_id}.
//
// Rename or resize a pool; commitments may be unavailable. Requires an admin
// API key with access to the pool. Returns 404 when pools are not enabled for
// the organization. Growing a `managed` pool returns 429 `quota_exceeded` when
// the organization's `managed` pools in the region would reserve more than its
// `vcpus`, `ram_mib` or `disk_mib` quota.
func (c *Client) UpdatePool(ctx context.Context, poolID string, req UpdatePoolRequest) (*Pool, error) {
	var out Pool
	_, err := c.do(ctx, call{
		method: http.MethodPatch, path: "/v1/pools/" + segment(poolID),
		body: req,
		out:  &out,
	})
	return &out, err
}
