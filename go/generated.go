// Code generated from openapi.json by scripts/generate-openapi. DO NOT EDIT.

package arker

import (
	"context"
	"iter"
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

// CompatiblePlatform: One platform this source can be forked onto, with the
// resource limits that apply there. This is the authoritative per-platform
// record: when an entry carries bounds they win over the flat `min_*`/`max_*`
// fields on the VM, which are a single-platform convenience projection of the
// same data. CPU, memory, and disk limits come from the source VM; GPU limits
// come from the platform catalog.
type CompatiblePlatform struct {
	// Stable platform identifier used in fork requests.
	ID string `json:"id"`
	// Customer-facing platform name.
	DisplayName string `json:"display_name"`
	// CPU architecture of the platform.
	Architecture string `json:"architecture"`
	// Smallest vCPU count accepted on this platform.
	MinVCPUs *int `json:"min_vcpus,omitempty"`
	// Largest vCPU count accepted on this platform.
	MaxVCPUs *int `json:"max_vcpus,omitempty"`
	// Smallest memory size accepted on this platform.
	MinMemoryMiB *int `json:"min_memory_mib,omitempty"`
	// Largest memory size accepted on this platform.
	MaxMemoryMiB *int `json:"max_memory_mib,omitempty"`
	// Smallest disk size accepted on this platform.
	MinDiskMiB *int `json:"min_disk_mib,omitempty"`
	// Largest disk size accepted on this platform.
	MaxDiskMiB *int `json:"max_disk_mib,omitempty"`
	// vCPU count a fork that omits `resources.vcpu` receives on this platform.
	DefaultVCPUs *int `json:"default_vcpus,omitempty"`
	// Memory size in MiB a fork that omits `resources.memory_mib` receives on this
	// platform.
	DefaultMemoryMiB *int `json:"default_memory_mib,omitempty"`
	// Disk size in MiB a fork that omits `resources.disk_mib` receives on this
	// platform. `0` means nodisk.
	DefaultDiskMiB *int `json:"default_disk_mib,omitempty"`
	// GPU sizing bands for one compatible platform, from the platform catalog.
	// Present on a `CompatiblePlatform` entry only when that platform has a GPU;
	// absent means the platform has none. Bands are per GPU.
	GPU *PlatformGPULimits `json:"gpu,omitempty"`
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

type CreateSessionRequest struct {
	// Environment variables to set for the session. On a Linux VM, use names of
	// ASCII letters, digits and `_` that do not start with a digit, and no value
	// has a NUL. On a Windows VM a name is not empty and has no `=`, no name or
	// value has a carriage return, line feed or NUL, and each variable fits in one
	// batch-file `set` line of at most 8191 bytes once escaped. A variable that
	// would make every run in the session fail is refused with a 400.
	Env map[string]string `json:"env,omitempty"`
	// Directory the session's shell starts in, unless the image declares a WORKDIR.
	// Omitted, it starts in the image's WORKDIR, else the run user's home
	// (`/root`).
	CWD string `json:"cwd,omitempty"`
	// Mark this session for an interactive PTY. The PTY stream is attached
	// separately through the session WebSocket endpoint.
	PTY *bool `json:"pty,omitempty"`
	// Advisory initial terminal width in columns. The WebSocket attach query may
	// override it.
	Cols *int `json:"cols,omitempty"`
	// Advisory initial terminal height in rows. The WebSocket attach query may
	// override it.
	Rows *int `json:"rows,omitempty"`
	// Advisory command for an interactive PTY session.
	Command string `json:"command,omitempty"`
}

// CreatedAPIKey: A new API key and its secret.
type CreatedAPIKey struct {
	APIKey
	// The key. Shown only in this response.
	Key string `json:"key"`
}

type Event struct {
	// The event's id.
	ID string `json:"id"`
	// What happened, as `<resource>_<verb>`. `vm_running` is a stretch a VM ran, as
	// metered by billing; `vm_terminal_session` an SSH connection or attached
	// terminal.
	Action string `json:"action"`
	// `organization` for member, organization and billing actions, readable by
	// admins only; `compute` otherwise.
	Category string `json:"category"`
	State    string `json:"state"`
	// The VM acted on; for `vm_fork`, the new VM.
	VMID *string `json:"vm_id"`
	// When the action was requested.
	RequestedAt string `json:"requested_at"`
	// When the action started.
	StartedAt *string `json:"started_at"`
	// When the action ended.
	EndedAt *string `json:"ended_at"`
	// When the event last changed: about every minute on a `vm_running` that goes
	// on.
	UpdatedAt string `json:"updated_at"`
	// How long the action took.
	DurationMs *int64 `json:"duration_ms"`
	// Who acted.
	Actor *EventActor `json:"actor"`
	// The region that handled the action.
	Region *string `json:"region"`
	// The request's `x-request-id`.
	RequestID *string `json:"request_id"`
	// Why the action failed.
	ErrorCode *string `json:"error_code"`
	// The VM's size, on `vm_fork`, `vm_update`, `vm_delete` and `vm_running`.
	ResourcesProvisioned *EventResources `json:"resources_provisioned"`
	// A managed pool's reservation, on `pool_create` and `pool_update`.
	ResourcesReserved *PoolResources `json:"resources_reserved"`
	// Details specific to the action, such as `run_id`, `exit_code`, `fields` or
	// `reason` (`autoscaling`, `schedule`) when Arker acted.
	Attributes map[string]any `json:"attributes"`
}

type EventActor struct {
	// A member, an API key, an SSH key, or Arker.
	Type string `json:"type"`
	// The member's email, when `type` is `member`.
	MemberEmail string `json:"member_email,omitempty"`
	// The API key's id, when `type` is `api_key`.
	APIKeyID string `json:"api_key_id,omitempty"`
	// The account SSH key's id, when `type` is `ssh_key`.
	SSHKeyID string `json:"ssh_key_id,omitempty"`
}

type EventList struct {
	// Events, in the requested order.
	Events []Event `json:"events"`
	// The next page's cursor, or null.
	NextCursor string `json:"next_cursor"`
}

// EventResources: A VM's resources.
type EventResources struct {
	// vCPUs.
	VCPU int `json:"vcpu"`
	// Memory in MiB.
	MemoryMiB int `json:"memory_mib"`
	// Disk in MiB.
	DiskMiB int `json:"disk_mib"`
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

// GPUPlatformLimits: GPU sizing bounds for one platform a VM can be forked
// onto.
type GPUPlatformLimits struct {
	// Platform label to request in `platforms` to land on this GPU, e.g.
	// `x86_64-l40s`.
	Platform string `json:"platform"`
	// Human-readable GPU model for display, e.g. `NVIDIA L40S`. Never parse this
	// for sizing - use the bands.
	GPU string `json:"gpu,omitempty"`
	// A {min, max, default} band for one GPU resource on one platform. `default` is
	// what a fork that omits the field receives.
	VRAMMiB *GPUResourceBand `json:"vram_mib"`
	// A {min, max, default} band for one GPU resource on one platform. `default` is
	// what a fork that omits the field receives.
	SMs *GPUResourceBand `json:"sms"`
}

// GPUResourceBand: A {min, max, default} band for one GPU resource on one
// platform. `default` is what a fork that omits the field receives.
type GPUResourceBand struct {
	// Smallest value accepted.
	Min int `json:"min"`
	// Largest value accepted - the whole physical GPU. Requests above this return
	// 400 rather than being clamped.
	Max int `json:"max"`
	// Value applied when the field is omitted on fork.
	Default int `json:"default"`
}

type Health struct {
	// Readiness status. `ok` means the service is ready; other values may be
	// returned with HTTP 503.
	Status string `json:"status"`
	// Server time when the health response was generated.
	Timestamp string `json:"timestamp"`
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

type OrgRunList struct {
	// Inclusive start of the activity window, as Unix epoch seconds.
	Since int64 `json:"since"`
	// Exclusive end of the activity window, as Unix epoch seconds.
	Until int64 `json:"until"`
	// Maximum number of records requested.
	Limit int `json:"limit"`
	// Number of matching records skipped before this page.
	Offset int `json:"offset"`
	// When true, omit large request and response previews.
	Lite bool `json:"lite"`
	// Activity records matching the request.
	Rows []OrgRunRow `json:"rows"`
}

type OrgRunRow struct {
	// Service that produced the activity record.
	Source string `json:"source,omitempty"`
	// Activity timestamp as Unix epoch milliseconds.
	TMs int64 `json:"t_ms"`
	// Request identifier used to correlate this activity.
	RequestID string `json:"request_id"`
	// Unique run identifier.
	RunID string `json:"run_id"`
	// Unique VM identifier.
	VMID string `json:"vm_id"`
	// Unique session identifier.
	SessionID string `json:"session_id"`
	// Region containing the resource or activity.
	Region string `json:"region"`
	// Public provider containing the resource or activity.
	Provider string `json:"provider"`
	// HTTP response status code.
	Status int `json:"status"`
	// Total request duration in milliseconds.
	TotalMs float64 `json:"total_ms"`
	// Time spent waiting for execution capacity, in milliseconds.
	QueueMs float64 `json:"queue_ms"`
	// Wall-clock command execution time, in milliseconds.
	ExecutorDurationMs int64 `json:"executor_duration_ms"`
	// Execution engine used for the command.
	ExecutorKind string `json:"executor_kind"`
	// CPU time consumed by command execution, in milliseconds.
	ExecutorCPUMs int64 `json:"executor_cpu_ms"`
	// Peak memory attributed to command execution, in megabytes.
	ExecutorMemMB int64 `json:"executor_mem_mb"`
	// VM virtual CPU allocation at execution time.
	VMVCPUs int `json:"vm_vcpus"`
	// VM memory allocation at execution time, in mebibytes.
	VMMemoryMiB int `json:"vm_memory_mib"`
	// Path inside the VM.
	Path string `json:"path"`
	// HTTP method.
	Method string `json:"method"`
	// Command submitted for execution.
	Command string `json:"command"`
	// VM identifier used as the fork source.
	SourceVMID string `json:"source_vm_id"`
	// Process exit code. Null when no process completed.
	ExitCode *int `json:"exit_code"`
	// API operation category associated with the activity.
	Endpoint string `json:"endpoint"`
	// Non-secret prefix identifying the API key used for the request.
	APIKeyPrefix string `json:"api_key_prefix"`
	// Request body size in bytes.
	BodyBytesIn int64 `json:"body_bytes_in"`
	// Response body size in bytes.
	BodyBytesOut int64 `json:"body_bytes_out"`
	// Captured request body preview when included in the response.
	BodyIn string `json:"body_in"`
	// Captured response body preview when included in the response.
	BodyOut string `json:"body_out"`
	// Run lifecycle state. Regional endpoints include this for host-local and
	// archived activity.
	State string `json:"state,omitempty"`
}

// PlatformGPULimits: GPU sizing bands for one compatible platform, from the
// platform catalog. Present on a `CompatiblePlatform` entry only when that
// platform has a GPU; absent means the platform has none. Bands are per GPU.
type PlatformGPULimits struct {
	// Human-readable GPU model for display, e.g. `NVIDIA L40S`. Never parse this
	// for sizing - use the bands.
	Name string `json:"name,omitempty"`
	// A {min, max, default} band for one GPU resource on one platform. `default` is
	// what a fork that omits the field receives.
	VRAMMiB *GPUResourceBand `json:"vram_mib"`
	// A {min, max, default} band for one GPU resource on one platform. `default` is
	// what a fork that omits the field receives.
	SMs *GPUResourceBand `json:"sms"`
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

// RecoveryContext: Required when work has effects, may continue, or its outcome
// is unknown for an effectful execution. A known read-only execution with no
// work to recover can omit recovery. Producers determine applicability from
// actual execution, not operationId. Stage is recorded only on the containing
// error.
type RecoveryContext struct {
	Work string `json:"work"`
	// Keep every known safe VM/run handle and applicable build-step value. Step
	// counts must agree with the actual build; these relational constraints are
	// enforced by the producer.
	Context *RecoveryDetails `json:"context,omitempty"`
}

// RecoveryDetails: Keep every known safe VM/run handle and applicable
// build-step value. Step counts must agree with the actual build; these
// relational constraints are enforced by the producer.
type RecoveryDetails struct {
	// Known safe VM handle, including a VM created before a failed build.
	VMID string `json:"vm_id,omitempty"`
	// Known safe background run handle.
	RunID string `json:"run_id,omitempty"`
	// Zero-based failing or continuing build step.
	StepIndex *int `json:"step_index,omitempty"`
	// Total number of build steps.
	StepCount *int `json:"step_count,omitempty"`
	// Number of completed build steps.
	CompletedSteps *int `json:"completed_steps,omitempty"`
	// Known command exit code; omit while the command is still running or its
	// result is unknown.
	ExitCode *int `json:"exit_code,omitempty"`
}

type RegionPlacement struct {
	// Infrastructure provider identifier for the placement.
	Provider string `json:"provider"`
	// Provider region identifier.
	Region string `json:"region"`
	// Base URL for this placement's regional API.
	Endpoint string `json:"endpoint"`
	// Platform identifiers this placement currently serves, sorted. Empty when the
	// placement's platforms could not be read.
	Platforms []string `json:"platforms"`
}

type retirePoolWorkerRequest struct {
	RevokeAllPoolKeys bool `json:"revoke_all_pool_keys"`
}

type RetiredPoolWorker struct {
	WorkerID           string `json:"worker_id"`
	PoolKeysRevoked    bool   `json:"pool_keys_revoked"`
	ContainmentPending bool   `json:"containment_pending"`
}

type RunList struct {
	// Runs matching the request.
	Runs []RunSummary `json:"runs"`
	// Cursor for the next page, or null when no further page is available.
	NextCursor string `json:"next_cursor,omitempty"`
}

type RunSummary struct {
	// Unique run identifier.
	RunID string `json:"run_id"`
	// Unique session identifier.
	SessionID string `json:"session_id,omitempty"`
	// Command submitted for execution.
	Command string `json:"command,omitempty"`
	// Lifecycle state for a run. `pending` means the run was accepted but is not
	// running: it has not started yet because an earlier run on the same session is
	// still in flight, another request is still starting its VM, or its VM is
	// suspended and it continues when the VM starts. It is not terminal, and a
	// client should keep polling. `running` means the command is in progress.
	// `completed` means the command finished; `exit_code` reports its result.
	// `failed` means the service could not start or finish the command, with a
	// client-safe explanation in `fail_reason`. `cancelled` means the run was
	// cancelled before it finished. A cancel request does that, and so do other
	// requests and events, such as a terminal attaching to its session, a delete of
	// its session or VM, or a restart of its VM.
	State string `json:"state"`
	// RFC 3339 timestamp when execution or the session started.
	StartedAt string `json:"started_at"`
	// RFC 3339 timestamp when execution reached a terminal state.
	CompletedAt string `json:"completed_at,omitempty"`
	// Process exit code. Null when no process completed.
	ExitCode *int `json:"exit_code"`
	// System failure explanation when `state` is `failed` - see `Run.fail_reason`.
	// Distinct from the program's `stderr`.
	FailReason string `json:"fail_reason,omitempty"`
	// Unique VM identifier.
	VMID string `json:"vm_id,omitempty"`
	// Customer-defined VM name.
	VMName string `json:"vm_name,omitempty"`
	// Organization that owns the source VM.
	SourceOrgID string `json:"source_org_id,omitempty"`
	// Region containing the resource or activity.
	Region string `json:"region,omitempty"`
	// Public provider containing the run.
	Provider string `json:"provider,omitempty"`
}

type runWire struct {
	// Unique run identifier.
	RunID string `json:"run_id"`
	// Unique session identifier.
	SessionID string `json:"session_id,omitempty"`
	// Command submitted for execution.
	Command string `json:"command,omitempty"`
	// Lifecycle state for a run. `pending` means the run was accepted but is not
	// running: it has not started yet because an earlier run on the same session is
	// still in flight, another request is still starting its VM, or its VM is
	// suspended and it continues when the VM starts. It is not terminal, and a
	// client should keep polling. `running` means the command is in progress.
	// `completed` means the command finished; `exit_code` reports its result.
	// `failed` means the service could not start or finish the command, with a
	// client-safe explanation in `fail_reason`. `cancelled` means the run was
	// cancelled before it finished. A cancel request does that, and so do other
	// requests and events, such as a terminal attaching to its session, a delete of
	// its session or VM, or a restart of its VM.
	State string `json:"state"`
	// RFC 3339 timestamp when execution or the session started.
	StartedAt string `json:"started_at"`
	// RFC 3339 timestamp when execution reached a terminal state.
	CompletedAt string `json:"completed_at,omitempty"`
	// Process exit code. Null when no process completed.
	ExitCode *int `json:"exit_code"`
	// Client-safe explanation when `state` is `failed`: the platform became
	// unavailable before the command finished, or the run was refused, such as
	// `end_after_all_subprocesses` on a session that already has background
	// processes. Distinct from `stderr`, which is the program's own error output.
	// Null for runs that ran to completion.
	FailReason string `json:"fail_reason,omitempty"`
	// Standard output produced by the command. Available while the run is still
	// going: poll this run and `stdout` grows as the command writes, so a long task
	// can be followed live rather than only read at the end.
	Stdout string `json:"stdout"`
	// Encoding used for stdout. Valid UTF-8 is returned directly; arbitrary bytes
	// are base64 encoded.
	StdoutEncoding string `json:"stdout_encoding"`
	// Standard error produced by the command.
	Stderr string `json:"stderr"`
	// Encoding used for stderr. Valid UTF-8 is returned directly; arbitrary bytes
	// are base64 encoded.
	StderrEncoding string `json:"stderr_encoding"`
	// Number of automatic recovery attempts for this run.
	RetryCount int `json:"retry_count,omitempty"`
	// For a run a fork carried over from its source VM, the source's run id: a warm
	// fork resumes the source's running processes, so a run in progress continues
	// in the new VM from its output at the fork, and a run still queued starts
	// there. Null for a run started on this VM.
	InheritedFrom string `json:"inherited_from,omitempty"`
	// Unique VM identifier.
	VMID string `json:"vm_id,omitempty"`
	// Customer-defined VM name.
	VMName string `json:"vm_name,omitempty"`
	// Organization that owns the source VM.
	SourceOrgID string `json:"source_org_id,omitempty"`
	// Region containing the resource or activity.
	Region string `json:"region,omitempty"`
	// Public provider containing the run.
	Provider string `json:"provider,omitempty"`
}

type SSHPublicKeyInfo struct {
	// The key's id (1-64 characters: lowercase letters, digits, `.`, `_`, `-`;
	// starting with a letter or digit). Keys written as a list get an id derived
	// from the key.
	ID string `json:"id"`
	// SSH public key in authorized_keys format.
	PublicKey string `json:"public_key"`
	// Stable fingerprint of the SSH public key.
	Fingerprint string `json:"fingerprint"`
	// Display name, when one was set.
	Name string `json:"name,omitempty"`
	// RFC 3339 timestamp from which the key no longer authorizes logins. Absent
	// when it never expires.
	ExpiresAt string `json:"expires_at,omitempty"`
}

type Session struct {
	// Unique session identifier.
	SessionID string `json:"session_id"`
	// Zero-based session index within the VM. Index 0 is the default shell a `/run`
	// targets when it specifies neither `session_id` nor `session_idx`.
	SessionIdx int `json:"session_idx,omitempty"`
	// `running`: a run is executing or a terminal is attached. `pending`: runs are
	// waiting for the VM to start. `idle`: neither.
	State string `json:"state"`
	// The session shell's working directory, as the guest last reported it. Empty
	// until its first run when the session was created without one.
	CWD string `json:"cwd"`
	// Optional environment-variable overrides for this session.
	Env map[string]string `json:"env,omitempty"`
	// RFC 3339 timestamp when execution or the session started.
	StartedAt string `json:"started_at,omitempty"`
	// Unique VM identifier.
	VMID string `json:"vm_id,omitempty"`
	// Customer-defined VM name.
	VMName string `json:"vm_name,omitempty"`
	// Organization that owns the source VM.
	SourceOrgID string `json:"source_org_id,omitempty"`
	// Region containing the resource or activity.
	Region string `json:"region,omitempty"`
	// Public provider containing the session's VM.
	Provider string `json:"provider,omitempty"`
}

type SessionList struct {
	// Sessions associated with the VM.
	Sessions []Session `json:"sessions"`
	// Cursor for the next page, or null when no further page is available.
	NextCursor string `json:"next_cursor,omitempty"`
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

type UpdateSessionRequest struct {
	// New terminal width in columns. Provide together with rows.
	Cols *int `json:"cols,omitempty"`
	// New terminal height in rows. Provide together with cols.
	Rows *int `json:"rows,omitempty"`
	// Deprecated and ignored: the attach's `idle_timeout` sets a terminal's idle
	// limit.
	TimeoutSecs *int `json:"timeout_secs,omitempty"`
}

type VMInfo struct {
	// Unique VM identifier.
	VMID string `json:"vm_id"`
	// Org that owns this VM.
	OwnerOrgID string `json:"owner_org_id"`
	// RFC 3339 timestamp when the resource was created.
	CreatedAt string `json:"created_at"`
	// VM name, scoped to `owner_org_id`.
	Name string `json:"name,omitempty"`
	// Short optional description owned by this VM.
	Description string `json:"description"`
	// The VM's metadata. Change it with `metadata` on `PATCH /v1/vms/{id}` and
	// match it with `metadata[key]=value` on `GET /v1/vms`. Forks made by the same
	// organization copy it.
	Metadata map[string]string `json:"metadata,omitempty"`
	// Nullable base `.app` hostname for inbound services. The bare hostname selects
	// guest port 8080. For another port, insert `-<port>` before the first dot:
	// `<vm>-<port>.<provider>-<region>.arker.app`. Clients must not require this
	// field to be present.
	Hostname string `json:"hostname,omitempty"`
	// When `true`, other orgs can fork this VM (but cannot run on it).
	Public bool `json:"public"`
	// When `true`, the VM never changes again: it can be viewed, listed, forked,
	// and deleted, and requests that would change it or start it are refused. Its
	// forks are mutable. Set with `PATCH /vms/{id}`; goldens are immutable. Not
	// every listing reports it.
	Immutable bool `json:"immutable,omitempty"`
	// ID of the root (deepest-ancestor) source VM, if this VM was created by a
	// chain of forks. None for VMs forked directly from an image.
	RootSourceVMID string `json:"root_source_vm_id,omitempty"`
	// Name of the root source VM. Populated together with `root_source_vm_id`.
	RootSourceVMName string `json:"root_source_vm_name,omitempty"`
	// `running` while something uses the VM: a run, an SSH connection, a terminal,
	// an inbound request, a sync or a resize. `idle` otherwise. Some older Windows
	// VMs stay `running` until suspended.
	State string `json:"state"`
	// Customer-facing service region containing the VM.
	Region string `json:"region,omitempty"`
	// Public provider containing the VM.
	Provider string `json:"provider,omitempty"`
	// RFC 3339 timestamp of the machine's most recent activity - a run, an SSH
	// session, an open tunnel, a resume, or being used as the source of a fork.
	// Recorded when a stretch of activity begins and refreshed at most once a
	// minute while it continues, so it is a recent-activity marker rather than a
	// precise heartbeat. Null if the machine has not been active since it was
	// created.
	LastActiveAt string `json:"last_active_at,omitempty"`
	// The VM's network object - SSH keys only. Inbound reachability and per-port
	// exposure are derived from `policies`, not from this object.
	Network *VMNetwork `json:"network"`
	// The VM's network policy. Returned by `GET /v1/vms/{id}`, `PATCH
	// /v1/vms/{id}`, and `POST /v1/fork`; omitted from list responses.
	Policies *PolicyDoc `json:"policies,omitempty"`
	// Hard vCPU ceiling for a fork of this VM. Requesting more fails the run.
	MaxVCPUs *int `json:"max_vcpus,omitempty"`
	// Smallest vCPU count accepted for this VM.
	MinVCPUs *int `json:"min_vcpus,omitempty"`
	// Hard memory ceiling (MiB) a fork can hotplug up to.
	MaxMemoryMiB *int `json:"max_memory_mib,omitempty"`
	// Smallest memory the VM accepts (MiB). For a fixed-shape VM this is its
	// current memory.
	MinMemoryMiB *int `json:"min_memory_mib,omitempty"`
	// GPU sizing bounds for each GPU platform this VM can be forked onto; absent
	// when it has no GPU platform. A base VM is GPU-agnostic and may be offered on
	// several GPUs at once, so this is a list - clients pick the entry matching the
	// platform they intend to request.
	GPUPlatforms []GPUPlatformLimits `json:"gpu_platforms,omitempty"`
	// Smallest disk size (MiB) accepted for this VM. `0` means nodisk.
	MinDiskMiB *int `json:"min_disk_mib,omitempty"`
	// Largest disk size (MiB) accepted for this VM. `0` means nodisk.
	MaxDiskMiB *int `json:"max_disk_mib,omitempty"`
	// Sessions associated with the VM.
	Sessions []Session `json:"sessions"`
	// Current VM resource allocation.
	Resources *VMResources `json:"resources"`
	// Immutable platform identity of this concrete VM.
	Platform string `json:"platform,omitempty"`
	// Source-compatible platforms structurally offered in this region. This is not
	// a live-capacity signal.
	CompatiblePlatforms []CompatiblePlatform `json:"compatible_platforms,omitempty"`
	// The pool the VM belongs to, set when the VM is created and never changed.
	// Absent when the VM is in no pool.
	PoolID *string `json:"pool_id,omitempty"`
	// Autoscaling rules for CPU, memory and disk. A fork inherits the source VM’s
	// rule for each resource omitted from the request.
	ResourcesAutoscaling AutoscalingUpdate `json:"resources_autoscaling,omitempty"`
}

// VMMetrics: A VM's metrics over a time window.
type VMMetrics struct {
	// VM ID.
	VMID string `json:"vm_id"`
	// Window start.
	StartedAt string `json:"started_at"`
	// Window end.
	EndedAt string `json:"ended_at"`
	// Bucket width in seconds.
	Step int `json:"step"`
	// Buckets, oldest first.
	Buckets []VMMetricsBucket `json:"buckets"`
}

// VMMetricsBucket: Metrics for one bucket. Null where not reported.
type VMMetricsBucket struct {
	// Bucket start.
	StartedAt string `json:"started_at"`
	// Bucket end.
	EndedAt string `json:"ended_at"`
	// Average size.
	ResourcesProvisionedAvg VMMetricsProvisionedAvg `json:"resources_provisioned_avg"`
	// Largest size.
	ResourcesProvisionedMax VMMetricsProvisioned `json:"resources_provisioned_max"`
	// Resources in use.
	ResourcesUtilizedAvg VMMetricsUtilized `json:"resources_utilized_avg"`
	// Resources in use.
	ResourcesUtilizedMax VMMetricsUtilized `json:"resources_utilized_max"`
	// Share of time (0–1) spent waiting for a resource.
	ResourcesPressureAvg VMMetricsPressure `json:"resources_pressure_avg"`
	// Share of time (0–1) spent waiting for a resource.
	ResourcesPressureMax VMMetricsPressure `json:"resources_pressure_max"`
	// Bytes moved in the bucket.
	ResourcesIO VMMetricsIO `json:"resources_io"`
}

// VMMetricsIO: Bytes moved in the bucket.
type VMMetricsIO struct {
	// Bytes received.
	NetworkReceivedBytes *int64 `json:"network_received_bytes"`
	// Bytes sent.
	NetworkTransmittedBytes *int64 `json:"network_transmitted_bytes"`
	// Bytes written to disk.
	DiskWrittenBytes *int64 `json:"disk_written_bytes"`
}

// VMMetricsPressure: Share of time (0–1) spent waiting for a resource.
type VMMetricsPressure struct {
	// Waiting for CPU.
	VCPU *float64 `json:"vcpu"`
	// Waiting for memory.
	Memory *float64 `json:"memory"`
}

// VMMetricsProvisioned: Largest size.
type VMMetricsProvisioned struct {
	// vCPUs.
	VCPU int `json:"vcpu"`
	// vCPUs of CPU time the VM is guaranteed while its host is busy: the `min` of
	// its vCPU autoscaling rule, or `vcpu` when it has none. It can use up to
	// `vcpu` when its host has CPU to spare.
	VCPUGuaranteed int `json:"vcpu_guaranteed"`
	// Memory, in MiB.
	MemoryMiB int `json:"memory_mib"`
	// Disk, in MiB.
	DiskMiB int `json:"disk_mib"`
}

// VMMetricsProvisionedAvg: Average size.
type VMMetricsProvisionedAvg struct {
	// vCPUs.
	VCPU float64 `json:"vcpu"`
	// vCPUs of CPU time the VM is guaranteed while its host is busy: the `min` of
	// its vCPU autoscaling rule, or `vcpu` when it has none. It can use up to
	// `vcpu` when its host has CPU to spare.
	VCPUGuaranteed float64 `json:"vcpu_guaranteed"`
	// Memory, in MiB.
	MemoryMiB int `json:"memory_mib"`
	// Disk, in MiB.
	DiskMiB int `json:"disk_mib"`
}

// VMMetricsUtilized: Resources in use.
type VMMetricsUtilized struct {
	// vCPUs in use.
	VCPU *float64 `json:"vcpu"`
	// Memory in use, in MiB.
	MemoryMiB *int `json:"memory_mib"`
	// Disk in use, in MiB.
	DiskMiB *int `json:"disk_mib"`
}

// VMNetwork: SSH access configuration for a VM. Configure inbound application
// access through the VM's network policy.
type VMNetwork struct {
	// Authorized SSH keys with fingerprints. Returned by GET /v1/vms/{id}; omitted
	// from list responses when empty.
	SSHPublicKeys []SSHPublicKeyInfo `json:"ssh_public_keys,omitempty"`
}

type vmPage struct {
	// VMs visible to the authenticated caller.
	VMs []VMInfo `json:"vms"`
	// Cursor for the next page, or null when no further page is available.
	NextCursor string `json:"next_cursor,omitempty"`
}

// VMResources: Resources a VM actually holds. GPU values are per-GPU; see
// `gpu_count` for the VM's total.
type VMResources struct {
	// Virtual CPU allocation.
	VCPU *int `json:"vcpu,omitempty"`
	// Memory allocation in mebibytes.
	MemoryMiB *int `json:"memory_mib,omitempty"`
	// Disk allocation in mebibytes.
	DiskMiB *int `json:"disk_mib,omitempty"`
	// Number of GPU streaming multiprocessors available to the VM on EACH of its
	// GPUs (a per-GPU value, uniform across the VM's devices; see `gpu_count`).
	// Reported on GPU platforms such as `x86_64-l40s`. Response-only: a fork sizes
	// GPU with `vgpu`. `0` means the VM was forked with `vgpu: 0` and holds no GPU;
	// an absent field means the VM has no GPU at all.
	GPUSMs *int `json:"gpu_sms,omitempty"`
	// GPU memory available to the VM, in MiB, on EACH of its GPUs (a per-GPU value;
	// see `gpu_count`). Reported on GPU platforms. Response-only: a fork sizes GPU
	// with `vgpu`. `0` means the VM was forked with `vgpu: 0` and holds no GPU; an
	// absent field means the VM has no GPU at all.
	GPUVRAMMiB *int `json:"gpu_vram_mib,omitempty"`
	// Number of physical GPUs attached to the VM. `gpu_sms`/`gpu_vram_mib` are
	// per-GPU values applied uniformly to every attached device, so the VM's total
	// GPU allocation (and quota charge) is `gpu_count x per-GPU`. Reported on GPU
	// platforms. Response-only: a fork sizes GPU with `vgpu`, and this is the card
	// count that implies. `0` means the VM was forked with `vgpu: 0` and holds no
	// GPU; an absent field means the VM has no GPU at all.
	GPUCount *int `json:"gpu_count,omitempty"`
}

type Whoami struct {
	// Identifier of the authenticated organization.
	OrgID string `json:"org_id"`
	// Display name of the authenticated organization.
	OrgName string `json:"org_name"`
}

// CancelRun calls DELETE /v1/vms/{id}/runs/{run_id}.
//
// Request cancellation of an in-flight run.
func (v *VM) CancelRun(ctx context.Context, runID string) (bool, error) {
	var out struct {
		Cancelled bool `json:"cancelled"`
	}
	_, err := v.client.do(ctx, call{
		method: http.MethodDelete, base: v.baseURL, path: "/v1/vms/" + segment(v.ID) + "/runs/" + segment(runID),
		out: &out,
	})
	return out.Cancelled, err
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

// CreateSession calls POST /v1/vms/{id}/sessions.
//
// Create a persistent command session in a VM.
func (v *VM) CreateSession(ctx context.Context, req CreateSessionRequest) (*Session, error) {
	var out Session
	_, err := v.client.do(ctx, call{
		method: http.MethodPost, base: v.baseURL, path: "/v1/vms/" + segment(v.ID) + "/sessions",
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

// DeleteSession calls DELETE /v1/vms/{id}/sessions/{sid}.
//
// Close and remove a persistent VM session. Every run admitted to the session
// ends `cancelled`, including queued and backgrounded runs, and everything the
// session started, detached processes included, is stopped. A request that
// names the session after the delete begins is refused. If the delete cannot
// complete it returns 503, and the session stays hidden and refuses new runs
// until a retried delete finishes it. An id that is not a session of this VM,
// including one already deleted, returns 404.
func (v *VM) DeleteSession(ctx context.Context, sessionID string) error {
	status, err := v.client.do(ctx, call{
		method: http.MethodDelete, base: v.baseURL, path: "/v1/vms/" + segment(v.ID) + "/sessions/" + segment(sessionID),
	})
	if status == http.StatusNotFound {
		return nil
	}
	return err
}

// Delete calls DELETE /v1/vms/{id}.
//
// Delete a VM owned by the authenticated caller.
func (v *VM) Delete(ctx context.Context) error {
	status, err := v.client.do(ctx, call{
		method: http.MethodDelete, base: v.baseURL, path: "/v1/vms/" + segment(v.ID),
	})
	if status == http.StatusNotFound {
		return nil
	}
	return err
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

// getRun calls GET /v1/vms/{id}/runs/{run_id}.
//
// Return one recorded run, including its current state and available output.
func (v *VM) getRun(ctx context.Context, runID string) (*runWire, error) {
	var out runWire
	_, err := v.client.do(ctx, call{
		method: http.MethodGet, base: v.baseURL, path: "/v1/vms/" + segment(v.ID) + "/runs/" + segment(runID),
		out: &out,
	})
	return &out, err
}

// GetSession calls GET /v1/vms/{id}/sessions/{sid}.
//
// Return one persistent VM session.
func (v *VM) GetSession(ctx context.Context, sessionID string) (*Session, error) {
	var out Session
	_, err := v.client.do(ctx, call{
		method: http.MethodGet, base: v.baseURL, path: "/v1/vms/" + segment(v.ID) + "/sessions/" + segment(sessionID),
		out: &out,
	})
	return &out, err
}

// getVM calls GET /v1/vms/{id}.
//
// Return one VM visible to the authenticated caller.
func (v *VM) getVM(ctx context.Context) (*VMInfo, error) {
	var out VMInfo
	_, err := v.client.do(ctx, call{
		method: http.MethodGet, base: v.baseURL, path: "/v1/vms/" + segment(v.ID),
		out: &out,
	})
	return &out, err
}

// GetVMMetricsOptions narrows GetMetrics. A zero field is not sent.
type GetVMMetricsOptions struct {
	// Window start, within the last 30 days. Defaults to an hour before
	// `started_at_lt`.
	StartedAtGte string
	// Window end. Defaults to now, or to `started_at_gte` when that is later, which
	// gives an empty window.
	StartedAtLt string
	// Bucket width in seconds.
	Step *int
}

// GetMetrics calls GET /v1/vms/{id}/metrics.
//
// Get a VM's key metrics including resource usage.
func (v *VM) GetMetrics(ctx context.Context, opts GetVMMetricsOptions) (*VMMetrics, error) {
	q := newQuery()
	q.str("started_at_gte", opts.StartedAtGte)
	q.str("started_at_lt", opts.StartedAtLt)
	q.numPtr("step", opts.Step)
	var out VMMetrics
	_, err := v.client.do(ctx, call{
		method: http.MethodGet, base: v.baseURL, path: q.on("/v1/vms/" + segment(v.ID) + "/metrics"),
		out: &out,
	})
	return &out, err
}

// GetPolicies calls GET /v1/vms/{id}/policies.
//
// Deprecated: read `policies` on `GET /v1/vms/{id}`. Returns the VM's network
// policy together with its derived inbound exposure and enforcement metadata.
// The base application hostname is nullable; non-default ports use
// `<vm>-<port>.<provider>-<region>.arker.app`.
func (v *VM) GetPolicies(ctx context.Context) (*PolicyDoc, error) {
	var out PolicyDoc
	_, err := v.client.do(ctx, call{
		method: http.MethodGet, base: v.baseURL, path: "/v1/vms/" + segment(v.ID) + "/policies",
		out: &out,
	})
	return &out, err
}

// Health calls GET /v1/health.
//
// Public health and readiness probe. Returns service status and server time.
func (c *Client) Health(ctx context.Context) (*Health, error) {
	var out Health
	_, err := c.do(ctx, call{
		method: http.MethodGet, path: "/v1/health",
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

// ListEventsOptions narrows ListEvents. A zero field is not sent.
type ListEventsOptions struct {
	// Text to match.
	Search string
	// Only events of this category.
	Category string
	// Only these actions. Repeat for more values
	// (`actions=vm_run&actions=vm_fork`).
	Actions []string
	// Only these states. Repeat for more values.
	States []string
	// Only these regions. Repeat for more values.
	Regions []string
	// Only these VMs. Repeat for more values.
	VMIDs []string
	// Members by email or `me`, keys by id. Repeat for more values.
	Actors []string
	// Only events by these kinds of actor. Repeat for more values.
	ActorTypes []string
	// Only these requests. Repeat for more values.
	RequestIDs []string
	// Only these error codes. Repeat for more values.
	ErrorCodes []string
	// Only runs that exited with this code.
	ExitCode *int
	// `requested_at` at or after this.
	RequestedAtGte string
	// `requested_at` before this.
	RequestedAtLt string
	// `started_at` at or after this.
	StartedAtGte string
	// `started_at` before this.
	StartedAtLt string
	// `ended_at` at or after this.
	EndedAtGte string
	// `ended_at` before this.
	EndedAtLt string
	// `duration_ms` at or after this.
	DurationMsGte *int
	// `duration_ms` before this.
	DurationMsLt *int
	// Sort field.
	OrderBy string
	// Sort direction.
	Order string
	// Events per page.
	Limit int
	// The previous page's `next_cursor`; send it with only `limit`.
	Cursor string
}

// ListEvents calls GET /v1/events.
//
// A record of compute and administrative operations. Requests to a VM's ports
// and refused outbound requests are not listed.
func (c *Client) ListEvents(ctx context.Context, opts ListEventsOptions) (*EventList, error) {
	q := newQuery()
	q.str("search", opts.Search)
	q.str("category", opts.Category)
	q.each("actions", opts.Actions)
	q.each("states", opts.States)
	q.each("regions", opts.Regions)
	q.each("vm_ids", opts.VMIDs)
	q.each("actors", opts.Actors)
	q.each("actor_types", opts.ActorTypes)
	q.each("request_ids", opts.RequestIDs)
	q.each("error_codes", opts.ErrorCodes)
	q.numPtr("exit_code", opts.ExitCode)
	q.str("requested_at_gte", opts.RequestedAtGte)
	q.str("requested_at_lt", opts.RequestedAtLt)
	q.str("started_at_gte", opts.StartedAtGte)
	q.str("started_at_lt", opts.StartedAtLt)
	q.str("ended_at_gte", opts.EndedAtGte)
	q.str("ended_at_lt", opts.EndedAtLt)
	q.numPtr("duration_ms_gte", opts.DurationMsGte)
	q.numPtr("duration_ms_lt", opts.DurationMsLt)
	q.str("order_by", opts.OrderBy)
	q.str("order", opts.Order)
	q.num("limit", opts.Limit)
	q.str("cursor", opts.Cursor)
	var out EventList
	_, err := c.do(ctx, call{
		method: http.MethodGet, base: c.controlURL, path: q.on("/v1/events"),
		out: &out,
	})
	return &out, err
}

// AllEvents walks every page of ListEvents, from opts.Cursor on. It stops
// after the first error.
func (c *Client) AllEvents(ctx context.Context, opts ListEventsOptions) iter.Seq2[Event, error] {
	return pages(opts.Cursor, func(cursor string) ([]Event, string, error) {
		next := opts
		if cursor != opts.Cursor { // a cursor holds its query, and the API refuses both
			next = ListEventsOptions{Limit: opts.Limit}
		}
		next.Cursor = cursor
		page, err := c.ListEvents(ctx, next)
		if err != nil {
			return nil, "", err
		}
		return page.Events, page.NextCursor, nil
	})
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

// AllFilesystems walks every page of ListFilesystems, from opts.Cursor on. It stops
// after the first error.
func (c *Client) AllFilesystems(ctx context.Context, opts ListFilesystemsOptions) iter.Seq2[Filesystem, error] {
	return pages(opts.Cursor, func(cursor string) ([]Filesystem, string, error) {
		next := opts
		next.Cursor = cursor
		page, err := c.ListFilesystems(ctx, next)
		if err != nil {
			return nil, "", err
		}
		return page.Filesystems, page.NextCursor, nil
	})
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

// AllMounts walks every page of ListMounts, from opts.Cursor on. It stops
// after the first error.
func (v *VM) AllMounts(ctx context.Context, opts ListMountsOptions) iter.Seq2[Mount, error] {
	return pages(opts.Cursor, func(cursor string) ([]Mount, string, error) {
		next := opts
		next.Cursor = cursor
		page, err := v.ListMounts(ctx, next)
		if err != nil {
			return nil, "", err
		}
		return page.Mounts, page.NextCursor, nil
	})
}

// ListOrgRunsOptions narrows ListRuns. A zero field is not sent.
type ListOrgRunsOptions struct {
	// Unix epoch seconds; include runs at or after this time.
	Since *int
	// Unix epoch seconds; include runs before this time.
	Until *int
	// Single VM ID filter.
	VM string
	// Comma-separated VM ID filter.
	VMIDs []string
	// Free-text search across run metadata.
	Search string
	// Maximum number of rows to return. The maximum is 200 normally and 20,000 when
	// `lite=true`.
	Limit int
	// Number of rows to skip.
	Offset int
	// When true, omit large input and output previews where supported.
	Lite *bool
	// Runtime filter.
	Runtime string
	// Endpoint category filter.
	Endpoint string
	// Comma-separated action filter.
	Actions []string
	// Comma-separated status class filter.
	Status []string
	// Minimum HTTP/status code filter.
	StatusMin *int
	// Maximum HTTP/status code filter.
	StatusMax *int
	// Sort column.
	Sort string
	// Sort direction.
	Dir string
}

// ListRuns calls GET /v1/runs.
//
// Deprecated: use `GET /v1/events`, which lists every action across regions.
// Lists pending, running, and finished runs plus fork and sync activity in the
// serving endpoint's region. Runs remain visible after their VM is deleted,
// within the retained history window. Query regional endpoints separately to
// list across regions. Placement query parameters are not supported.
func (c *Client) ListRuns(ctx context.Context, opts ListOrgRunsOptions) (*OrgRunList, error) {
	q := newQuery()
	q.numPtr("since", opts.Since)
	q.numPtr("until", opts.Until)
	q.str("vm", opts.VM)
	q.csv("vms", opts.VMIDs)
	q.str("search", opts.Search)
	q.num("limit", opts.Limit)
	q.num("offset", opts.Offset)
	q.boolPtr("lite", opts.Lite)
	q.str("runtime", opts.Runtime)
	q.str("endpoint", opts.Endpoint)
	q.csv("actions", opts.Actions)
	q.csv("status", opts.Status)
	q.numPtr("status_min", opts.StatusMin)
	q.numPtr("status_max", opts.StatusMax)
	q.str("sort", opts.Sort)
	q.str("dir", opts.Dir)
	var out OrgRunList
	_, err := c.do(ctx, call{
		method: http.MethodGet, base: c.controlURL, path: q.on("/v1/runs"),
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

// AllPools walks every page of ListPools, from opts.Cursor on. It stops
// after the first error.
func (c *Client) AllPools(ctx context.Context, opts ListPoolsOptions) iter.Seq2[Pool, error] {
	return pages(opts.Cursor, func(cursor string) ([]Pool, string, error) {
		next := opts
		next.Cursor = cursor
		page, err := c.ListPools(ctx, next)
		if err != nil {
			return nil, "", err
		}
		return page.Pools, valueOf(page.NextCursor), nil
	})
}

// ListRegions calls GET /v1/regions.
//
// Public placement catalog. Each item supplies the provider, region, regional
// endpoint, and the platforms the placement serves. Every listed placement
// accepts fork, run, and sync requests. Unavailable placements are omitted.
func (c *Client) ListRegions(ctx context.Context) ([]RegionPlacement, error) {
	var out struct {
		Regions []RegionPlacement `json:"regions"`
	}
	_, err := c.do(ctx, call{
		method: http.MethodGet, base: c.controlURL, path: "/v1/regions",
		out: &out,
	})
	return out.Regions, err
}

// ListRunsOptions narrows ListRuns. A zero field is not sent.
type ListRunsOptions struct {
	// Opaque pagination cursor returned by the previous page's `next_cursor`.
	Cursor string
	// Maximum items per page. Service caps may apply.
	Limit int
	// Return only runs in this lifecycle state.
	State string
	// Return runs started at or after this RFC 3339 timestamp.
	StartedAfter string
	// Return runs started at or before this RFC 3339 timestamp.
	StartedBefore string
	// Return runs completed at or after this RFC 3339 timestamp.
	CompletedAfter string
}

// ListRuns calls GET /v1/vms/{id}/runs.
//
// List recorded runs for one VM, with optional lifecycle and time filters.
func (v *VM) ListRuns(ctx context.Context, opts ListRunsOptions) (*RunList, error) {
	q := newQuery()
	q.str("cursor", opts.Cursor)
	q.num("limit", opts.Limit)
	q.str("state", opts.State)
	q.str("started_after", opts.StartedAfter)
	q.str("started_before", opts.StartedBefore)
	q.str("completed_after", opts.CompletedAfter)
	var out RunList
	_, err := v.client.do(ctx, call{
		method: http.MethodGet, base: v.baseURL, path: q.on("/v1/vms/" + segment(v.ID) + "/runs"),
		out: &out,
	})
	return &out, err
}

// AllRuns walks every page of ListRuns, from opts.Cursor on. It stops
// after the first error.
func (v *VM) AllRuns(ctx context.Context, opts ListRunsOptions) iter.Seq2[RunSummary, error] {
	return pages(opts.Cursor, func(cursor string) ([]RunSummary, string, error) {
		next := opts
		next.Cursor = cursor
		page, err := v.ListRuns(ctx, next)
		if err != nil {
			return nil, "", err
		}
		return page.Runs, page.NextCursor, nil
	})
}

// ListSessionsOptions narrows ListSessions. A zero field is not sent.
type ListSessionsOptions struct {
	// Opaque pagination cursor returned by the previous page's `next_cursor`.
	Cursor string
	// Maximum items per page. Service caps may apply.
	Limit int
	// Return only sessions in this lifecycle state.
	State string
}

// ListSessions calls GET /v1/vms/{id}/sessions.
//
// List persistent command sessions for one VM.
func (v *VM) ListSessions(ctx context.Context, opts ListSessionsOptions) (*SessionList, error) {
	q := newQuery()
	q.str("cursor", opts.Cursor)
	q.num("limit", opts.Limit)
	q.str("state", opts.State)
	var out SessionList
	status, err := v.client.do(ctx, call{
		method: http.MethodGet, base: v.baseURL, path: q.on("/v1/vms/" + segment(v.ID) + "/sessions"),
		out: &out,
	})
	if status == http.StatusNotFound {
		return &SessionList{}, nil
	}
	return &out, err
}

// AllSessions walks every page of ListSessions, from opts.Cursor on. It stops
// after the first error.
func (v *VM) AllSessions(ctx context.Context, opts ListSessionsOptions) iter.Seq2[Session, error] {
	return pages(opts.Cursor, func(cursor string) ([]Session, string, error) {
		next := opts
		next.Cursor = cursor
		page, err := v.ListSessions(ctx, next)
		if err != nil {
			return nil, "", err
		}
		return page.Sessions, page.NextCursor, nil
	})
}

// ListVMsOptions narrows listVMs. A zero field is not sent.
type ListVMsOptions struct {
	// Opaque pagination cursor returned by the previous page's `next_cursor`.
	Cursor string
	// Maximum items per page. Service caps may apply.
	Limit int
	// Narrow to a customer-facing service region (e.g. `us-west`). When omitted,
	// the response aggregates across every configured service region.
	Region string
	// Narrow results to a provider.
	Provider string
	// List public VMs owned by this organization. Use `ArkerHQ` with `public=true`
	// for the public template catalog.
	OrgID string
	// Filter by public visibility. Use with `org_id=ArkerHQ` to list the public
	// template catalog.
	Public *bool
	// Filter by VM lifecycle state.
	State string
	// Match a concrete VM platform ID exactly. A public template matches when any
	// compatible_platforms entry has this ID.
	Platform string
	// Include VMs created at or after this RFC 3339 timestamp. An explicit UTC
	// offset is required.
	CreatedAfter string
	// Include VMs created before this RFC 3339 timestamp. An explicit UTC offset is
	// required.
	CreatedBefore string
	// Filter the caller organization’s VMs by pool membership.
	PoolID string
	// Match VMs whose metadata holds each given key with exactly that value, as
	// `metadata[team]=infra&metadata[env]=prod`.
	Metadata map[string]string
}

// listVMs calls GET /v1/vms.
//
// List VMs visible to the authenticated caller, optionally filtered by region,
// provider, owner, visibility, lifecycle state, platform, creation time, or
// metadata. All filters compose with AND semantics.
func (c *Client) listVMs(ctx context.Context, opts ListVMsOptions) (*vmPage, error) {
	q := newQuery()
	q.str("cursor", opts.Cursor)
	q.num("limit", opts.Limit)
	q.str("region", opts.Region)
	q.str("provider", opts.Provider)
	q.str("org_id", opts.OrgID)
	q.boolPtr("public", opts.Public)
	q.str("state", opts.State)
	q.str("platform", opts.Platform)
	q.str("created_after", opts.CreatedAfter)
	q.str("created_before", opts.CreatedBefore)
	q.str("pool_id", opts.PoolID)
	q.fields("metadata", opts.Metadata)
	var out vmPage
	_, err := c.do(ctx, call{
		method: http.MethodGet, base: c.controlURL, path: q.on("/v1/vms"),
		out: &out,
	})
	return &out, err
}

// UpdateSession calls PATCH /v1/vms/{id}/sessions/{sid}.
//
// Resize the session's PTY (cols/rows). A resize applies at once to the
// session's open terminal, attached or detached, and is the size the next
// attach opens at. REST equivalent of the WebSocket {"type":"resize"} control
// frame - usable from any client, attached or not.
func (v *VM) UpdateSession(ctx context.Context, sessionID string, req UpdateSessionRequest) error {
	_, err := v.client.do(ctx, call{
		method: http.MethodPatch, base: v.baseURL, path: "/v1/vms/" + segment(v.ID) + "/sessions/" + segment(sessionID),
		body: req,
	})
	return err
}

// patchVM calls PATCH /v1/vms/{id}.
//
// Update a VM's resources, SSH keys, network policy, or metadata, or make it
// immutable.
func (v *VM) patchVM(ctx context.Context, req UpdateRequest) (*VMInfo, error) {
	var out VMInfo
	_, err := v.client.do(ctx, call{
		method: http.MethodPatch, base: v.baseURL, path: "/v1/vms/" + segment(v.ID),
		body: req,
		out:  &out,
	})
	return &out, err
}

// SetPolicies calls PUT /v1/vms/{id}/policies.
//
// Deprecated: use `policies` on `PATCH /v1/vms/{id}`, which changes rules by id
// without resending the others. Replaces the network rules of a mutable VM
// owned by the authenticated caller and applies them to the running VM.
// Schedule rules are kept, and so are secrets the request does not name. Rules
// in the ordered list get ids `rule-0`, `rule-1`, ..., skipping any id a kept
// rule has, and priorities that keep their order. Public base VMs are
// immutable.
func (v *VM) SetPolicies(ctx context.Context, req PolicyDoc) (*PolicyDoc, error) {
	var out PolicyDoc
	_, err := v.client.do(ctx, call{
		method: http.MethodPut, base: v.baseURL, path: "/v1/vms/" + segment(v.ID) + "/policies",
		body: req,
		out:  &out,
	})
	return &out, err
}

// Restart calls POST /v1/vms/{id}/restart.
//
// Restart a VM from its disk. Running commands are cancelled, and anything held
// only in memory is lost. Sessions keep their working directory and exported
// environment variables. Returns once the VM is ready.
func (v *VM) Restart(ctx context.Context) error {
	_, err := v.client.do(ctx, call{
		method: http.MethodPost, base: v.baseURL, path: "/v1/vms/" + segment(v.ID) + "/restart",
	})
	return err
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

// Whoami calls GET /v1/whoami.
//
// Returns the organization associated with the authenticated API key or
// session.
func (c *Client) Whoami(ctx context.Context) (*Whoami, error) {
	var out Whoami
	_, err := c.do(ctx, call{
		method: http.MethodGet, base: c.controlURL, path: "/v1/whoami",
		out: &out,
	})
	return &out, err
}
