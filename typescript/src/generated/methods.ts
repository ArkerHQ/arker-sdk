// Generated from openapi.json by scripts/generate-openapi. Do not edit.
import type { VM, VmList } from "../index.js";
import type { components, operations } from "./api-types.js";

type Schemas = components["schemas"];
type Query<Name extends keyof operations> = NonNullable<operations[Name]["parameters"]["query"]>;

export interface CallOptions {
  query?: Record<string, unknown>;
  body?: unknown;
  /** Sent to the control plane, not to the client's region. */
  control?: boolean;
}

const segment = encodeURIComponent;

interface PageOptions {
  cursor?: string | null;
  limit?: number | null;
}

async function* pages<Options extends PageOptions, Page extends { next_cursor?: string | null }, Row>(
  opts: Options, fetch: (opts: Options | PageOptions) => Promise<Page>, rows: (page: Page) => Row[],
  queryInCursor = false,
): AsyncGenerator<Row, void, undefined> {
  let next: Options | PageOptions = opts;
  while (true) {
    const page = await fetch(next);
    yield* rows(page);
    const cursor = page.next_cursor;
    if (!cursor || cursor === next.cursor) return;
    // A cursor can hold the query it continues, and is then sent without it.
    next = queryInCursor ? { limit: opts.limit, cursor } : { ...opts, cursor };
  }
}

export interface GetVmMetricsOptions {
  /** Window start, within the last 30 days. Defaults to an hour before `started_at_lt`. */
  startedAtGte?: Query<"getVmMetrics">["started_at_gte"];
  /** Window end. Defaults to now, or to `started_at_gte` when that is later, which gives an empty window. */
  startedAtLt?: Query<"getVmMetrics">["started_at_lt"];
  /** Bucket width in seconds. */
  step?: Query<"getVmMetrics">["step"];
}

export interface ListEventsOptions {
  /** Text to match. */
  search?: Query<"listEvents">["search"];
  /** Only events of this category. */
  category?: Query<"listEvents">["category"];
  /** Only these actions. Repeat for more values (`actions=vm_run&actions=vm_fork`). */
  actions?: Query<"listEvents">["actions"];
  /** Only these states. Repeat for more values. */
  states?: Query<"listEvents">["states"];
  /** Only these regions. Repeat for more values. */
  regions?: Query<"listEvents">["regions"];
  /** Only these VMs. Repeat for more values. */
  vmIds?: Query<"listEvents">["vm_ids"];
  /** Members by email or `me`, keys by id. Repeat for more values. */
  actors?: Query<"listEvents">["actors"];
  /** Only events by these kinds of actor. Repeat for more values. */
  actorTypes?: Query<"listEvents">["actor_types"];
  /** Only these requests. Repeat for more values. */
  requestIds?: Query<"listEvents">["request_ids"];
  /** Only these error codes. Repeat for more values. */
  errorCodes?: Query<"listEvents">["error_codes"];
  /** Only runs that exited with this code. */
  exitCode?: Query<"listEvents">["exit_code"];
  /** `requested_at` at or after this. */
  requestedAtGte?: Query<"listEvents">["requested_at_gte"];
  /** `requested_at` before this. */
  requestedAtLt?: Query<"listEvents">["requested_at_lt"];
  /** `started_at` at or after this. */
  startedAtGte?: Query<"listEvents">["started_at_gte"];
  /** `started_at` before this. */
  startedAtLt?: Query<"listEvents">["started_at_lt"];
  /** `ended_at` at or after this. */
  endedAtGte?: Query<"listEvents">["ended_at_gte"];
  /** `ended_at` before this. */
  endedAtLt?: Query<"listEvents">["ended_at_lt"];
  /** `duration_ms` at or after this. */
  durationMsGte?: Query<"listEvents">["duration_ms_gte"];
  /** `duration_ms` before this. */
  durationMsLt?: Query<"listEvents">["duration_ms_lt"];
  /** Sort field. */
  orderBy?: Query<"listEvents">["order_by"];
  /** Sort direction. */
  order?: Query<"listEvents">["order"];
  /** Events per page. */
  limit?: Query<"listEvents">["limit"];
  /** The previous page's `next_cursor`; send it with only `limit`. */
  cursor?: Query<"listEvents">["cursor"];
}

export interface ListFilesystemsOptions {
  /** Opaque pagination cursor returned by the previous page's `next_cursor`. */
  cursor?: Query<"listFilesystems">["cursor"];
  /** Maximum items per page. Service caps may apply. */
  limit?: Query<"listFilesystems">["limit"];
  /** Return only filesystems whose names begin with this value. */
  namePrefix?: Query<"listFilesystems">["name_prefix"];
}

export interface ListMountsOptions {
  /** Opaque pagination cursor returned by the previous page's `next_cursor`. */
  cursor?: Query<"listMounts">["cursor"];
  /** Maximum items per page. Service caps may apply. */
  limit?: Query<"listMounts">["limit"];
  /** Return only mounts for this filesystem. */
  filesystemId?: Query<"listMounts">["filesystem_id"];
}

export interface ListOrgRunsOptions {
  /** Unix epoch seconds; include runs at or after this time. */
  since?: Query<"listOrgRuns">["since"];
  /** Unix epoch seconds; include runs before this time. */
  until?: Query<"listOrgRuns">["until"];
  /** Single VM ID filter. */
  vm?: Query<"listOrgRuns">["vm"];
  /** Comma-separated VM ID filter. */
  vmIds?: string[];
  /** Free-text search across run metadata. */
  search?: Query<"listOrgRuns">["search"];
  /** Maximum number of rows to return. The maximum is 200 normally and 20,000 when `lite=true`. */
  limit?: Query<"listOrgRuns">["limit"];
  /** Number of rows to skip. */
  offset?: Query<"listOrgRuns">["offset"];
  /** When true, omit large input and output previews where supported. */
  lite?: Query<"listOrgRuns">["lite"];
  /** Runtime filter. */
  runtime?: Query<"listOrgRuns">["runtime"];
  /** Endpoint category filter. */
  endpoint?: Query<"listOrgRuns">["endpoint"];
  /** Comma-separated action filter. */
  actions?: string[];
  /** Comma-separated status class filter. */
  status?: string[];
  /** Minimum HTTP/status code filter. */
  statusMin?: Query<"listOrgRuns">["status_min"];
  /** Maximum HTTP/status code filter. */
  statusMax?: Query<"listOrgRuns">["status_max"];
  /** Sort column. */
  sort?: Query<"listOrgRuns">["sort"];
  /** Sort direction. */
  dir?: Query<"listOrgRuns">["dir"];
}

export interface ListPoolsOptions {
  /** Opaque pagination cursor returned by the previous page's `next_cursor`. */
  cursor?: Query<"listPools">["cursor"];
  /** Maximum pools per page. */
  limit?: Query<"listPools">["limit"];
}

export interface ListRunsOptions {
  /** Opaque pagination cursor returned by the previous page's `next_cursor`. */
  cursor?: Query<"listRuns">["cursor"];
  /** Maximum items per page. Service caps may apply. */
  limit?: Query<"listRuns">["limit"];
  /** Return only runs in this lifecycle state. */
  state?: Query<"listRuns">["state"];
  /** Return runs started at or after this RFC 3339 timestamp. */
  startedAfter?: Query<"listRuns">["started_after"];
  /** Return runs started at or before this RFC 3339 timestamp. */
  startedBefore?: Query<"listRuns">["started_before"];
  /** Return runs completed at or after this RFC 3339 timestamp. */
  completedAfter?: Query<"listRuns">["completed_after"];
}

export interface ListSessionsOptions {
  /** Opaque pagination cursor returned by the previous page's `next_cursor`. */
  cursor?: Query<"listSessions">["cursor"];
  /** Maximum items per page. Service caps may apply. */
  limit?: Query<"listSessions">["limit"];
  /** Return only sessions in this lifecycle state. */
  state?: Query<"listSessions">["state"];
}

export interface ListVmsOptions {
  /** Opaque pagination cursor returned by the previous page's `next_cursor`. */
  cursor?: Query<"listVms">["cursor"];
  /** Maximum items per page. Service caps may apply. */
  limit?: Query<"listVms">["limit"];
  /**
   * Narrow to a customer-facing service region (e.g. `us-west`). When omitted, the response aggregates
   * across every configured service region.
   */
  region?: Query<"listVms">["region"];
  /** Narrow results to a provider. */
  provider?: Query<"listVms">["provider"];
  /**
   * List public VMs owned by this organization. Use `ArkerHQ` with `public=true` for the public template
   * catalog.
   */
  orgId?: Query<"listVms">["org_id"];
  /** Filter by public visibility. Use with `org_id=ArkerHQ` to list the public template catalog. */
  public?: Query<"listVms">["public"];
  /** Filter by VM lifecycle state. */
  state?: Query<"listVms">["state"];
  /**
   * Match a concrete VM platform ID exactly. A public template matches when any compatible_platforms
   * entry has this ID.
   */
  platform?: Query<"listVms">["platform"];
  /** Include VMs created at or after this RFC 3339 timestamp. An explicit UTC offset is required. */
  createdAfter?: Query<"listVms">["created_after"];
  /** Include VMs created before this RFC 3339 timestamp. An explicit UTC offset is required. */
  createdBefore?: Query<"listVms">["created_before"];
  /** Filter the caller organization’s VMs by pool membership. */
  poolId?: Query<"listVms">["pool_id"];
  /**
   * Match VMs whose metadata holds each given key with exactly that value, as
   * `metadata[team]=infra&metadata[env]=prod`.
   */
  metadata?: Query<"listVms">["metadata"];
}


export abstract class ClientMethods {
  /** @internal */
  abstract _call<T>(method: string, path: string, options?: CallOptions): Promise<T>;
  /** @internal */
  abstract _vmList(page: Schemas["ListVmsResponse"]): VmList;

  /**
   * Create an API key, optionally limited to VMs or one pool. The key has its creator's role and is
   * returned only once. A key limited to a pool manages that pool's keys only; a key limited to VMs
   * manages none.
   */
  async createApiKey(request: Schemas["CreateApiKeyRequest"] = {}): Promise<Schemas["CreatedApiKey"]> {
    return this._call("POST", `/v1/api-keys`, { body: request, control: true });
  }

  /** Create a shared filesystem owned by the authenticated caller's organization. */
  async createFilesystem(request: Schemas["FilesystemCreateRequest"]): Promise<Schemas["Filesystem"]> {
    return this._call("POST", `/v1/filesystems`, { body: request });
  }

  /**
   * Create a pool accessible through the regional endpoint used to invoke this operation. A `managed`
   * pool starts `running`; a `byoc` or `self_hosted` pool starts `creating`. Requires an admin API key
   * not limited to a VM or pool. Returns 404 when pools are not enabled for the organization.
   * `self_hosted` pools may be unavailable to the organization or in the region, and creating one then
   * returns 422 `unsupported_operation`. Returns 429 `quota_exceeded` when the organization already has
   * as many pools in the region as its `pools` quota allows, or when a `managed` pool would take the
   * organization's `managed` pools in the region past its `vcpus`, `ram_mib` or `disk_mib` quota.
   */
  async createPool(request: Schemas["CreatePoolRequest"]): Promise<Schemas["Pool"]> {
    return this._call("POST", `/v1/pools`, { body: request });
  }

  /** Delete a shared filesystem after all VM mounts have been removed. */
  async deleteFilesystem(filesystemId: string): Promise<Schemas["DeleteFilesystemResponse"]> {
    return this._call("DELETE", `/v1/filesystems/${segment(filesystemId)}`);
  }

  /**
   * Do NOT invoke this unless you're sure you want to completely delete the pool. Resize to zero in most
   * cases, e.g. to end Arker billing. The pool turns `deleting`, its workers are told to leave, every VM
   * in it is deleted, and its API keys are revoked once it is gone. Refused during a commitment.
   * Deleting a pool that is already deleting answers the same way. Requires an admin API key with access
   * to the pool. Returns 404 when pools are not enabled for the organization.
   */
  async deletePool(poolId: string): Promise<Schemas["Pool"]> {
    return this._call("DELETE", `/v1/pools/${segment(poolId)}`);
  }

  /** Return one shared filesystem visible to the authenticated caller. */
  async getFilesystem(filesystemId: string): Promise<Schemas["Filesystem"]> {
    return this._call("GET", `/v1/filesystems/${segment(filesystemId)}`);
  }

  /**
   * Return one of the organization's pools, including while it is `deleting`. Returns 404 when pools are
   * not enabled for the organization.
   */
  async getPool(poolId: string): Promise<Schemas["Pool"]> {
    return this._call("GET", `/v1/pools/${segment(poolId)}`);
  }

  /** Public health and readiness probe. Returns service status and server time. */
  async health(): Promise<Schemas["HealthResponse"]> {
    return this._call("GET", `/v1/health`);
  }

  /**
   * List the organization's unrevoked API keys, newest first. A key limited to a pool manages that
   * pool's keys only; a key limited to VMs manages none.
   */
  async listApiKeys(): Promise<Schemas["ListApiKeysResponse"]> {
    return this._call("GET", `/v1/api-keys`, { control: true });
  }

  /** A complete record of compute and administrative operations. */
  async listEvents(opts: ListEventsOptions = {}): Promise<Schemas["ListEventsResponse"]> {
    return this._call("GET", `/v1/events`, { query: { search: opts.search, category: opts.category, actions: opts.actions, states: opts.states, regions: opts.regions, vm_ids: opts.vmIds, actors: opts.actors, actor_types: opts.actorTypes, request_ids: opts.requestIds, error_codes: opts.errorCodes, exit_code: opts.exitCode, requested_at_gte: opts.requestedAtGte, requested_at_lt: opts.requestedAtLt, started_at_gte: opts.startedAtGte, started_at_lt: opts.startedAtLt, ended_at_gte: opts.endedAtGte, ended_at_lt: opts.endedAtLt, duration_ms_gte: opts.durationMsGte, duration_ms_lt: opts.durationMsLt, order_by: opts.orderBy, order: opts.order, limit: opts.limit, cursor: opts.cursor }, control: true });
  }

  /** Walk every page of the listing above, from `cursor` on. */
  allEvents(opts: ListEventsOptions = {}): AsyncGenerator<Schemas["Event"], void, undefined> {
    return pages(opts, (page) => this.listEvents(page), (page) => page.events, true);
  }

  /** List shared filesystems visible to the authenticated caller. */
  async listFilesystems(opts: ListFilesystemsOptions = {}): Promise<Schemas["ListFilesystemsResponse"]> {
    return this._call("GET", `/v1/filesystems`, { query: { cursor: opts.cursor, limit: opts.limit, name_prefix: opts.namePrefix } });
  }

  /** Walk every page of the listing above, from `cursor` on. */
  allFilesystems(opts: ListFilesystemsOptions = {}): AsyncGenerator<Schemas["Filesystem"], void, undefined> {
    return pages(opts, (page) => this.listFilesystems(page), (page) => page.filesystems);
  }

  /**
   * Deprecated: use `GET /v1/events`, which lists every action across regions. Lists pending, running,
   * and finished runs plus fork and sync activity in the serving endpoint's region. Runs remain visible
   * after their VM is deleted, within the retained history window. Query regional endpoints separately
   * to list across regions. Placement query parameters are not supported.
   */
  async listRuns(opts: ListOrgRunsOptions = {}): Promise<Schemas["ListOrgRunsResponse"]> {
    return this._call("GET", `/v1/runs`, { query: { since: opts.since, until: opts.until, vm: opts.vm, vms: opts.vmIds?.join(",") || undefined, search: opts.search, limit: opts.limit, offset: opts.offset, lite: opts.lite, runtime: opts.runtime, endpoint: opts.endpoint, actions: opts.actions?.join(",") || undefined, status: opts.status?.join(",") || undefined, status_min: opts.statusMin, status_max: opts.statusMax, sort: opts.sort, dir: opts.dir }, control: true });
  }

  /**
   * List the workers of a `byoc` or `self_hosted` pool. Unsupported on a `managed` pool. Returns 404
   * when pools are not enabled for the organization.
   */
  async listPoolWorkers(poolId: string): Promise<Schemas["ListPoolWorkersResponse"]> {
    return this._call("GET", `/v1/pools/${segment(poolId)}/workers`);
  }

  /**
   * List the organization's pools in this region, newest first; at https://arker.ai/api without a
   * `region` query parameter, in every region. A key limited to a pool lists that pool only. A pool
   * being deleted is listed until it is gone. Returns 404 when pools are not enabled for the
   * organization.
   */
  async listPools(opts: ListPoolsOptions = {}): Promise<Schemas["ListPoolsResponse"]> {
    return this._call("GET", `/v1/pools`, { query: { cursor: opts.cursor, limit: opts.limit }, control: true });
  }

  /** Walk every page of the listing above, from `cursor` on. */
  allPools(opts: ListPoolsOptions = {}): AsyncGenerator<Schemas["Pool"], void, undefined> {
    return pages(opts, (page) => this.listPools(page), (page) => page.pools);
  }

  /**
   * Public placement catalog. Each item supplies the provider, region, regional endpoint, and the
   * platforms the placement serves. Every listed placement accepts fork, run, and sync requests.
   * Unavailable placements are omitted.
   */
  async listRegions(): Promise<Schemas["ListRegionsResponse"]> {
    return this._call("GET", `/v1/regions`, { control: true });
  }

  /**
   * List VMs visible to the authenticated caller, optionally filtered by region, provider, owner,
   * visibility, lifecycle state, platform, creation time, or metadata. All filters compose with AND
   * semantics.
   */
  async listVms(opts: ListVmsOptions = {}): Promise<VmList> {
    return this._vmList(await this._call("GET", `/v1/vms`, { query: { cursor: opts.cursor, limit: opts.limit, region: opts.region, provider: opts.provider, org_id: opts.orgId, public: opts.public, state: opts.state, platform: opts.platform, created_after: opts.createdAfter, created_before: opts.createdBefore, pool_id: opts.poolId, metadata: opts.metadata }, control: true }));
  }

  /** Walk every page of the listing above, from `cursor` on. */
  allVms(opts: ListVmsOptions = {}): AsyncGenerator<VM, void, undefined> {
    return pages(opts, (page) => this.listVms(page), (page) => page.vms);
  }

  /**
   * Requires an organization administrator with an unrestricted credential. For self-hosted pools,
   * revoke_all_pool_keys must be true. This withdraws shared credentials for all workers in the pool and
   * interrupts peers until they have new keys. For BYOC, set it to false to retire only this host.
   * Previously issued storage grants can remain valid after the response.
   */
  async retirePoolWorker(poolId: string, workerId: string, options: {
    revokeAllPoolKeys: Schemas["RetirePoolWorkerRequest"]["revoke_all_pool_keys"];
  }): Promise<Schemas["RetirePoolWorkerResponse"]> {
    return this._call("POST", `/v1/pools/${segment(poolId)}/workers/${segment(workerId)}/retire`, { body: { revoke_all_pool_keys: options.revokeAllPoolKeys } });
  }

  /**
   * Revoke an API key; requests with it are refused from then on. A key limited to a pool manages that
   * pool's keys only; a key limited to VMs manages none.
   */
  async revokeApiKey(apiKeyId: string): Promise<void> {
    return this._call("DELETE", `/v1/api-keys/${segment(apiKeyId)}`, { control: true });
  }

  /**
   * Rename or resize a pool; commitments may be unavailable. Requires an admin API key with access to
   * the pool. Returns 404 when pools are not enabled for the organization. Growing a `managed` pool
   * returns 429 `quota_exceeded` when the organization's `managed` pools in the region would reserve
   * more than its `vcpus`, `ram_mib` or `disk_mib` quota.
   */
  async updatePool(poolId: string, request: Schemas["UpdatePoolRequest"]): Promise<Schemas["Pool"]> {
    return this._call("PATCH", `/v1/pools/${segment(poolId)}`, { body: request });
  }

  /** Returns the organization associated with the authenticated API key or session. */
  async whoami(): Promise<Schemas["WhoamiResponse"]> {
    return this._call("GET", `/v1/whoami`, { control: true });
  }

}

export abstract class VmMethods {
  abstract readonly id: string;
  /** @internal */
  abstract _call<T>(method: string, path: string, options?: CallOptions): Promise<T>;

  /** Request cancellation of an in-flight run. */
  async cancelRun(runId: string): Promise<Schemas["CancelRunResponse"]> {
    return this._call("DELETE", `/v1/vms/${segment(this.id)}/runs/${segment(runId)}`);
  }

  /**
   * Mount an existing filesystem into this VM at `path`. Repeating the same filesystem and path returns
   * the existing mount. Returns `ErrorResponse` code `conflict` if another filesystem occupies the path
   * or this filesystem is mounted at another path on the VM.
   */
  async createMount(request: {
    filesystemId: Schemas["MountCreateRequest"]["filesystem_id"];
    path?: Schemas["MountCreateRequest"]["path"];
  }): Promise<Schemas["Mount"]> {
    return this._call("POST", `/v1/vms/${segment(this.id)}/mounts`, { body: { filesystem_id: request.filesystemId, path: request.path } });
  }

  /** Create a persistent command session in a VM. */
  async createSession(request: Schemas["CreateSessionRequest"] = {}): Promise<Schemas["Session"]> {
    return this._call("POST", `/v1/vms/${segment(this.id)}/sessions`, { body: request });
  }

  /** Remove a persistent filesystem mount from a VM. */
  async deleteMount(mountId: string): Promise<Schemas["DeleteMountResponse"]> {
    return this._call("DELETE", `/v1/vms/${segment(this.id)}/mounts/${segment(mountId)}`);
  }

  /**
   * Close and remove a persistent VM session. Every run admitted to the session ends `cancelled`,
   * including queued and backgrounded runs, and everything the session started, detached processes
   * included, is stopped. A request that names the session after the delete begins is refused. If the
   * delete cannot complete it returns 503, and the session stays hidden and refuses new runs until a
   * retried delete finishes it. An id that is not a session of this VM, including one already deleted,
   * returns 404.
   */
  async deleteSession(sessionId: string): Promise<Schemas["DeleteSessionResponse"]> {
    return this._call("DELETE", `/v1/vms/${segment(this.id)}/sessions/${segment(sessionId)}`);
  }

  /** Delete a VM owned by the authenticated caller. */
  async delete(): Promise<Schemas["DeleteVmResponse"]> {
    return this._call("DELETE", `/v1/vms/${segment(this.id)}`);
  }

  /** Return one persistent VM session. */
  async getSession(sessionId: string): Promise<Schemas["Session"]> {
    return this._call("GET", `/v1/vms/${segment(this.id)}/sessions/${segment(sessionId)}`);
  }

  /** Get a VM's key metrics including resource usage. */
  async getMetrics(opts: GetVmMetricsOptions = {}): Promise<Schemas["VmMetrics"]> {
    return this._call("GET", `/v1/vms/${segment(this.id)}/metrics`, { query: { started_at_gte: opts.startedAtGte, started_at_lt: opts.startedAtLt, step: opts.step } });
  }

  /**
   * Deprecated: read `policies` on `GET /v1/vms/{id}`. Returns the VM's network policy together with its
   * derived inbound exposure and enforcement metadata. The base application hostname is nullable; non-
   * default ports use `<vm>-<port>.<provider>-<region>.arker.app`.
   */
  async getPolicies(): Promise<Schemas["PolicyDoc"]> {
    return this._call("GET", `/v1/vms/${segment(this.id)}/policies`);
  }

  /** List persistent filesystem mounts for one VM, optionally filtered by filesystem. */
  async listMounts(opts: ListMountsOptions = {}): Promise<Schemas["ListMountsResponse"]> {
    return this._call("GET", `/v1/vms/${segment(this.id)}/mounts`, { query: { cursor: opts.cursor, limit: opts.limit, filesystem_id: opts.filesystemId } });
  }

  /** Walk every page of the listing above, from `cursor` on. */
  allMounts(opts: ListMountsOptions = {}): AsyncGenerator<Schemas["Mount"], void, undefined> {
    return pages(opts, (page) => this.listMounts(page), (page) => page.mounts);
  }

  /** List recorded runs for one VM, with optional lifecycle and time filters. */
  async listRuns(opts: ListRunsOptions = {}): Promise<Schemas["ListRunsResponse"]> {
    return this._call("GET", `/v1/vms/${segment(this.id)}/runs`, { query: { cursor: opts.cursor, limit: opts.limit, state: opts.state, started_after: opts.startedAfter, started_before: opts.startedBefore, completed_after: opts.completedAfter } });
  }

  /** Walk every page of the listing above, from `cursor` on. */
  allRuns(opts: ListRunsOptions = {}): AsyncGenerator<Schemas["RunSummary"], void, undefined> {
    return pages(opts, (page) => this.listRuns(page), (page) => page.runs);
  }

  /** List persistent command sessions for one VM. */
  async listSessions(opts: ListSessionsOptions = {}): Promise<Schemas["ListSessionsResponse"]> {
    return this._call("GET", `/v1/vms/${segment(this.id)}/sessions`, { query: { cursor: opts.cursor, limit: opts.limit, state: opts.state } });
  }

  /** Walk every page of the listing above, from `cursor` on. */
  allSessions(opts: ListSessionsOptions = {}): AsyncGenerator<Schemas["Session"], void, undefined> {
    return pages(opts, (page) => this.listSessions(page), (page) => page.sessions);
  }

  /**
   * Resize the session's PTY (cols/rows). A resize applies at once to the session's open terminal,
   * attached or detached, and is the size the next attach opens at. REST equivalent of the WebSocket
   * {"type":"resize"} control frame - usable from any client, attached or not.
   */
  async updateSession(sessionId: string, update: {
    cols?: Schemas["PatchSessionRequest"]["cols"];
    rows?: Schemas["PatchSessionRequest"]["rows"];
    timeoutSecs?: Schemas["PatchSessionRequest"]["timeout_secs"];
  }): Promise<Schemas["PatchSessionResponse"]> {
    return this._call("PATCH", `/v1/vms/${segment(this.id)}/sessions/${segment(sessionId)}`, { body: { cols: update.cols, rows: update.rows, timeout_secs: update.timeoutSecs } });
  }

  /**
   * Deprecated: use `policies` on `PATCH /v1/vms/{id}`, which changes rules by id without resending the
   * others. Replaces the network rules of a mutable VM owned by the authenticated caller and applies
   * them to the running VM. Schedule rules are kept, and so are secrets the request does not name. Rules
   * in the ordered list get ids `rule-0`, `rule-1`, ..., skipping any id a kept rule has, and priorities
   * that keep their order. Public base VMs are immutable.
   */
  async setPolicies(doc: Schemas["PolicyWriteRequest"]): Promise<Schemas["PolicyDoc"]> {
    return this._call("PUT", `/v1/vms/${segment(this.id)}/policies`, { body: doc });
  }

  /**
   * Restart a VM from its disk. Running commands are cancelled, and anything held only in memory is
   * lost. Sessions keep their working directory and exported environment variables. Returns once the VM
   * is ready.
   */
  async restart(): Promise<void> {
    return this._call("POST", `/v1/vms/${segment(this.id)}/restart`);
  }

}
