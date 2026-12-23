import { version as SDK_VERSION } from "../package.json";
import { validateHttpError, validateFileError } from "./generated/error-validators.js";
/**
 * Arker TypeScript SDK.
 *
 * A small wrapper around the VM API. Configure a region for the standard
 * Arker endpoints, or pass baseUrl directly for a custom endpoint.
 */

import { RUN_POLL_MARGIN_MS, runPollBudgetMs } from "./internal/run-poll.js";
import { trimSlashes, trimTrailingSlashes } from "./internal/slashes.js";
import type { components, operations } from "./generated/api-types.js";

type ApiSchema<Name extends keyof components["schemas"]> = components["schemas"][Name];
type ApiQuery<Name extends keyof operations> = NonNullable<
  operations[Name]["parameters"]["query"]
>;

export const CHUNK_SIZE = 4 * 1024 * 1024;
/**
 * Chunks in flight at once for a file uploaded on its own. Uploads share an HTTP/2 session, and Bun
 * fails requests when too much is queued on it, which happens with 8.
 */
const UPLOAD_CONCURRENCY = 4;
let uploadsInProgress = 0;

export const STREAM_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Below this size, sampling costs more than it saves. Larger inputs are sampled
 * before choosing `tar` or `tar.gz`.
 */
const COMPRESSION_SAMPLE_MIN_BYTES = 256 * 1024;

/**
 * How many files to hash at once in `syncDir`. Bounds open file descriptors
 * while still overlapping I/O; the CPU side is serial in Node regardless.
 */
const HASH_CONCURRENCY = 8;

/** Ratio below which gzip is judged worth its extraction cost. */
const COMPRESSION_WORTH_IT_RATIO = 0.9;

/** Bump to invalidate every persisted stat cache after a format change. */
const STAT_CACHE_VERSION = 1;

/**
 * Anything modified within this window of the cache being written is re-hashed
 * rather than trusted.
 *
 * Timestamps do not have infinite resolution: FAT/exFAT stores mtime to 2
 * SECONDS. Without a margin, a file edited shortly after we hashed it can land
 * in the same timestamp bucket as the cache write and look unchanged forever.
 * Git calls these entries "racily clean" and re-hashes them; this is the same
 * defence, sized for the coarsest filesystem we might land on.
 */
const STAT_CACHE_RACE_MARGIN_NS = 2_000_000_000n;

/**
 * Stat signature used to detect changes without reading file contents.
 *
 * Deliberately wider than (size, mtime), which is forgeable: `cp -p`, `tar -x`,
 * `rsync --times` and `touch -r` all restore mtime, so a same-size edit could
 * look untouched. `ctime` moves on any inode change and cannot be set from
 * userland; `ino`/`dev` catch a path being replaced by a different file.
 *
 * Every field must match before a cached hash is trusted, which makes the extra
 * fields fail-safe: one that is meaningless on some platform (Windows reports
 * creation time as ctime; `ino` can be 0) simply stays constant and contributes
 * nothing, and one that changes spuriously (overlayfs copy-up rewrites `ino`)
 * only costs a re-hash. Neither can produce a missed upload.
 */
interface StatSignature {
  size: number;
  mtimeNs: string;
  ctimeNs: string;
  ino: string;
  dev: string;
  mode: number;
}

function statSignaturesMatch(a: StatSignature, b: StatSignature): boolean {
  return a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
    && a.ino === b.ino && a.dev === b.dev && a.mode === b.mode;
}

interface StatCacheFile {
  version: number;
  writtenNs: string;
  entries: Record<string, StatSignature & { hash: string }>;
}

/**
 * Pull the `{error:{code,message}}` envelope off a failed response.
 * Shared so every transfer path reports failures identically.
 */
/**
 * Where the persisted stat cache lives. Honours XDG on Linux and the platform
 * conventions elsewhere.
 */
async function statCachePath(localRoot: string, remoteRoot: string): Promise<string> {
  const os = await import("node:os");
  const nodePath = await import("node:path");
  const { createHash } = await import("node:crypto");
  const base =
    process.env.ARKER_CACHE_DIR ??
    (process.platform === "darwin"
      ? nodePath.join(os.homedir(), "Library", "Caches")
      : process.platform === "win32"
        ? (process.env.LOCALAPPDATA ?? nodePath.join(os.homedir(), "AppData", "Local"))
        : (process.env.XDG_CACHE_HOME ?? nodePath.join(os.homedir(), ".cache")));
  const key = createHash("sha256").update(`${localRoot}\0${remoteRoot}`).digest("hex").slice(0, 32);
  return nodePath.join(base, "arker", "syncdir", `${key}.json`);
}

/**
 * Load the persisted signatures, dropping any that fall inside the racily-clean
 * window. A cache is an accelerator and must never be able to fail a sync, so
 * every failure here (missing, unreadable, corrupt, wrong version) yields an
 * empty map rather than throwing.
 */
async function loadStatCache(file: string): Promise<Map<string, StatSignature & { hash: string }>> {
  const out = new Map<string, StatSignature & { hash: string }>();
  try {
    const fsp = (await import("node:fs")).promises;
    const parsed = JSON.parse(await fsp.readFile(file, "utf8")) as StatCacheFile;
    if (parsed?.version !== STAT_CACHE_VERSION || !parsed.entries) return out;
    const writtenNs = BigInt(parsed.writtenNs);
    for (const [rel, entry] of Object.entries(parsed.entries)) {
      if (BigInt(entry.mtimeNs) >= writtenNs - STAT_CACHE_RACE_MARGIN_NS) continue;
      out.set(rel, entry);
    }
  } catch {
    // No cache, unreadable, or a format we don't recognise: start cold.
  }
  return out;
}

/** Persist via temp+rename so a concurrent reader never sees a half-written file. */
async function saveStatCache(
  file: string,
  entries: Map<string, StatSignature & { hash: string }>,
): Promise<void> {
  try {
    const fsp = (await import("node:fs")).promises;
    const nodePath = await import("node:path");
    await fsp.mkdir(nodePath.dirname(file), { recursive: true });
    const payload: StatCacheFile = {
      version: STAT_CACHE_VERSION,
      // Wall clock, to be comparable with stat's mtimeNs (ns since epoch).
      writtenNs: String(BigInt(Date.now()) * 1_000_000n),
      entries: Object.fromEntries(entries),
    };
    const tmp = `${file}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(payload));
    await fsp.rename(tmp, file);
  } catch {
    // Read-only home, no disk, sandboxed CI: caching is best-effort by design.
  }
}

/** Org id for callers that explicitly select an Arker-owned public source. */
export const ARKER_ORG_ID = "ArkerHQ";

const DEFAULT_RETRY_ATTEMPTS = 4;
const DEFAULT_RETRY_BASE_DELAY_MS = 200;
const DEFAULT_RETRY_MAX_DELAY_MS = 2_000;
const DEFAULT_RETRY_JITTER_MS = 50;
// ── Synchronous run() auto-poll ────────────────────────────────────
// When a run outlives its server-side sync window (`time_to_background`),
// the API hands back a background ack carrying a run_id. For a synchronous
// caller (one that did not ask to background) run() then polls getRun()
// under the hood until the run reaches a terminal state and resolves to the
// completed run - so the caller transparently gets the final result.
const RUN_POLL_INITIAL_MS = 500;
const RUN_POLL_MAX_MS = 3_000;
const RUN_POLL_BACKOFF = 1.5;
// An unbounded wait is not an infinite one. What still ends it is the SERVICE
// becoming unreachable: this many CONSECUTIVE failed status checks. Any
// answered check resets the counter (a run reported as still `running` is a
// successful check), so a long-running command and a transient network blip
// both survive; only a service that has stopped responding throws.
const RUN_POLL_MAX_CONSECUTIVE_FAILURES = 10;
// Terminal run states - RunState ("pending" | "running" | "completed" |
// "failed" | "cancelled") minus the two NON-terminal states, "pending" and
// "running". A run is "pending" while it waits behind an earlier run on the
// same session; a poller must keep polling through it. Anything not in this
// set is treated as non-terminal, so an unknown future state degrades to
// "keep polling" rather than a false completion.
const TERMINAL_RUN_STATES: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"]);
// Longer than the server's longest wait: its 300 s sync window, plus 60 s for a
// VM that is being recovered. A shorter limit would drop a request just before
// its answer.
const REQUEST_TIMEOUT_MS = 360_000;
const MAX_TIMER_MS = 2 ** 31 - 1;
const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export type ComputeProvider = string;
const DEFAULT_CONTROL_BASE_URL = "https://arker.ai/api";
// A browser sets its own User-Agent; only server runtimes name the SDK and its version.
const CLIENT_HEADERS: Readonly<Record<string, string>> =
  typeof process !== "undefined" && process.versions?.node
    ? { "user-agent": `arker-ts/${SDK_VERSION}` }
    : {};

type FetchLike = typeof fetch;
type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
type JsonObject = Record<string, unknown>;

interface BufferValue extends Uint8Array {
  toString(encoding?: string): string;
}

interface BufferConstructorLike {
  from(input: Uint8Array | ArrayBuffer | string, encoding?: string): BufferValue;
}

export interface RetryOptions {
  attempts?: number;
  baseDelayMs?: number;
  /** Caps backoff delays; when set explicitly, also caps a server `retry_after` hint. */
  maxDelayMs?: number;
  jitterMs?: number;
}

/** What every call made through a client or VM handle shares; see {@link Arker.withOptions}. */
export interface CallOptions {
  retry?: RetryOptions | false;
  /** The longest a whole call may take: its requests, its retries, the waits
   * between them, and the polling in `run()`. A call that takes longer throws an
   * ArkerError with code `timeout`. Unset means no limit. */
  callTimeoutMs?: number;
  /** Cancels the calls in progress and refuses new ones. A cancelled call throws
   * an ArkerError with code `cancelled` and the abort reason as its `cause`. */
  signal?: AbortSignal;
}

export interface ArkerOptions extends Omit<CallOptions, "signal"> {
  apiKey?: string;
  /** Region combined with `provider` to build the compute endpoint. */
  region?: string;
  /** Provider for compute calls. */
  provider?: ComputeProvider;
  /** Override the compute base URL.
   * If set, `provider` + `region` are ignored for compute. */
  baseUrl?: string;
  /** Override the control API URL for administrative endpoints like
   * `GET /v1/vms` (cross-provider list)
   * and `/v1/filesystems`. Default `https://arker.ai/api`. */
  controlBaseUrl?: string;
  fetch?: FetchLike;
}

export type RegionDiscoveryOptions = Pick<ArkerOptions, "controlBaseUrl" | "fetch"> & CallOptions;

export interface VmPlacement {
  provider: ComputeProvider;
  region: string;
}

// ── State enums ────────────────────────────────────────────────────
export type VmState = ApiSchema<"VmState">;
export type SessionState = ApiSchema<"SessionState">;
export type RunState = ApiSchema<"RunState">;
export type ErrorCode = ApiSchema<"ErrorCode">;
export type RegionPlacement = ApiSchema<"RegionPlacement">;
export type ListRegionsResponse = ApiSchema<"ListRegionsResponse">;
export type WhoamiResponse = ApiSchema<"WhoamiResponse">;

/** Read the public placement catalog without configuring compute or auth. */
export async function discoverRegions(
  opts: RegionDiscoveryOptions = {},
): Promise<ListRegionsResponse> {
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  if (!fetchImpl) throw new Error("fetch is required in this runtime");
  const controlBaseUrl = normalizeBaseUrl(
    opts.controlBaseUrl ?? env("ARKER_CONTROL_BASE_URL") ?? DEFAULT_CONTROL_BASE_URL,
  );
  return requestJson(
    "GET",
    `${controlBaseUrl}/v1/regions`,
    undefined,
    {},
    fetchImpl,
    opts.fetch === undefined,
    normalizeRetry(opts.retry),
    new Call(checkedTimeout(opts.callTimeoutMs), opts.signal),
  );
}

// ── Core resources ─────────────────────────────────────────────────
export type PolicyDoc = ApiSchema<"PolicyDoc">;
export type PolicyWriteRequest = ApiSchema<"PolicyWriteRequest">;
export type PolicyEntry = ApiSchema<"PolicyEntry">;
export type PolicyMatch = ApiSchema<"PolicyMatch">;
export type PolicyAction = ApiSchema<"PolicyAction">;
export type PolicyRule = ApiSchema<"PolicyRule">;
export type ScheduleRule = ApiSchema<"ScheduleRule">;
export type PolicyUpdate = ApiSchema<"PolicyUpdate">;
export type VmPolicies = ApiSchema<"VmPolicies">;
export type Rewrite = ApiSchema<"Rewrite">;
/** A `ports` element: a single port (`80`) or an inclusive `[start, end]`
 * range (`[1000, 2000]`). A `ports` list may mix the two. */
export type PortSpec = NonNullable<PolicyMatch["ports"]>[number];
export type ForkRequest = ApiSchema<"ForkRequest">;
/**
 * A fork's `Idempotency-Key`, sent as an HTTP header rather than a body field.
 *
 * You do not need to set this for this SDK's own retries: `fork()` generates a
 * key per call, so a retry returns the VM the first attempt made instead of
 * building a second machine. If the call fails for good, its error's
 * `idempotencyKey` is the key it sent: fork again with it to get the same VM.
 * Set your own to extend that guarantee across processes, where you can
 * reconstruct the same key.
 *
 * One-shot and bound to the VM it created: reusing it for a different request
 * is a 409, and reusing it once that VM is deleted is a 404 - never a second
 * machine. Maximum 64 characters.
 */
export type ForkIdempotency = {
  /** Use this key verbatim instead of a generated one. */
  idempotencyKey?: string;
  /** Accepted and does nothing: every fork carries a key. */
  idempotency?: boolean;
};
export type ForkOptions = ForkRequest & { context?: string } & ForkIdempotency;
export type VmResources = ApiSchema<"VmResources">;
export type ResourcesInput = ApiSchema<"ResourcesInput">;
export type VmNetwork = ApiSchema<"VmNetwork">;
export type Session = ApiSchema<"Session">;
export type Vm = ApiSchema<"Vm">;
export type VmMetadata = ApiSchema<"VmMetadata">;
export type VmMetadataUpdate = ApiSchema<"VmMetadataUpdate">;
export type ListVmsResponse = ApiSchema<"ListVmsResponse">;
export type ListSessionsResponse = ApiSchema<"ListSessionsResponse">;
export type DeleteVmResponse = ApiSchema<"DeleteVmResponse">;
export type DeleteSessionResponse = ApiSchema<"DeleteSessionResponse">;

// ── Filesystems ────────────────────────────────────────────────────
export type Filesystem = ApiSchema<"Filesystem">;
export type ListFilesystemsResponse = ApiSchema<"ListFilesystemsResponse">;
export type DeleteFilesystemResponse = ApiSchema<"DeleteFilesystemResponse">;
export type FilesystemCreateRequest = ApiSchema<"FilesystemCreateRequest">;

// ── Pools ──────────────────────────────────────────────────────────
export type Pool = ApiSchema<"Pool">;
export type ManagedPool = ApiSchema<"ManagedPool">;
export type ByocPool = ApiSchema<"ByocPool">;
export type SelfHostedPool = ApiSchema<"SelfHostedPool">;
export type PoolResources = ApiSchema<"PoolResources">;
export type PoolState = ApiSchema<"PoolState">;
export type PoolCommitment = ApiSchema<"PoolCommitment">;
export type PoolByoc = ApiSchema<"PoolByoc">;
export type CreatePoolByoc = ApiSchema<"CreatePoolByoc">;
export type CreatePoolRequest = ApiSchema<"CreatePoolRequest">;
export type CreateManagedPoolRequest = ApiSchema<"CreateManagedPoolRequest">;
export type CreateByocPoolRequest = ApiSchema<"CreateByocPoolRequest">;
export type CreateSelfHostedPoolRequest = ApiSchema<"CreateSelfHostedPoolRequest">;
export type UpdatePoolRequest = ApiSchema<"UpdatePoolRequest">;
export type ListPoolsResponse = ApiSchema<"ListPoolsResponse">;
export type ListPoolWorkersResponse = ApiSchema<"ListPoolWorkersResponse">;
export type RetirePoolWorkerResponse = ApiSchema<"RetirePoolWorkerResponse">;
export type Worker = ApiSchema<"Worker">;
export type CreatePoolOptions = CreatePoolRequest;

// ── API keys ────────────────────────────────────────────────────────
export type ApiKey = ApiSchema<"ApiKey">;
export type ApiKeyScope = ApiSchema<"ApiKeyScope">;
export type ApiKeyVmScope = ApiSchema<"ApiKeyVmScope">;
export type ApiKeyPoolScope = ApiSchema<"ApiKeyPoolScope">;
export type CreatedApiKey = ApiSchema<"CreatedApiKey">;
export type CreateApiKeyRequest = ApiSchema<"CreateApiKeyRequest">;
export type ListApiKeysResponse = ApiSchema<"ListApiKeysResponse">;

// ── Mounts ──────────────────────────────────────────────────────────
export type Mount = ApiSchema<"Mount">;
export type ListMountsResponse = ApiSchema<"ListMountsResponse">;
export type DeleteMountResponse = ApiSchema<"DeleteMountResponse">;
export type MountCreateRequest = ApiSchema<"MountCreateRequest">;
export type SyncReadOperationRequest = ApiSchema<"SyncReadOperationRequest">;
export type SyncWriteOperationRequest = ApiSchema<"SyncWriteOperationRequest">;
export type SyncWriteEntry = ApiSchema<"SyncWriteEntry">;
export type SyncChunkWrite = ApiSchema<"SyncChunkWrite">;
export type SyncPresignedWriteRequest = ApiSchema<"SyncPresignedWriteRequest">;
export type SyncPresignedWriteCommit = ApiSchema<"SyncPresignedWriteCommit">;
export type SyncReadResponse = ApiSchema<"SyncReadResponse">;
export type SyncReadInlineResponse = ApiSchema<"SyncReadInlineResponse">;
export type SyncReadPresignedResponse = ApiSchema<"SyncReadPresignedResponse">;
export type SyncWriteResponse = ApiSchema<"SyncWriteResponse">;
export type SyncWriteResult = ApiSchema<"SyncWriteResult">;
export type SyncChunkWriteResult = ApiSchema<"SyncChunkWriteResult">;
export type SyncPresignedWriteRequestResult = ApiSchema<"SyncPresignedWriteRequestResult">;
export type SyncCommitWriteResult = ApiSchema<"SyncCommitWriteResult">;
export type SyncByteRange = ApiSchema<"SyncByteRange">;
export type SyncFileError = ApiSchema<"SyncFileError">;
/** Former name of SyncFileError, kept for existing callers. */
export type SyncEntryError = SyncFileError;

// ── Runs ───────────────────────────────────────────────────────────
export type RunRequest = ApiSchema<"RunRequest">;
/**
 * POSIX signal deliverable to a session's foreground process group via
 * {@link VM.signal}. Derived from the generated schema so it stays in sync
 * with `openapi.json` rather than drifting as a hand-written union.
 */
export type RunSignal = NonNullable<RunRequest["signal"]>;
export type RunOptions = Partial<Omit<RunRequest, "command">> & {
  /**
   * Optional server-side deduplication key. Sent as the `Idempotency-Key`
   * HTTP header. With it, a run the server fails is sent again; a run whose
   * connection drops is not.
   */
  idempotencyKey?: string;
  /**
   * Receives each stdout and stderr byte once, as soon as it is known: while
   * run() waits on a backgrounded run, or when the run completes. If the server
   * replaces a captured stream because its retention limit was exceeded,
   * `replaced` names that stream; its remaining bytes arrive at completion as
   * the final retained snapshot, which can overlap bytes already delivered.
   */
  onOutput?: (chunk: { stdout: Uint8Array; stderr: Uint8Array; replaced?: ("stdout" | "stderr")[] }) => void;
};
export type RunResponse = ApiSchema<"RunResponse">;
export type CompletedRunResponse = ApiSchema<"CompletedRunResponse">;
export type BackgroundRunResponse = ApiSchema<"BackgroundRunResponse">;
/** The run record exactly as it arrives on the wire: `stdout`/`stderr` are
 * strings tagged by `stdout_encoding`/`stderr_encoding` (`utf-8` or `base64`).
 * Mirrors openapi.json exactly - see tests/contract-compat.ts. */
export type Run = ApiSchema<"Run">;

/** A run record with `stdout`/`stderr` decoded to bytes - what `getRun()`
 * returns.
 *
 * The wire model carries them as encoded strings; every output-bearing surface
 * in this SDK hands back bytes. A hand-written result type like
 * `CompletedRunResult`, outside the wire-contract assertions: `Run` stays the
 * contract mirror, this is its decoded projection. */
/** A fetched run. Output is available as text and as exact bytes.
 *
 * `stdout`/`stderr` are decoded text, ready to print or match on.
 * `stdoutBytes`/`stderrBytes` are exactly what the command wrote - use those
 * when the output is not text (an image, an archive, anything binary), because
 * decoding to text replaces undecodable bytes and cannot be undone. */
export type RunRecord = Run & {
  stdoutBytes: Uint8Array;
  stderrBytes: Uint8Array;
};
export type RunSummary = ApiSchema<"RunSummary">;
export type ListRunsResponse = ApiSchema<"ListRunsResponse">;
export type OrgRunListRow = ApiSchema<"OrgRunListRow">;
export type ListOrgRunsResponse = ApiSchema<"ListOrgRunsResponse">;
export type RunListRow = OrgRunListRow;
export type CancelRunResponse = ApiSchema<"CancelRunResponse">;

// ── Sessions ───────────────────────────────────────────────────────
export type CreateSessionRequest = ApiSchema<"CreateSessionRequest">;
export type PatchSessionRequest = ApiSchema<"PatchSessionRequest">;
export type PatchSessionResponse = ApiSchema<"PatchSessionResponse">;
export type PtyTicketResponse = ApiSchema<"PtyTicketResponse">;

// ── Operation query parameters ─────────────────────────────────────
export type ListVmsParameters = ApiQuery<"listVms">;
export type ListOrgRunsParameters = ApiQuery<"listOrgRuns">;
export type ListFilesystemsParameters = ApiQuery<"listFilesystems">;
export type ListPoolsParameters = ApiQuery<"listPools">;
export type ListMountsParameters = ApiQuery<"listMounts">;
export type ListRunsParameters = ApiQuery<"listRuns">;
export type ListSessionsParameters = ApiQuery<"listSessions">;

// ── VM resize (PATCH /v1/vms/{id}) ─────────────────────────────────
export type PatchVmRequest = ApiSchema<"PatchVmRequest">;

// ── Errors ─────────────────────────────────────────────────────────
export type ErrorResponse = ApiSchema<"ErrorResponse">;

// ── Result shapes for the high-level run() helper ──────────────────
export interface CompletedRunResult {
  type: "completed";
  /** The run's own id. Present for executed runs; absent for operation acks. */
  runId?: string;
  /** Lifecycle state - "completed" or "failed". Mirrors the run-status (`Run`) shape. */
  state: string;
  /** Decoded text, ready to print or match on. */
  stdout: string;
  stderr: string;
  /** Exactly what the command wrote - use these when the output is not text. */
  stdoutBytes: Uint8Array;
  stderrBytes: Uint8Array;
  /** Null when no exit status is available: a prompt ended the run (expected
   * for a REPL such as `python3`), or no process completed. */
  exitCode: number | null;
  /** The session this run used. A run always occupies exactly one, and it
   * cannot otherwise be learned: `sessionIdx` is find-or-create and the id is
   * assigned server-side. Null for operation acks, which run no command. */
  sessionId?: string | null;
  /** System failure explanation when `state` is "failed". Distinct from
   * `stderr` (the program's own error output); null otherwise. */
  failReason?: string | null;
}

export interface BackgroundRunResult {
  type: "background";
  runId: string;
  /** The session this run is executing in - how to find a backgrounded
   * process again without guessing the index it landed on. */
  sessionId?: string | null;
  /** Lifecycle state - "running". */
  state: string;
}

/**
 * Result of {@link VM.run}. A synchronous call (`time_to_background` not zero)
 * always resolves to a {@link CompletedRunResult} - if the run outlives its
 * sync window run() polls it to completion under the hood. Only an explicit
 * `time_to_background: 0` yields a {@link BackgroundRunResult} (the running ack,
 * returned immediately for the caller to poll via {@link VM.getRun}).
 */
export type RunResult = CompletedRunResult | BackgroundRunResult;

export type ListOrgRunsOptions = Omit<
  ListOrgRunsParameters,
  "vms" | "actions" | "status" | "status_min" | "status_max"
> & {
  vmIds?: string[];
  actions?: string[];
  status?: string[];
  statusMin?: ListOrgRunsParameters["status_min"];
  statusMax?: ListOrgRunsParameters["status_max"];
};

export type ListVmsOptions = ListVmsParameters;

export type ListFilesystemsOptions = Omit<ListFilesystemsParameters, "name_prefix"> & {
  namePrefix?: ListFilesystemsParameters["name_prefix"];
};

export type ListMountsOptions = Omit<ListMountsParameters, "filesystem_id"> & {
  filesystemId?: ListMountsParameters["filesystem_id"];
};

export type ListRunsOptions = Omit<
  ListRunsParameters,
  "started_after" | "started_before" | "completed_after"
> & {
  startedAfter?: ListRunsParameters["started_after"];
  startedBefore?: ListRunsParameters["started_before"];
  completedAfter?: ListRunsParameters["completed_after"];
};

export type ListSessionsOptions = ListSessionsParameters;

export type PtyInput = string | Uint8Array | ArrayBuffer;

export interface PtyConnectOptions {
  /** Existing session to attach. Omit to create a new session first. */
  sessionId?: string;
  cols?: number;
  rows?: number;
  command?: string;
  /** Defaults to the backend's persistent detach semantics. */
  persist?: boolean;
  /**
   * Destroy the PTY after this many seconds with no terminal input or output.
   * Unset or zero disables it.
   */
  idleTimeout?: number;
  /** @internal Test/runtime override for browser-ticket vs Node-header auth. */
  useTicket?: boolean;
  /** @internal Test/runtime override for WebSocket construction. */
  webSocketFactory?: PtyWebSocketFactory;
}

export interface PtyCloseEvent {
  code?: number;
  reason?: string;
}

export interface PtyConnection {
  readonly sessionId: string;
  readonly ready: Promise<void>;
  onData(listener: (data: Uint8Array) => void): () => void;
  onClose(listener: (event: PtyCloseEvent) => void): () => void;
  onError(listener: (error: unknown) => void): () => void;
  send(data: PtyInput): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  close(code?: number, reason?: string): void;
}

interface PtyWebSocketFactoryInit {
  headers?: Record<string, string>;
}

export type PtyWebSocketFactory = (
  url: string,
  init: PtyWebSocketFactoryInit,
) => PtyWebSocketLike | Promise<PtyWebSocketLike>;

interface PtyWebSocketLike {
  binaryType?: string;
  readyState?: number;
  send(data: string | Uint8Array | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  addEventListener?: (type: string, listener: (event: unknown) => void) => void;
  removeEventListener?: (type: string, listener: (event: unknown) => void) => void;
  on?: (type: string, listener: (...args: unknown[]) => void) => void;
  off?: (type: string, listener: (...args: unknown[]) => void) => void;
}

interface RetryConfig {
  attempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitterMs: number;
  /** Set only when the caller configured maxDelayMs themselves. */
  hintCapMs?: number;
}

export type ErrorBody = ApiSchema<"ErrorBody">;

export class ArkerError extends Error {
  readonly code: string;
  readonly status: number;
  /** The idempotency key the failed call sent, if any. Retry with it to get the
   * result of the first call rather than a second one. */
  idempotencyKey?: string;

  constructor(code: string, message: string, status: number,
    readonly body?: ErrorBody | SyncFileError, readonly raw?: unknown, options?: { cause?: unknown }) {
    super(`${code}: ${message}`, options);
    this.name = "ArkerError";
    this.code = code;
    this.status = status;
  }
}

function rejectUnsupportedRunNetworkInputs(request: unknown): void {
  if (request == null || typeof request !== "object") return;
  const input = request as Record<string, unknown>;
  const fields = ["network", "egress"].filter(
    (field) => input[field] !== undefined,
  );
  if (fields.length > 0) {
    throw new ArkerError(
      "bad_request",
      `run ${fields.join("/")} inputs are not supported; use policies`,
      400,
    );
  }
}

async function deleteAfterFailedBuild(vm: VM, attempts = 3, baseDelayMs = 1000): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await vm.delete();
      return;
    } catch (error) {
      if (attempt === attempts - 1) {
        process.emitWarning(`build failed and VM ${vm.id} could not be deleted: ${String(error)}`);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs * (attempt + 1)));
    }
  }
}

export class Arker {
  /** Regional API base URL for per-VM operations. */
  private readonly computeBaseUrl?: string;
  /** Control API base URL for cross-region administrative calls. */
  readonly controlBaseUrl: string;
  readonly region?: string;
  readonly provider?: ComputeProvider;
  private readonly apiKey: string;
  /** A base URL other than the public control plane: VMs are never readdressed away from it. */
  private readonly pinned: boolean;
  private readonly fetchImpl: FetchLike;
  private readonly http2: boolean;
  private readonly retry: RetryConfig;
  private readonly callTimeoutMs?: number;
  private readonly signal?: AbortSignal;
  /** Set only on the copy that serves one call. */
  private readonly activeCall?: Call;

  constructor(opts: ArkerOptions = {}) {
    const apiKey = opts.apiKey ?? env("ARKER_API_KEY");
    const explicitBaseUrl = opts.baseUrl ?? env("ARKER_BASE_URL");
    const rawRegion = opts.region ?? (explicitBaseUrl ? undefined : env("ARKER_REGION"));
    const rawProvider = opts.provider ?? (explicitBaseUrl ? undefined : env("ARKER_PROVIDER"));
    if (!explicitBaseUrl && Boolean(rawProvider) !== Boolean(rawRegion)) {
      throw new Error("provider and region are required together unless baseUrl is supplied");
    }
    const provider = rawProvider ? normalizePlacementLabel("provider", rawProvider) : undefined;
    const region = rawRegion ? normalizePlacementLabel("region", rawRegion) : undefined;

    const baseUrl = explicitBaseUrl ?? (provider && region ? computeBaseUrl(provider, region) : undefined);
    const controlBaseUrl = opts.controlBaseUrl ?? env("ARKER_CONTROL_BASE_URL") ?? DEFAULT_CONTROL_BASE_URL;

    if (!apiKey) throw new Error("apiKey is required; pass apiKey or set ARKER_API_KEY");
    this.apiKey = apiKey;
    this.computeBaseUrl = baseUrl ? normalizeBaseUrl(baseUrl) : undefined;
    this.pinned =
      explicitBaseUrl !== undefined &&
      normalizeBaseUrl(explicitBaseUrl) !== normalizeBaseUrl(DEFAULT_CONTROL_BASE_URL);
    this.controlBaseUrl = normalizeBaseUrl(controlBaseUrl);
    this.region = region;
    this.provider = provider;
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    // A custom fetch owns transport; otherwise prefer HTTP/2 multiplexing on Node.
    this.http2 = opts.fetch === undefined;
    this.retry = normalizeRetry(opts.retry);
    this.callTimeoutMs = checkedTimeout(opts.callTimeoutMs);

    if (!this.fetchImpl) throw new Error("fetch is required in this runtime");
  }

  /**
   * A copy of this client that applies `options` to every call made through it
   * and through the VMs it returns. An option left out keeps its value.
   *
   *     const vm = await arker.withOptions({ callTimeoutMs: 60_000 }).fork({ source_vm_name: "base" });
   */
  withOptions(options: CallOptions): Arker {
    return this.copy({
      retry: options.retry === undefined ? this.retry : normalizeRetry(options.retry),
      callTimeoutMs: checkedTimeout(options.callTimeoutMs) ?? this.callTimeoutMs,
      signal: options.signal ?? this.signal,
      activeCall: undefined,
    });
  }

  private copy(fields: object): Arker {
    return Object.assign(Object.create(Object.getPrototypeOf(this)), this, fields);
  }

  /** @internal The limits of the call this client serves, or of a new call. */
  _call(): Call {
    return this.activeCall ?? new Call(this.callTimeoutMs, this.signal);
  }

  /** @internal This client for one call that makes several requests, which share its limits. */
  _forCall(): Arker {
    return this.activeCall ? this : this.copy({ activeCall: this._call() });
  }

  get baseUrl(): string {
    if (!this.computeBaseUrl) {
      throw new Error(
        "provider and region or baseUrl are required; pass provider and region, baseUrl, ARKER_PROVIDER and ARKER_REGION, or ARKER_BASE_URL",
      );
    }
    return this.computeBaseUrl;
  }

  /**
   * Address an existing VM. Doesn't make any network calls; returns a
   * lightweight handle.
   */
  vm(vmId: string, placement?: VmPlacement): VM {
    return new VM(this, vmId, this._baseUrlFor(vmId, placement));
  }

  /**
   * Create a VM from one VM, image, or local Dockerfile source.
   *
   *     fork({ source_vm_name: "base" })
   *     fork({ source_vm_id: "vm_abc", layers: ["disk"] })
   *     fork({ image: "ubuntu:24.04" })
   *     fork({ dockerfile: "FROM ubuntu:24.04\nRUN echo ready" })
   *
   * Use {@link VM.fork} when the source is already a VM handle.
   */
  async fork(options: ForkOptions): Promise<VM> {
    const { context, ...request } = options;

    const dockerfile = request.dockerfile;
    if (context !== undefined && typeof dockerfile !== "string") {
      throw new TypeError("context is only valid with dockerfile");
    }
    if (typeof dockerfile === "string") {
      const { dockerfile: _dockerfile, ...forkOptions } = request;
      return this.forkDockerfile(dockerfile, context, forkOptions);
    }
    return this._fork(request as ForkRequest, this.baseUrl);
  }

  /** @internal */
  async _fork(options: ForkRequest & ForkIdempotency, baseUrl: string): Promise<VM> {
    // Headers, not contract fields: strip them before the body is built, or
    // the server's validator rejects the unknown key and every fork 400s.
    const { idempotencyKey, idempotency: _idempotency, ...request } = options;
    const key = idempotencyKey || `sdk-fork-${ulid()}`;
    return reportingKey(key, async () => {
      const wire = await this._request<Vm>("POST", "/v1/fork", request, baseUrl, {
        key,
        queueingSecs: request.queueing_timeout,
        repeatable: true,
      });
      const vmId = stringField(wire.vm_id, "fork response.vm_id");
      return new VM(this, vmId, this._baseUrlFor(vmId, wire, baseUrl), wire);
    });
  }

  private async forkDockerfile(
    dockerfile: string,
    context: string | undefined,
    forkOptions: Record<string, unknown>,
  ): Promise<VM> {
    const { applySteps } = await import("./build.js");
    const { DockerfileError, parseDockerfile } = await import("./buildSpec.js");
    const fs = await import("node:fs");
    const nodePath = await import("node:path");

    let path: string | undefined;
    try {
      if (fs.existsSync(dockerfile) && fs.statSync(dockerfile).isFile()) {
        path = nodePath.resolve(dockerfile);
      }
    } catch {
      path = undefined;
    }
    const text = path ? fs.readFileSync(path, "utf8") : dockerfile;

    let parsed;
    try {
      parsed = parseDockerfile(text);
    } catch (error) {
      if (error instanceof DockerfileError) {
        throw new ArkerError("bad_request", `fork: ${error.message}`, 400);
      }
      throw error;
    }

    const contextRoot = context
      ? nodePath.resolve(context)
      : path
        ? nodePath.dirname(path)
        : process.cwd();
    if (!fs.existsSync(contextRoot) || !fs.statSync(contextRoot).isDirectory()) {
      throw new ArkerError("bad_request", `fork: context is not a directory: ${contextRoot}`, 400);
    }

    const client = this._forCall();
    const vm = await client._fork(
      { ...forkOptions, image: parsed.baseImage } as ForkRequest,
      this.baseUrl,
    );
    const queueingTimeout = forkOptions.queueing_timeout as number | undefined;
    try {
      await client._call().run(() => applySteps(vm, parsed.steps, contextRoot, { queueingTimeout }));
    } catch (error) {
      // What stopped the build must not stop the cleanup. Wait for it: nobody else knows the VM.
      await deleteAfterFailedBuild(vm.withOptions({ callTimeoutMs: Infinity, signal: AbortSignal.timeout(20_000) }));
      throw error;
    }
    return vm.withOptions({});
  }

  async listVms(opts: ListVmsOptions = {}): Promise<{ vms: VM[]; nextCursor: string | null }> {
    const query: ListVmsParameters = opts;
    const resp = await this._request<ListVmsResponse>("GET", buildQuery("/v1/vms", query), undefined, this.controlBaseUrl);
    const vms = (resp.vms ?? []).map((v) => {
      const id = v.vm_id;
      return new VM(this, id, this._baseUrlFor(id, v), v);
    });
    return { vms, nextCursor: resp.next_cursor ?? null };
  }

  /** List available public provider and region placements. */
  async listRegions(): Promise<ListRegionsResponse> {
    return this._request("GET", "/v1/regions", undefined, this.controlBaseUrl);
  }

  /** Return the organization associated with the configured credentials. */
  async whoami(): Promise<WhoamiResponse> {
    return this._request("GET", "/v1/whoami", undefined, this.controlBaseUrl);
  }

  /**
   * List run activity visible to the authenticated caller across VMs in the
   * serving region. Admin call - routed through the control plane.
   */
  async listRuns(opts: ListOrgRunsOptions = {}): Promise<ListOrgRunsResponse> {
    const query: ListOrgRunsParameters = {
      since: opts.since,
      until: opts.until,
      vm: opts.vm,
      vms: opts.vmIds && opts.vmIds.length > 0 ? opts.vmIds.join(",") : undefined,
      search: opts.search,
      limit: opts.limit,
      offset: opts.offset,
      lite: opts.lite === undefined ? undefined : opts.lite,
      runtime: opts.runtime,
      endpoint: opts.endpoint,
      actions: opts.actions && opts.actions.length > 0 ? opts.actions.join(",") : undefined,
      status: opts.status && opts.status.length > 0 ? opts.status.join(",") : undefined,
      status_min: opts.statusMin,
      status_max: opts.statusMax,
      sort: opts.sort,
      dir: opts.dir,
    };
    return this._request("GET", buildQuery("/v1/runs", query), undefined, this.controlBaseUrl);
  }

  /** Fetch a VM from its regional endpoint. */
  async getVm(vmId: string, placement?: VmPlacement): Promise<VM> {
    const baseUrl = this._baseUrlFor(vmId, placement);
    const data = await this._request<Vm>("GET", vmPath(vmId), undefined, baseUrl);
    return new VM(this, vmId, this._baseUrlFor(vmId, data, baseUrl), data);
  }

  // ── Filesystems (region-scoped) ────────────────────────────────────
  // Filesystem operations are region-scoped.
  async listFilesystems(opts: ListFilesystemsOptions = {}): Promise<ListFilesystemsResponse> {
    const query: ListFilesystemsParameters = {
      cursor: opts.cursor, limit: opts.limit, name_prefix: opts.namePrefix,
    };
    return this._request("GET", buildQuery("/v1/filesystems", query), undefined, this.baseUrl);
  }

  async createFilesystem(request: FilesystemCreateRequest): Promise<Filesystem> {
    return this._request("POST", "/v1/filesystems", request, this.baseUrl);
  }

  async getFilesystem(filesystemId: string): Promise<Filesystem> {
    return this._request("GET", `/v1/filesystems/${pathSegment(filesystemId)}`, undefined, this.baseUrl);
  }

  async deleteFilesystem(filesystemId: string): Promise<DeleteFilesystemResponse> {
    return this._request("DELETE", `/v1/filesystems/${pathSegment(filesystemId)}`, undefined, this.baseUrl);
  }

  /** List pools across regions through the control plane. */
  async listPools(opts: ListOpts = {}): Promise<ListPoolsResponse> {
    const query: ListPoolsParameters = { cursor: opts.cursor, limit: opts.limit };
    return this._request("GET", buildQuery("/v1/pools", query), undefined, this.controlBaseUrl);
  }

  async getPool(poolId: string): Promise<Pool> {
    return this._request("GET", `/v1/pools/${pathSegment(poolId)}`);
  }

  /** Create in the client's region. For BYOC, open the returned byoc.setup_url. */
  async createPool(request: CreatePoolRequest): Promise<Pool> {
    return this._request("POST", "/v1/pools", request);
  }

  async updatePool(poolId: string, request: UpdatePoolRequest): Promise<Pool> {
    return this._request("PATCH", `/v1/pools/${pathSegment(poolId)}`, request);
  }

  async renamePool(poolId: string, name: string | null): Promise<Pool> {
    return this.updatePool(poolId, { name });
  }

  /** Deletes all VMs in the pool. Refused while a commitment is active. */
  async deletePool(poolId: string): Promise<Pool> {
    return this._request("DELETE", `/v1/pools/${pathSegment(poolId)}`);
  }

  /** Read then replace commitments. Serialize concurrent commitment edits. */
  async addPoolCommitment(poolId: string, commitment: PoolCommitment): Promise<Pool> {
    const client = this._forCall();
    const pool = await client.getPool(poolId);
    if (pool.type !== "managed") throw new Error(`${pool.type} pools do not support commitments`);
    return client.updatePool(poolId, { commitments: [...pool.commitments, commitment] });
  }

  async listPoolWorkers(poolId: string): Promise<ListPoolWorkersResponse> {
    return this._request("GET", `/v1/pools/${pathSegment(poolId)}/workers`);
  }

  /**
   * Retire one worker of a pool. A self-hosted pool needs `revokeAllPoolKeys: true`,
   * which withdraws the shared credentials of every worker in the pool. For BYOC,
   * `false` retires only this host.
   */
  async retirePoolWorker(
    poolId: string,
    workerId: string,
    options: { revokeAllPoolKeys: boolean },
  ): Promise<RetirePoolWorkerResponse> {
    return this._request("POST", `/v1/pools/${pathSegment(poolId)}/workers/${pathSegment(workerId)}/retire`, {
      revoke_all_pool_keys: options.revokeAllPoolKeys,
    });
  }

  // ── API keys (org-scoped, control plane) ──────────────────────────
  /**
   * Create a key with your role. `scopes` limits it to 1 to 16 `{ vm_id }`
   * or to one `{ pool_id }`. The returned `key` is shown only once.
   */
  async createApiKey(request: CreateApiKeyRequest = {}): Promise<CreatedApiKey> {
    return this._request("POST", "/v1/api-keys", request, this.controlBaseUrl);
  }

  /** List the organization's unrevoked keys, newest first. A key limited to a pool sees that pool's keys only. */
  async listApiKeys(): Promise<ListApiKeysResponse> {
    return this._request("GET", "/v1/api-keys", undefined, this.controlBaseUrl);
  }

  /** Revoke a key; requests with it are refused from then on. */
  async revokeApiKey(apiKeyId: string): Promise<void> {
    await this._request("DELETE", `/v1/api-keys/${pathSegment(apiKeyId)}`, undefined, this.controlBaseUrl);
  }

  /** @internal */
  async _request<T>(
    method: HttpMethod,
    path: string,
    body?: unknown,
    baseUrl = this.baseUrl,
    options?: RequestOptions,
  ): Promise<T> {
    return requestJson(
      method,
      `${baseUrl}${path}`,
      body,
      this._authHeaders(),
      this.fetchImpl,
      this.http2,
      this.retry,
      this._call(),
      options,
    );
  }

  /** @internal */
  async _fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    return this.fetchImpl(input, init);
  }

  /** @internal */
  _retryAttempts(): number {
    return this.retry.attempts;
  }

  /** @internal */
  _retryDelay(attempt: number, error?: ArkerError): number {
    return retryDelay(this.retry, attempt, error);
  }

  /** @internal */
  _authHeaders(): Record<string, string> {
    return { ...CLIENT_HEADERS, authorization: `Bearer ${this.apiKey}` };
  }

  /**
   * True when we're on the runtime's own `fetch`, which accepts a ReadableStream
   * request body given `duplex: "half"`. A caller-supplied `fetch` may not, so
   * streamed uploads fall back to a buffered body rather than risk a TypeError
   * deep inside a transfer.
   * @internal
   */
  _supportsStreamingBody(): boolean {
    return this.fetchImpl === globalThis.fetch;
  }

  /**
   * Where a VM's calls go: its own region when the placement is known and the
   * client is not pinned, else the endpoint it was reached through (the
   * client's base URL by default). The same rule in every SDK;
   * tests/vm-endpoint-cases.json is the shared definition.
   * @internal
   */
  _baseUrlFor(
    ref: string,
    placement?: { provider?: unknown; region?: string | null },
    reachedThrough?: string,
  ): string {
    const provider = optionalComputeProvider(placement?.provider);
    const region = placement?.region?.trim();
    if (!this.pinned && provider && region) return computeBaseUrl(provider, region);
    return reachedThrough ?? this.baseUrl;
  }
}

export interface ListOpts {
  cursor?: ListVmsParameters["cursor"];
  limit?: ListVmsParameters["limit"];
}

export class VM {
  readonly id: string;
  readonly baseUrl: string;
  /** @internal */
  readonly _client: Arker;
  // ── Data fields ──────────────────────────────────────────────────
  // Populated from fork/get/list/refresh; `undefined` on a bare handle
  // from `arker.vm(id)` until you call `refresh()`. Names mirror the
  // contract (`Vm`).
  readonly vm_id?: Vm["vm_id"];
  readonly pool_id?: Vm["pool_id"];
  readonly name?: Vm["name"];
  readonly metadata?: Vm["metadata"];
  readonly state?: Vm["state"];
  readonly owner_org_id?: Vm["owner_org_id"];
  readonly created_at?: Vm["created_at"];
  readonly public?: Vm["public"];
  readonly region?: Vm["region"];
  readonly provider?: Vm["provider"];
  readonly network?: Vm["network"];
  readonly resources?: Vm["resources"];
  readonly max_vcpus?: Vm["max_vcpus"];
  readonly max_memory_mib?: Vm["max_memory_mib"];
  readonly min_memory_mib?: Vm["min_memory_mib"];
  readonly last_active_at?: Vm["last_active_at"];
  readonly root_source_vm_id?: Vm["root_source_vm_id"];
  readonly root_source_vm_name?: Vm["root_source_vm_name"];
  readonly worker_id?: string | null;
  readonly sessions?: Vm["sessions"];
  readonly policies?: Vm["policies"];

  constructor(client: Arker, vmId: string, baseUrl = client._baseUrlFor(vmId), data?: Vm) {
    this._client = client;
    this.id = vmId;
    this.baseUrl = baseUrl;
    if (data) Object.assign(this, data);
    // Keep the client reference off enumeration so `JSON.stringify(vm)` /
    // `console.log(vm)` show just the VM's data, not the whole SDK.
    Object.defineProperty(this, "_client", { enumerable: false });
  }

  /** This VM with `options` applied to every call made through the returned handle; see {@link Arker.withOptions}. */
  withOptions(options: CallOptions): VM {
    return this.through(this._client.withOptions(options));
  }

  private through(client: Arker): VM {
    return new VM(client, this.id, this.baseUrl, this as unknown as Vm);
  }

  /** This VM for one call that makes several requests, which share its limits. */
  private forCall(): VM {
    return this.through(this._client._forCall());
  }

  /** Re-fetch this VM and return a fresh, fully-populated handle. */
  async refresh(): Promise<VM> {
    const data = await this._client._request<Vm>("GET", vmPath(this.id), undefined, this.baseUrl);
    return new VM(this._client, this.id, this._client._baseUrlFor(this.id, data, this.baseUrl), data);
  }

  /** Fork this VM and return its child. */
  async fork(options: Partial<ForkRequest> & ForkIdempotency = {}): Promise<VM> {
    return this._client._fork(
      { ...options, source_vm_id: this.id } as ForkRequest,
      this.baseUrl,
    );
  }

  /**
   * Run `command` in this VM via `POST /v1/vms/{id}/runs`.
   *
   * Synchronous by default. If the run outlives the server sync window
   * (`time_to_background`, default 300s) the API returns a background ack
   * with a `run_id`; run() then transparently polls {@link getRun} until the
   * run reaches a terminal state and resolves to the completed run - so a
   * synchronous caller always receives the final result. Polling is bounded
   * by the run's `timeout` (its kill bound) plus a margin; if that budget is
   * exceeded run() throws an ArkerError with code `"timeout"` (the run keeps
   * executing server-side - poll {@link getRun} to retrieve it). With no
   * `timeout` the run is unbounded server-side and the poll is unbounded with
   * it.
   *
   * Pass `time_to_background: 0` to skip the wait entirely: run() returns the
   * running acknowledgement (`{ type: "background", runId }`) immediately and
   * you manage polling yourself via {@link getRun}.
   *
   * `queueing_timeout` (seconds) queues instead of failing fast: retries
   * until the window elapses, then surfaces the error. Omitted/`0` = fail fast.
   */
  async run(command: string, options: RunOptions & { time_to_background: 0 }): Promise<BackgroundRunResult>;
  async run(
    command: string,
    options?: Omit<RunOptions, "time_to_background"> & { time_to_background?: null | undefined },
  ): Promise<CompletedRunResult>;
  async run(command: string, options: RunOptions): Promise<RunResult>;
  async run(command: string, options: RunOptions = {}): Promise<RunResult> {
    rejectUnsupportedRunNetworkInputs(options);
    const { idempotencyKey, onOutput, policies, ...body } = options;
    const vm = this.forCall();
    // A run's policies are set with update() first, and the command runs only
    // once they are applied.
    if (policies != null) await vm.update({ policies });
    const request: RunRequest = { ...body, command };
    return reportingKey(idempotencyKey, async () => {
      const response = await vm._client._request<unknown>(
        "POST",
        `${vmPath(this.id)}/runs`,
        request,
        this.baseUrl,
        { key: idempotencyKey, queueingSecs: options.queueing_timeout },
      );
      const result = parseRunResponse(response);
      // The server backgrounds a run that outlived its sync window. When the
      // caller did NOT ask to skip the wait, poll getRun() to a terminal state
      // and hand back the completed run so the synchronous call is transparent.
      // Explicit zero is a pure pass-through - return the ack immediately.
      if (result.type === "background" && options.time_to_background !== 0) {
        return vm._awaitRun(result.runId, options.timeout, onOutput);
      }
      if (result.type === "completed" && (result.stdoutBytes.length || result.stderrBytes.length)) {
        onOutput?.({ stdout: result.stdoutBytes, stderr: result.stderrBytes });
      }
      return result;
    });
  }

  /**
   * Deliver a POSIX signal to a session's foreground process group.
   *
   * Sent as `POST /v1/vms/{id}/runs` with `signal` and no `command`; the
   * service acknowledges immediately and returns no run id.
   *
   * This is the recovery path when a session is stuck - e.g. an interactive
   * program (`python3`, `psql`, `cat`) holds the terminal and never returns to
   * a prompt the run matcher recognises. Nothing else clears that state:
   * {@link cancelRun} cancels the run record but not the process, a run's
   * `timeout` does not apply once a REPL owns the terminal, and attaching a
   * PTY to a busy session does not get through. A signal request
   * short-circuits before the exec dispatch, so it is not queued behind the
   * stuck run.
   *
   * `SIGKILL` is the reliable choice. `SIGINT` behaves exactly as Ctrl-C would
   * - a Python REPL catches it, prints `KeyboardInterrupt` and keeps running -
   * so it will not free a session held by one.
   *
   * A signal is not queued: a VM that is not running throws `invalid_state`
   * (409, requirement `running`), and a session with nothing running throws
   * `not_found`.
   *
   * ```ts
   * await vm.signal("SIGKILL");              // default session
   * await vm.signal("SIGKILL", { sessionIdx: 0 });
   * await vm.run("echo back");               // session is usable again
   * ```
   */
  async signal(
    signal: RunSignal,
    options: { sessionId?: string; sessionIdx?: number } = {},
  ): Promise<CompletedRunResult> {
    const request: RunRequest = {
      signal,
      ...(options.sessionId !== undefined ? { session_id: options.sessionId } : {}),
      ...(options.sessionIdx !== undefined ? { session_idx: options.sessionIdx } : {}),
    } as RunRequest;
    const response = await this._client._request<unknown>(
      "POST",
      `${vmPath(this.id)}/runs`,
      request,
      this.baseUrl,
    );
    const result = parseRunResponse(response);
    if (result.type === "background") {
      // The contract says a signal request never returns a run id; treat a
      // background ack as a protocol violation rather than silently polling.
      throw new ArkerError(
        "unexpected_response",
        `signal ${signal} unexpectedly returned a background run id`,
        502,
      );
    }
    return result;
  }

  /**
   * Poll {@link getRun} until the run reaches a terminal state, then return it
   * as a {@link CompletedRunResult}. Backs the transparent synchronous run():
   * invoked only when the server backgrounds a run that outlived its sync
   * window.
   *
   * Bounded by `timeoutSecs` (the run's kill bound) plus a margin, so the poll
   * outlives the server-side kill and reports its outcome. An unset or `0`
   * timeout is unbounded server-side, so the poll is unbounded too - giving up
   * at a client-side deadline the caller never asked for would abandon a run
   * that is still going.
   */
  private async _awaitRun(
    runId: string,
    timeoutSecs?: number | null,
    onOutput?: RunOptions["onOutput"],
  ): Promise<CompletedRunResult> {
    const call = this._client._call();
    const budgetMs = runPollBudgetMs(timeoutSecs);
    const stdoutCursor: RunOutputCursor = { emitted: new Uint8Array(0), replaced: false };
    const stderrCursor: RunOutputCursor = { emitted: new Uint8Array(0), replaced: false };
    const deadline = budgetMs === null ? null : Date.now() + budgetMs;
    const checkBudget = () => {
      // Both are null together; naming both spares a non-null assertion.
      if (budgetMs !== null && deadline !== null && Date.now() >= deadline) {
        throw new ArkerError(
          "timeout",
          `run ${runId} did not reach a terminal state within ${Math.round(budgetMs / 1000)}s; ` +
            `it continues server-side - poll getRun(${JSON.stringify(runId)}) to retrieve it`,
          0,
        );
      }
    };
    let consecutiveFailures = 0;
    for (let delay = 0; ; delay = delay ? Math.min(RUN_POLL_MAX_MS, Math.ceil(delay * RUN_POLL_BACKOFF)) : RUN_POLL_INITIAL_MS) {
      let run: RunRecord;
      try {
        await call.sleep(delay);
        run = await this.getRun(runId);
      } catch (error) {
        if (call.ended) {
          throw new ArkerError(
            call.ended.code,
            `stopped waiting for run ${runId}; it continues server-side - poll ` +
              `getRun(${JSON.stringify(runId)}) to retrieve it`,
            0, undefined, undefined, { cause: call.ended.cause },
          );
        }
        consecutiveFailures += 1;
        if (consecutiveFailures >= RUN_POLL_MAX_CONSECUTIVE_FAILURES) {
          const code = error instanceof ArkerError ? error.code : "unavailable";
          throw new ArkerError(
            "unavailable",
            `run ${runId}: ${consecutiveFailures} consecutive poll failures ` +
              `(last: ${code}); the run may still be going server-side - poll ` +
              `getRun(${JSON.stringify(runId)}) to retrieve it`,
            0,
          );
        }
        checkBudget();
        continue;
      }
      consecutiveFailures = 0;
      const terminal = TERMINAL_RUN_STATES.has(run.state);
      if (onOutput) {
        const replaced: ("stdout" | "stderr")[] = [];
        const wasStdoutReplaced = stdoutCursor.replaced;
        const wasStderrReplaced = stderrCursor.replaced;
        const stdout = runOutputDelta(stdoutCursor, run.stdoutBytes, terminal, run.state === "completed");
        const stderr = runOutputDelta(stderrCursor, run.stderrBytes, terminal, run.state === "completed");
        if (!wasStdoutReplaced && stdoutCursor.replaced) replaced.push("stdout");
        if (!wasStderrReplaced && stderrCursor.replaced) replaced.push("stderr");
        if (stdout.length || stderr.length || replaced.length) {
          onOutput({ stdout, stderr, ...(replaced.length ? { replaced } : {}) });
        }
      }
      if (terminal) return runToCompletedResult(run);
      checkBudget();
    }
  }

  /**
   * Read or write a file in this VM over `POST /v1/vms/{id}/sync`.
   * Omit `data` to read; pass `data` (string or bytes) to write. The
   * client writes files in bounded chunks. Pass `{ isSecret: true }` to write
   * the file with mode 0600.
   *
   *     const bytes = await vm.sync("/home/user/out.txt");   // read
   *     await vm.sync("/home/user/in.txt", "hello\n");       // write
   *
   * To mount a standalone filesystem into the VM, use `vm.createMount`.
   */
  async sync(path: string): Promise<Uint8Array>;
  async sync(path: string, data: Uint8Array | string, options?: { isSecret?: boolean }): Promise<void>;
  async sync(path: string, data?: Uint8Array | string, options: { isSecret?: boolean } = {}): Promise<Uint8Array | void> {
    const vm = this.forCall();
    if (data === undefined) return vm.syncRead(path);
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    await vm.syncWriteInline(path, bytes, options.isSecret ?? false);
  }

  /**
   * Recursively sync a local directory INTO this VM at `remoteDir`, rsync-style:
   * compare the local tree with the VM's current contents and upload files whose
   * content or permissions differ. Node-only: it reads the local filesystem.
   *
   * The remote manifest is authoritative. `options.cache` (a caller-owned Map you
   * reuse across calls) is a pure accelerator: it skips re-hashing local files
   * whose (size, mtime) are unchanged. It never decides remote state, so it can
   * never cause a stale or missing upload - worst case it re-hashes a file it
   * didn't need to.
   *
   * A Windows VM takes a Windows path such as `C:\Users\me\project`, and its
   * files are extracted with the guest's own `tar.exe`.
   *
   *     const cache = new Map();
   *     await vm.syncDir("./project", "/home/user/project", { cache }); // full
   *     await vm.syncDir("./project", "/home/user/project", { cache }); // delta
   */
  async syncDir(
    localDir: string,
    remoteDir: string,
    options: SyncDirOptions & { ignore?: (rel: string) => boolean } = {},
  ): Promise<SyncDirResult> {
    const vm = this.forCall();
    // Hashing a large tree makes no request, so the limit has to cover it here.
    return vm._client._call().run(() => vm.syncChanges(localDir, remoteDir, options));
  }

  private async syncChanges(
    localDir: string,
    remoteDir: string,
    options: SyncDirOptions & { ignore?: (rel: string) => boolean },
  ): Promise<SyncDirResult> {
    const fs = await import("node:fs");
    const nodePath = await import("node:path");
    const { createHash } = await import("node:crypto");
    const fsp = fs.promises;

    const localRoot = nodePath.resolve(localDir);
    const windows = isWindowsPath(remoteDir);
    let remoteRoot = windows ? trimTrailingSlashes(remoteDir, true) : "/" + trimSlashes(remoteDir);
    if (windows && remoteRoot.length === 2) remoteRoot += "\\"; // a drive root such as C:\ keeps its separator

    // 1. Authoritative remote manifest: relative path -> content hash and mode. A directory that
    //    doesn't exist yet (or an empty VM) yields {} -> everything is sent.
    const clock = () => Number(process.hrtime.bigint() / 1000n) / 1000;
    // `assumeEmpty` skips the request for a destination known to be fresh.
    const tManifest0 = clock();
    const manifest = options.assumeEmpty
      ? { entries: new Map<string, { hash: string; mode?: number }>(), truncated: false }
      : await this.remoteManifest(remoteRoot);
    const remote = manifest.entries;
    const manifestMs = clock() - tManifest0;
    const tWalk0 = clock();

    // 2. Enumerate local regular files (skip symlinks - the manifest lists
    //    regular files only, so a symlink would always look "missing").
    const localFiles: Array<{ rel: string; abs: string; sig: StatSignature }> = [];
    const walk = async (dir: string): Promise<void> => {
      for (const dirent of await fsp.readdir(dir, { withFileTypes: true })) {
        const abs = nodePath.join(dir, dirent.name);
        if (dirent.isSymbolicLink()) continue;
        if (dirent.isDirectory()) { await walk(abs); continue; }
        if (!dirent.isFile()) continue;
        // bigint stats: nanosecond timestamps, and ino/dev without precision loss.
        const st = await fsp.stat(abs, { bigint: true });
        const rel = nodePath.relative(localRoot, abs).split(nodePath.sep).join("/");
        // Filtered BEFORE hashing, so an ignored file cannot perturb the
        // incremental diff - not merely skipped at upload time.
        if (options.ignore?.(rel)) continue;
        localFiles.push({
          rel, abs,
          sig: {
            size: Number(st.size),
            mtimeNs: String(st.mtimeNs),
            ctimeNs: String(st.ctimeNs),
            ino: String(st.ino),
            dev: String(st.dev),
            mode: Number(st.mode),
          },
        });
      }
    };
    await walk(localRoot);
    localFiles.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
    const walkMs = clock() - tWalk0;
    const tHash0 = clock();

    // 3. Diff local vs the REMOTE manifest -> the set to transfer.
    const cache = options.cache;
    const result: SyncDirResult = { sent: 0, skipped: 0, bytesSent: 0 };
    if (manifest.truncated) result.manifestTruncated = true;
    const changed: Array<{ rel: string; abs: string }> = [];

    // Hash with bounded concurrency, streaming each file rather than reading it
    // whole. Two distinct wins, and it is worth being precise about which:
    //
    //   - Streaming replaces `readFile`, which buffered an ENTIRE file in memory
    //     just to digest it - a 2 GB file meant a 2 GB allocation.
    //   - Concurrency overlaps the file I/O.
    //
    // It does NOT spread SHA-256 across cores: Node runs JS on one thread and
    // `hash.update()` is synchronous, so the CPU half stays serial. Real
    // multi-core hashing here would need worker_threads. (Python's hashlib
    // releases the GIL, so the same change there IS parallel on CPU.)
    const cacheFile = await statCachePath(localRoot, remoteRoot);
    const statCache = options.cache ? new Map() : await loadStatCache(cacheFile);
    const fresh = new Map<string, StatSignature & { hash: string }>();
    const hashes = new Array<string>(localFiles.length);
    let nextIndex = 0;
    const workers = Math.min(HASH_CONCURRENCY, localFiles.length);
    await Promise.all(
      Array.from({ length: workers }, async () => {
        for (;;) {
          const index = nextIndex++;
          const file = localFiles[index];
          if (!file) return;
          // Cheap change detection: if every stat field matches what we
          // recorded, the contents cannot have changed under us, so skip the
          // read entirely. This is the whole point of the cache - an untouched
          // tree is answered from stat alone.
          const persisted = statCache.get(file.rel);
          if (persisted && statSignaturesMatch(persisted, file.sig)) {
            hashes[index] = persisted.hash;
            fresh.set(file.rel, persisted);
            continue;
          }
          const cached = cache?.get(file.abs);
          if (cached && cached.size === file.sig.size
              && cached.mtimeMs === Number(BigInt(file.sig.mtimeNs) / 1_000_000n)) {
            hashes[index] = cached.hash;
            fresh.set(file.rel, { ...file.sig, hash: cached.hash });
            continue;
          }
          const hash = await new Promise<string>((resolve, reject) => {
            const hasher = createHash("sha256");
            const stream = fs.createReadStream(file.abs);
            stream.on("error", reject);
            stream.on("data", (chunk) => hasher.update(chunk));
            stream.on("end", () => resolve(hasher.digest("hex")));
          });
          cache?.set(file.abs, {
            size: file.sig.size,
            mtimeMs: Number(BigInt(file.sig.mtimeNs) / 1_000_000n),
            hash,
          });
          fresh.set(file.rel, { ...file.sig, hash });
          hashes[index] = hash;
        }
      }),
    );

    // Diff in the original (sorted) order so the tarball is reproducible and the
    // counters are deterministic regardless of which hash finished first.
    for (let index = 0; index < localFiles.length; index++) {
      const file = localFiles[index]!;
      const entry = remote.get(file.rel);
      if (entry?.hash === hashes[index] && syncMode(entry?.mode, windows) === syncMode(file.sig.mode, windows)) {
        result.skipped += 1;
        continue;
      }
      changed.push({ rel: file.rel, abs: file.abs });
      result.sent += 1;
      result.bytesSent += file.sig.size;
    }

    const hashMs = clock() - tHash0;
    const tUpload0 = clock();

    // 4. Upload the changed files in one batch. A failed operation is surfaced,
    //    and any omitted file is sent again on the next call.
    if (changed.length > 0) await this.uploadAndExtractTarball(changed, localRoot, remoteRoot, fsp);
    // Only after the upload succeeded - persisting earlier would record files
    // as synced that never made it.
    if (!options.cache) await saveStatCache(cacheFile, fresh);
    const round = (v: number) => Math.round(v * 10) / 10;
    result.timings = {
      manifestMs: round(manifestMs),
      walkMs: round(walkMs),
      hashMs: round(hashMs),
      uploadMs: round(clock() - tUpload0),
    };
    return result;
  }

  /** Fetch content hashes and permission bits under `path`. */
  private async remoteManifest(
    path: string,
  ): Promise<{ entries: Map<string, { hash: string; mode?: number }>; truncated: boolean }> {
    const payload = await this._client._request<{
      entries?: Array<{ path?: unknown; hash?: unknown; mode?: unknown }>;
      truncated?: unknown;
    }>(
      "POST",
      `${vmPath(this.id)}/sync`,
      { op: "manifest", path },
      this.baseUrl,
      { repeatable: true },
    );
    const out = new Map<string, { hash: string; mode?: number }>();
    if (Array.isArray(payload.entries)) {
      for (const entry of payload.entries) {
        if (entry && typeof entry.path === "string" && typeof entry.hash === "string") {
          out.set(entry.path, {
            hash: entry.hash,
            mode: typeof entry.mode === "number" && Number.isInteger(entry.mode) && entry.mode >= 0
              ? entry.mode & 0o7777 : undefined,
          });
        }
      }
    }
    // The server caps the walk (SYNC_MANIFEST_MAX_ENTRIES, 50_000) and reports
    // `truncated`. Past the cap every omitted file looks absent, so the diff
    // marks it changed and re-uploads it: correct, but it silently turns the
    // delta sync into a full sync on exactly the trees where the delta matters
    // most. Surfacing it lets the caller see that rather than wonder why a
    // "delta" sync moves the whole tree every time.
    return { entries: out, truncated: payload.truncated === true };
  }

  /**
   * Decide whether gzip earns its keep for this file set.
   *
   * Samples a few file prefixes rather than compressing the full input twice.
   * Small samples default to compression.
   */
  private async shouldCompress(
    changed: Array<{ rel: string; abs: string }>,
    fsp: typeof import("node:fs").promises,
  ): Promise<boolean> {
    const zlib = await import("node:zlib");
    const { promisify } = await import("node:util");
    const gzipAsync = promisify(zlib.gzip);

    let raw = 0;
    let compressed = 0;
    for (const file of changed.slice(0, 8)) {
      try {
        const handle = await fsp.open(file.abs, "r");
        try {
          const buffer = Buffer.alloc(128 * 1024);
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
          if (bytesRead === 0) continue;
          const chunk = buffer.subarray(0, bytesRead);
          raw += chunk.length;
          compressed += (await gzipAsync(chunk)).length;
        } finally {
          await handle.close();
        }
      } catch {
        // Unreadable sample file - the tar step will surface it if it matters.
      }
    }
    if (raw < COMPRESSION_SAMPLE_MIN_BYTES) return true;
    return compressed / raw < COMPRESSION_WORTH_IT_RATIO;
  }

  /** Upload the changed files as an archive and extract it in the VM. */
  private async uploadAndExtractTarball(
    changed: Array<{ rel: string; abs: string }>,
    localRoot: string,
    remoteRoot: string,
    fsp: typeof import("node:fs").promises,
  ): Promise<void> {
    const tar = await import("tar");
    const os = await import("node:os");
    const nodePath = await import("node:path");

    // Sample first to avoid recompressing data that is already compact.
    const compress = await this.shouldCompress(changed, fsp);
    const mode = compress ? "tar.gz" : "tar";
    const localTar = nodePath.join(os.tmpdir(), `arker-sync-${ulid()}.${mode}`);
    const windows = isWindowsPath(remoteRoot);
    try {
      await tar.create(
        { file: localTar, cwd: localRoot, gzip: compress },
        changed.map((entry) => entry.rel),
      );

      // A Windows guest has no /tmp; stage in its system temp directory.
      const remoteTar = windows
        ? `C:\\Windows\\Temp\\.arker-sync-${ulid()}.${mode}`
        : `/tmp/.arker-sync-${ulid()}.${mode}`;
      const handle = await fsp.open(localTar, "r");
      try {
        const { size } = await handle.stat();
        await this.syncWriteChunks(remoteTar, size, async (start, length) => {
          const buffer = Buffer.alloc(length);
          let offset = 0;
          while (offset < length) {
            const { bytesRead } = await handle.read(buffer, offset, length - offset, start + offset);
            if (bytesRead === 0) throw new ArkerError("internal", "sync upload source ended before its declared size", 0);
            offset += bytesRead;
          }
          return buffer;
        });
      } finally {
        await handle.close();
      }

      let cmd: string;
      if (windows) {
        cmd = windowsExtractCommand(remoteTar, remoteRoot);
      } else {
        // `set -e` + explicit rm: any extract failure exits non-zero; the
        // tarball is removed on success. Missing parent dirs are created by
        // mkdir/tar.
        const q = shellQuoteSingle;
        cmd =
          `set -e; mkdir -p ${q(remoteRoot)}; ` +
          `tar -xpf ${q(remoteTar)} -C ${q(remoteRoot)}; rm -f ${q(remoteTar)}`;
      }
      const res = await this.run(cmd);
      if (res.state === "failed" || res.exitCode !== 0) {
        const stderr = (res.stderr ?? "").slice(0, 300);
        throw new ArkerError(
          "internal",
          `syncDir tar extract failed (exit=${res.exitCode}, state=${res.state}): ${stderr}`,
          200,
        );
      }
    } finally {
      await fsp.unlink(localTar).catch(() => {});
    }
  }

  private async syncRead(path: string): Promise<Uint8Array> {
    const request: SyncReadOperationRequest = { op: "read", path };
    const response = await this._client._request<SyncReadInlineResponse | SyncReadPresignedResponse>(
      "POST",
      `${vmPath(this.id)}/sync`,
      request,
      this.baseUrl,
      { repeatable: true },
    );
    if ("content" in response) return decodeBytes(response.content, response.encoding);
    return this._client._call().run(async (signal) => {
      const signed = await this._client._fetch(response.presigned_url, { signal });
      if (!signed.ok) throw new ArkerError("internal", `signed GET failed: ${signed.status}`, signed.status);
      return new Uint8Array(await signed.arrayBuffer());
    });
  }

  private async syncWriteInline(path: string, data: Uint8Array, isSecret: boolean): Promise<void> {
    await this.syncWriteChunks(path, data.length, async (start, length) => data.subarray(start, start + length), isSecret);
  }

  private async syncWriteChunks(
    path: string, size: number, read: (start: number, length: number) => Promise<Uint8Array>, isSecret = false,
  ): Promise<void> {
    const uploadId = ulid();
    const sendChunk = async (start: number): Promise<SyncWriteResult> => {
      const end = Math.min(start + CHUNK_SIZE, size);
      const data = await read(start, end - start);
      return this.sendOneWrite({
        path, size, upload_id: uploadId, content: bytesToBase64(data),
        start, end, is_secret: isSecret,
      });
    };

    uploadsInProgress++;
    try {
      // The first chunk creates the upload, so the others start once it is accepted.
      let result = await sendChunk(0);
      if (size > CHUNK_SIZE) {
        const lastStart = (Math.ceil(size / CHUNK_SIZE) - 1) * CHUNK_SIZE;
        const inFlight = new Set<Promise<void>>();
        const errors: unknown[] = [];
        for (let start = CHUNK_SIZE; start < lastStart; start += CHUNK_SIZE) {
          // Several uploads at once are already parallel, so each then sends one chunk at a time.
          while (inFlight.size >= (uploadsInProgress > 1 ? 1 : UPLOAD_CONCURRENCY)) await Promise.race(inFlight);
          if (errors.length > 0) break;
          const chunk: Promise<void> = sendChunk(start)
            .then(() => {}, (error: unknown) => { errors.push(error); })
            .finally(() => inFlight.delete(chunk));
          inFlight.add(chunk);
        }
        await Promise.all(inFlight);
        if (errors.length > 0) throw errors[0];
        // The last chunk completes the file, so it is sent only when every other chunk is stored.
        result = await sendChunk(lastStart);
      }
      assertWriteComplete(result, "inline write");
    } finally {
      uploadsInProgress--;
    }
  }

  private async sendOneWrite(entry: SyncWriteEntry): Promise<SyncWriteResult> {
    let lastError: ArkerError | undefined;
    const attempts = this._client._retryAttempts();
    for (let attempt = 0; attempt < attempts; attempt++) {
      const request: SyncWriteOperationRequest = {
        op: "write",
        writes: [entry],
      };
      const response = await this._client._request<SyncWriteResponse>("POST", `${vmPath(this.id)}/sync`, request, this.baseUrl);
      const result = response.results[0];
      if (!result) throw new ArkerError("internal", "write response missing results[0]", 200);
      const error = result.error ?? undefined;
      if (!error) return result;
      lastError = serverError(error, 200, true);
      const work = recoveryWork(lastError);
      const again = lastError.code === "unavailable" && (work === undefined || work === "not_started");
      if (!again || attempt === attempts - 1) break;
      await this._client._call().sleep(this._client._retryDelay(attempt));
    }
    throw lastError ?? new ArkerError("internal", "write failed", 200);
  }

  /**
   * Update this VM's description, metadata, resources, autoscaling rules, SSH keys,
   * or network policy, or make it immutable, via `PATCH /v1/vms/{id}`. Returns the updated
   * `Vm`. A VM's pool is set when it is forked and never changes.
   *
   * Accepts either a `PatchVmRequest` or flat resource fields
   * (`{ vcpu, memory_mib, disk_mib, vgpu }`), which are folded into
   * `resources`.
   * `metadata` writes each key it names and keeps the rest; `null` removes a
   * key.
   * `policies` changes the VM's network policy: `rules` writes each rule by
   * id (`null` removes one) and keeps the rules it does not name; `secrets`
   * works the same way. An ordered `policies` list instead replaces the
   * network rules and keeps schedule rules, and `{ policies: [] }` removes
   * every network rule, which allows all traffic. Omit it to leave the
   * current policy unchanged.
   * `resources_autoscaling` sets a complete rule for each resource it names
   * and keeps the rules it does not name; `null` for a resource turns its
   * autoscaling off.
   *
   * `{ immutable: true }` freezes the VM for good: it can still be viewed,
   * listed, forked, and deleted, but anything that changes or starts it is
   * refused, and its forks are mutable. Send it alone. A running VM fails with
   * `resource_busy`; retry once it is idle.
   */
  async update(
    request:
      | PatchVmRequest
      | (ResourcesInput &
          Pick<
            PatchVmRequest,
            "description" | "metadata" | "ssh_public_keys" | "policies" | "immutable" | "resources_autoscaling"
          >),
  ): Promise<Vm> {
    const r = request as PatchVmRequest &
      ResourcesInput & { resources?: ResourcesInput | null };
    const resources =
      r.resources !== undefined ||
      (r.vcpu === undefined && r.memory_mib === undefined && r.disk_mib === undefined && r.vgpu === undefined)
        ? r.resources
        : { vcpu: r.vcpu, memory_mib: r.memory_mib, disk_mib: r.disk_mib, vgpu: r.vgpu };
    const body: PatchVmRequest = {
      description: r.description,
      metadata: r.metadata,
      resources,
      ssh_public_keys: r.ssh_public_keys,
      policies: r.policies && withoutReadOnlyPolicyFields(r.policies),
      immutable: r.immutable,
      resources_autoscaling: r.resources_autoscaling,
    };
    return this._client._request("PATCH", vmPath(this.id), body, this.baseUrl);
  }

  async delete(): Promise<DeleteVmResponse> {
    return this._client._request("DELETE", vmPath(this.id), undefined, this.baseUrl);
  }

  /**
   * Restart this VM from its disk. Running commands are cancelled, and anything
   * held only in memory is lost. Sessions keep their working directory and
   * exported environment variables. Resolves once the VM is ready.
   */
  async restart(): Promise<void> {
    await this._client._request("POST", `${vmPath(this.id)}/restart`, undefined, this.baseUrl);
  }

  /**
   * Read this VM's network policy document.
   */
  async getPolicies(): Promise<PolicyDoc> {
    return this._client._request<PolicyDoc>("GET", `${vmPath(this.id)}/policies`, undefined, this.baseUrl);
  }

  /**
   * Replace this VM's network rules with the ordered list in `doc`. Schedule
   * rules are kept, and so are secrets `doc` does not name. An empty doc
   * removes every network rule, which allows all traffic. To change rules by
   * id, use `update({ policies: { rules } })`. The response is the stored
   * policy document, including response-only hostname and warning fields.
   *
   *     await vm.setPolicies({
   *       policies: [
   *         { type: "outbound",
   *           match: { hosts: ["github.com"], ports: [443] },
   *           action: "allow" },
   *         { type: "outbound", action: "deny" },
   *       ],
   *     });
   */
  async setPolicies(doc: PolicyDoc): Promise<PolicyDoc> {
    return this._client._request<PolicyDoc>("PUT", `${vmPath(this.id)}/policies`, doc, this.baseUrl);
  }

  // ── Mounts: bindings of a filesystem into this VM at a path ────────
  async listMounts(opts: ListMountsOptions = {}): Promise<ListMountsResponse> {
    const query: ListMountsParameters = {
      cursor: opts.cursor, limit: opts.limit, filesystem_id: opts.filesystemId,
    };
    return this._client._request("GET", buildQuery(`${vmPath(this.id)}/mounts`, query), undefined, this.baseUrl);
  }

  async createMount(request: {
    filesystemId: MountCreateRequest["filesystem_id"];
    path?: MountCreateRequest["path"];
  }): Promise<Mount> {
    const body: MountCreateRequest = {
      filesystem_id: request.filesystemId,
      path: request.path,
    };
    return this._client._request<Mount>("POST", `${vmPath(this.id)}/mounts`, body, this.baseUrl);
  }

  async deleteMount(mountId: string): Promise<DeleteMountResponse> {
    return this._client._request("DELETE", `${vmPath(this.id)}/mounts/${pathSegment(mountId)}`, undefined, this.baseUrl);
  }

  // ── Runs ──────────────────────────────────────────────────────────
  async listRuns(opts: ListRunsOptions = {}): Promise<ListRunsResponse> {
    const query: ListRunsParameters = {
      cursor: opts.cursor, limit: opts.limit, state: opts.state,
      started_after: opts.startedAfter, started_before: opts.startedBefore, completed_after: opts.completedAfter,
    };
    return this._client._request("GET", buildQuery(`${vmPath(this.id)}/runs`, query), undefined, this.baseUrl);
  }

  /** Fetch a past run.
   *
   * `stdout`/`stderr` come back decoded, the same as {@link run}, alongside
   * `stdoutBytes`/`stderrBytes` for output that is not text. */
  async getRun(runId: string): Promise<RunRecord> {
    return decodeWireRun(
      await this._client._request<Run>(
        "GET",
        `${vmPath(this.id)}/runs/${pathSegment(runId)}`,
        undefined,
        this.baseUrl,
      ),
    );
  }

  async cancelRun(runId: string): Promise<CancelRunResponse> {
    return this._client._request("DELETE", `${vmPath(this.id)}/runs/${pathSegment(runId)}`, undefined, this.baseUrl);
  }

  // ── Sessions ──────────────────────────────────────────────────────
  async listSessions(opts: ListSessionsOptions = {}): Promise<ListSessionsResponse> {
    const query: ListSessionsParameters = {
      cursor: opts.cursor, limit: opts.limit, state: opts.state,
    };
    return this._client._request("GET", buildQuery(`${vmPath(this.id)}/sessions`, query), undefined, this.baseUrl);
  }

  async createSession(request: CreateSessionRequest = {}): Promise<Session> {
    return this._client._request("POST", `${vmPath(this.id)}/sessions`, request, this.baseUrl);
  }

  async getSession(sessionId: string): Promise<Session> {
    return this._client._request("GET", `${vmPath(this.id)}/sessions/${pathSegment(sessionId)}`, undefined, this.baseUrl);
  }

  async deleteSession(sessionId: string): Promise<DeleteSessionResponse> {
    return this._client._request("DELETE", `${vmPath(this.id)}/sessions/${pathSegment(sessionId)}`, undefined, this.baseUrl);
  }

  /**
   * Update a session via `PATCH /v1/vms/{id}/sessions/{sid}`: resize its PTY
   * (`cols`/`rows`) and/or set the idle `timeoutSecs`. Works whether or not a
   * PTY is currently attached - the REST equivalent of {@link PtyConnection.resize}
   * (which sends an in-band control frame on the live WebSocket).
   */
  async updateSession(
    sessionId: string,
    update: {
      cols?: PatchSessionRequest["cols"];
      rows?: PatchSessionRequest["rows"];
      timeoutSecs?: PatchSessionRequest["timeout_secs"];
    },
  ): Promise<PatchSessionResponse> {
    const request: PatchSessionRequest = {
      cols: update.cols,
      rows: update.rows,
      timeout_secs: update.timeoutSecs,
    };
    return this._client._request<PatchSessionResponse>(
      "PATCH",
      `${vmPath(this.id)}/sessions/${pathSegment(sessionId)}`,
      request,
      this.baseUrl,
    );
  }

  async connectPty(options: PtyConnectOptions = {}): Promise<PtyConnection> {
    if (this.pool_id) throw new Error("Pool VMs do not support interactive shells; use run instead.");
    const vm = this.forCall();
    const sessionId = options.sessionId ?? sessionIdFrom(await vm.createSession());
    const useTicket = options.useTicket ?? !isNodeRuntime();
    const params = {
      cols: options.cols,
      rows: options.rows,
      command: options.command,
      persist: options.persist,
      idle_timeout: options.idleTimeout,
    };
    let ticket: string | undefined;
    if (useTicket) {
      const response = await vm._client._request<PtyTicketResponse>(
        "POST",
        `${vmPath(this.id)}/sessions/${pathSegment(sessionId)}/pty-ticket`,
        {},
        this.baseUrl,
      );
      ticket = response.ticket;
    }
    const url = buildPtyWebSocketUrl(this.baseUrl, this.id, sessionId, { ...params, ticket });
    const factory = options.webSocketFactory ?? (useTicket ? browserPtyWebSocketFactory : nodePtyWebSocketFactory);
    const socket = await vm._client._call().run(async (signal) => {
      const opened = await factory(url, useTicket ? {} : { headers: this._client._authHeaders() });
      if (signal.aborted) opened.close();
      return opened;
    });
    return new PtyConnectionImpl(sessionId, socket);
  }
}

// ── Helpers ────────────────────────────────────────────────────────

function buildQuery(path: string, params: Record<string, unknown>): string {
  const usp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    if (typeof value === "object") {
      for (const [name, item] of Object.entries(value)) usp.append(`${key}[${name}]`, String(item));
    } else usp.append(key, String(value));
  }
  const qs = usp.toString();
  return qs ? `${path}?${qs}` : path;
}

function buildPtyWebSocketUrl(
  baseUrl: string,
  vmId: string,
  sessionId: string,
  params: ApiQuery<"attachSessionPty">,
): string {
  const url = new URL(`${normalizeBaseUrl(baseUrl)}${vmPath(vmId)}/sessions/${pathSegment(sessionId)}/pty`);
  if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol === "http:") url.protocol = "ws:";
  else throw new Error(`unsupported PTY WebSocket protocol: ${url.protocol}`);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    url.searchParams.set(key, String(value));
  }
  return url.toString();
}

function sessionIdFrom(session: Session): string {
  return session.session_id;
}

function isNodeRuntime(): boolean {
  return typeof process !== "undefined" && Boolean(process.versions?.node);
}

async function nodePtyWebSocketFactory(url: string, init: PtyWebSocketFactoryInit): Promise<PtyWebSocketLike> {
  const ws = await import("ws");
  return new ws.default(url, { headers: init.headers }) as unknown as PtyWebSocketLike;
}

function browserPtyWebSocketFactory(url: string): PtyWebSocketLike {
  if (typeof globalThis.WebSocket !== "function") {
    throw new Error("WebSocket is not available in this runtime");
  }
  return new globalThis.WebSocket(url);
}

class PtyConnectionImpl implements PtyConnection {
  readonly ready: Promise<void>;
  private readonly dataListeners = new Set<(data: Uint8Array) => void>();
  private readonly closeListeners = new Set<(event: PtyCloseEvent) => void>();
  private readonly errorListeners = new Set<(error: unknown) => void>();

  constructor(readonly sessionId: string, private readonly socket: PtyWebSocketLike) {
    try {
      socket.binaryType = "arraybuffer";
    } catch {
      // Some WebSocket implementations expose binaryType as read-only.
    }
    this.ready = waitForSocketOpen(socket);
    addSocketListener(socket, "message", (event) => {
      const data = messageData(event);
      if (data !== undefined) this.emitData(bytesFromMessageData(data));
    });
    addSocketListener(socket, "close", (event) => this.emitClose(closeEvent(event)));
    addSocketListener(socket, "error", (event) => this.emitError(event));
  }

  onData(listener: (data: Uint8Array) => void): () => void {
    this.dataListeners.add(listener);
    return () => this.dataListeners.delete(listener);
  }

  onClose(listener: (event: PtyCloseEvent) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  onError(listener: (error: unknown) => void): () => void {
    this.errorListeners.add(listener);
    return () => this.errorListeners.delete(listener);
  }

  send(data: PtyInput): void {
    this.socket.send(ptyInputBytes(data));
  }

  resize(cols: number, rows: number): void {
    this.socket.send(JSON.stringify({ type: "resize", cols: clampPtyDimension(cols), rows: clampPtyDimension(rows) }));
  }

  kill(): void {
    this.socket.send(JSON.stringify({ type: "kill" }));
  }

  close(code?: number, reason?: string): void {
    this.socket.close(code, reason);
  }

  private emitData(data: Uint8Array): void {
    for (const listener of this.dataListeners) listener(data);
  }

  private emitClose(event: PtyCloseEvent): void {
    for (const listener of this.closeListeners) listener(event);
  }

  private emitError(error: unknown): void {
    for (const listener of this.errorListeners) listener(error);
  }
}

function waitForSocketOpen(socket: PtyWebSocketLike): Promise<void> {
  if (socket.readyState === 1) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let removeOpen: (() => void) | undefined;
    let removeError: (() => void) | undefined;
    let removeClose: (() => void) | undefined;
    const cleanup = () => {
      removeOpen?.();
      removeError?.();
      removeClose?.();
    };
    removeOpen = addSocketListener(socket, "open", () => {
      cleanup();
      resolve();
    });
    removeError = addSocketListener(socket, "error", (event) => {
      cleanup();
      reject(event instanceof Error ? event : new Error("PTY WebSocket failed to open"));
    });
    removeClose = addSocketListener(socket, "close", (event) => {
      cleanup();
      const ev = closeEvent(event);
      reject(new Error(`PTY WebSocket closed before opening${ev.code ? ` (${ev.code})` : ""}`));
    });
  });
}

function addSocketListener(
  socket: PtyWebSocketLike,
  type: string,
  listener: (event: unknown) => void,
): () => void {
  if (socket.addEventListener) {
    socket.addEventListener(type, listener);
    return () => socket.removeEventListener?.(type, listener);
  }
  if (socket.on) {
    const nodeListener = (...args: unknown[]) => {
      if (type === "message") listener({ data: args[0] });
      else if (type === "close") listener({ code: args[0], reason: args[1] });
      else listener(args[0]);
    };
    socket.on(type, nodeListener);
    return () => socket.off?.(type, nodeListener);
  }
  return () => {};
}

function messageData(event: unknown): unknown {
  if (event && typeof event === "object" && "data" in event) {
    return (event as { data?: unknown }).data;
  }
  return undefined;
}

function closeEvent(event: unknown): PtyCloseEvent {
  if (!event || typeof event !== "object") return {};
  const raw = event as { code?: unknown; reason?: unknown };
  return {
    code: typeof raw.code === "number" ? raw.code : undefined,
    reason: typeof raw.reason === "string" ? raw.reason : undefined,
  };
}

function bytesFromMessageData(data: unknown): Uint8Array {
  if (typeof data === "string") return new TextEncoder().encode(data);
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (Array.isArray(data)) {
    const chunks = data.map(bytesFromMessageData);
    const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }
  return new Uint8Array();
}

function ptyInputBytes(data: PtyInput): Uint8Array | ArrayBuffer {
  if (typeof data === "string") return new TextEncoder().encode(data);
  return data;
}

function clampPtyDimension(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(1, Math.min(1000, Math.trunc(value)));
}

function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = trimTrailingSlashes(baseUrl.trim());
  if (!trimmed) throw new Error("baseUrl must not be empty");
  return trimmed;
}

function normalizePlacementLabel(name: "provider" | "region", value: string): string {
  const normalized = value.trim().toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(normalized)) {
    throw new Error(`${name} must be a valid DNS label`);
  }
  return normalized;
}

function computeBaseUrl(provider: string, region: string): string {
  // Regional endpoints encode the provider and region in the hostname.
  const normalizedProvider = normalizePlacementLabel("provider", provider);
  const normalizedRegion = normalizePlacementLabel("region", region);
  const placement = `${normalizedProvider}-${normalizedRegion}`;
  if (placement.length > 63) {
    throw new Error("provider and region produce a DNS label longer than 63 characters");
  }
  return `https://${placement}.arker.ai/api`;
}

function optionalComputeProvider(value: unknown): ComputeProvider | null {
  if (typeof value !== "string") return null;
  try {
    return normalizePlacementLabel("provider", value);
  } catch {
    return null;
  }
}

function normalizeRetry(retry: RetryOptions | false | undefined): RetryConfig {
  if (retry === false) {
    return { attempts: 1, baseDelayMs: 0, maxDelayMs: 0, jitterMs: 0 };
  }
  return {
    attempts: Math.max(1, Math.floor(retry?.attempts ?? DEFAULT_RETRY_ATTEMPTS)),
    baseDelayMs: Math.max(0, retry?.baseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS),
    maxDelayMs: Math.max(0, retry?.maxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS),
    jitterMs: Math.max(0, retry?.jitterMs ?? DEFAULT_RETRY_JITTER_MS),
    hintCapMs: retry?.maxDelayMs !== undefined ? Math.max(0, retry.maxDelayMs) : undefined,
  };
}

function env(name: string): string | undefined {
  const value = (globalThis as unknown as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name];
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function vmPath(vmId: string): string {
  return `/v1/vms/${pathSegment(vmId)}`;
}

function pathSegment(value: string): string {
  return encodeURIComponent(value);
}

function withoutUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutUndefined);
  if (!value || typeof value !== "object") return value;
  const output: JsonObject = {};
  for (const [key, entry] of Object.entries(value as JsonObject)) {
    if (entry !== undefined) output[key] = withoutUndefined(entry);
  }
  return output;
}

/** Terminal state for a finished run.
 *
 * A negative `exitCode` means no process status was obtained - the run was
 * killed or the compute was lost - which is `"failed"`. Keeps the synchronous
 * run result and `getRun()` reporting the same state for the same run. */
function terminalRunState(state: unknown, exitCode: number | null): string {
  if (exitCode !== null && exitCode < 0) return "failed";
  return typeof state === "string" ? state : "completed";
}

function parseRunResponse(payload: unknown): RunResult {
  const body = objectPayload(payload, "run response");
  if (typeof body.stdout === "string") {
    const stdout = stringValue(body.stdout, "run response.stdout");
    const stdoutEncoding = stringField(body.stdout_encoding, "run response.stdout_encoding");
    const stderr = stringValue(body.stderr, "run response.stderr");
    const stderrEncoding = stringField(body.stderr_encoding, "run response.stderr_encoding");
    const exitCode = body.exit_code === null ? null : numberField(body.exit_code, "run response.exit_code");
    return {
      type: "completed",
      runId: typeof body.run_id === "string" ? body.run_id : undefined,
      state: terminalRunState(body.state, exitCode),
      stdout: asText(decodeBytes(stdout, stdoutEncoding)),
      stderr: asText(decodeBytes(stderr, stderrEncoding)),
      stdoutBytes: decodeBytes(stdout, stdoutEncoding),
      stderrBytes: decodeBytes(stderr, stderrEncoding),
      exitCode,
      sessionId: typeof body.session_id === "string" ? body.session_id : null,
      failReason: typeof body.fail_reason === "string" ? body.fail_reason : null,
    };
  }
  if (typeof body.run_id === "string") {
    return {
      type: "background",
      runId: body.run_id,
      sessionId: typeof body.session_id === "string" ? body.session_id : null,
      state: typeof body.state === "string" ? body.state : "running",
    };
  }
  throw new ArkerError("internal", "unrecognized run response shape", 200);
}

/** Decode a wire run record into the public `Run`, converting `stdout`/`stderr`
 * from their encoded strings to bytes. The single boundary where the
 * run-status wire shape becomes a caller-facing one. */
/** Decode command output for the caller-facing `stdout`/`stderr`.
 *
 * Never throws - `TextDecoder` is non-fatal, so bytes that are not valid UTF-8
 * become U+FFFD. Defined once so the conversion cannot drift between result
 * types. */
function asText(data: Uint8Array): string {
  return new TextDecoder().decode(data);
}

function decodeWireRun(wire: Run): RunRecord {
  const stdoutBytes = decodeBytes(wire.stdout, wire.stdout_encoding);
  const stderrBytes = decodeBytes(wire.stderr, wire.stderr_encoding);
  return {
    ...wire,
    stdout: asText(stdoutBytes),
    stderr: asText(stderrBytes),
    stdoutBytes,
    stderrBytes,
  };
}

interface RunOutputCursor {
  emitted: Uint8Array;
  replaced: boolean;
}

function runOutputDelta(
  cursor: RunOutputCursor,
  current: Uint8Array,
  terminal: boolean,
  completed: boolean,
): Uint8Array {
  const { emitted } = cursor;
  const sharedLength = Math.min(emitted.length, current.length);
  if ((terminal && completed && current.length < emitted.length)
      || !emitted.subarray(0, sharedLength).every((byte, index) => byte === current[index])) {
    cursor.replaced = true;
  }
  if (cursor.replaced) return terminal ? current : new Uint8Array(0);
  if (current.length <= emitted.length) return new Uint8Array(0);
  cursor.emitted = current;
  return current.subarray(emitted.length);
}

/** Project a terminal run-status (`Run`) into the `CompletedRunResult` shape
 * that a synchronous run() resolves to. The stored run carries no memory
 * override fields, so those stay undefined.
 *
 * `run.stdout`/`run.stderr` are already bytes - decoded at the wire boundary -
 * so they pass through untouched. */
function runToCompletedResult(run: RunRecord): CompletedRunResult {
  return {
    type: "completed",
    runId: run.run_id,
    state: run.state,
    stdout: run.stdout,
    stderr: run.stderr,
    stdoutBytes: run.stdoutBytes,
    stderrBytes: run.stderrBytes,
    exitCode: run.exit_code,
    failReason: run.fail_reason ?? null,
    sessionId: run.session_id ?? null,
  };
}

interface RequestOptions {
  /** Sent as `Idempotency-Key`, the same on every attempt. */
  key?: string;
  queueingSecs?: number | null;
  /** Set on a POST that cannot act twice: it only reads, or its key names the VM it made. */
  repeatable?: boolean;
}

async function requestJson<T>(
  method: HttpMethod,
  url: string,
  body: unknown,
  requestHeaders: Record<string, string>,
  fetchImpl: FetchLike,
  http2: boolean,
  retry: RetryConfig,
  call: Call,
  { key, queueingSecs, repeatable = method === "GET" }: RequestOptions = {},
): Promise<T> {
  const headers = { ...requestHeaders };
  if (key) headers["Idempotency-Key"] = key;
  let requestBody: string | undefined;
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    requestBody = JSON.stringify(withoutUndefined(body));
  }

  // queueing_timeout swaps the retry budget from attempt count to wall-clock
  // window; retry: false (attempts = 1) still means exactly one request.
  const queueingDeadline =
    queueingSecs && queueingSecs > 0 && retry.attempts > 1
      ? Date.now() + queueingSecs * 1000
      : undefined;

  for (let attempt = 0; ; attempt++) {
    if (queueingDeadline !== undefined && attempt > 0 && isObject(body)) {
      // Retries re-send the remaining window.
      const remainingSecs = Math.max(
        1,
        Math.ceil((queueingDeadline - Date.now()) / 1000),
      );
      requestBody = JSON.stringify(
        withoutUndefined({ ...body, queueing_timeout: remainingSecs }),
      );
    }
    let error: ArkerError;
    let sendAgain = repeatable;
    try {
      const { status, ok, text } = await call.run(
        (signal) => sendRequest(url, { method, headers, body: requestBody, signal }, fetchImpl, http2),
        REQUEST_TIMEOUT_MS,
      );
      const payload = parseJson(text);
      const refusal = extractError(payload, status);
      if (ok && !refusal && isObject(payload)) return payload as T;
      error = refusal ?? new ArkerError(
        "internal",
        ok ? "response must be a JSON object" : text.slice(0, 300) || `HTTP ${status}`,
        status,
      );
      // Every SDK follows this rule; tests/request-cases.json is the shared definition.
      sendAgain = isRetryable(error)
        && (repeatable || neverStarted(error) || (Boolean(key) && recoveryWork(error) === undefined));
    } catch (cause) {
      if (call.ended) throw cause;
      error = unansweredError(method, url, repeatable, key, cause);
    }
    const delay = retryDelay(retry, attempt, error);
    if (!sendAgain || !canRetryAgain(retry, attempt, queueingDeadline, delay)) throw error;
    await call.sleep(delay);
  }
}

/** No window: the attempt count is the budget. With one: the retry's sleep
 * must still land inside the window. */
function canRetryAgain(
  retry: RetryConfig,
  attempt: number,
  queueingDeadline: number | undefined,
  delayMs: number,
): boolean {
  if (queueingDeadline !== undefined) return Date.now() + delayMs < queueingDeadline;
  return attempt < retry.attempts - 1;
}

/** A policy read back (`vm.policies`) also reports fields an update refuses. */
function withoutReadOnlyPolicyFields(policies: PolicyUpdate): PolicyUpdate {
  const { hostname: _h, mitm_domains: _m, warnings: _w, ...update } = policies as PolicyUpdate & Partial<PolicyDoc>;
  // A policy read back masks its secrets as `***`, which a write refuses;
  // leaving them out keeps them as they are.
  if (update.secrets) {
    update.secrets = Object.fromEntries(Object.entries(update.secrets).filter(([, value]) => value !== "***"));
  }
  return update;
}

function parseJson(text: string): unknown {
  if (!text) return {};
  try { return JSON.parse(text) as unknown; } catch { return undefined; }
}

function serverError(raw: unknown, status: number, file = false): ArkerError {
  if (!isObject(raw) || typeof raw.code !== "string" || typeof raw.message !== "string") {
    return new ArkerError("internal", "Malformed API error response", status, undefined, raw);
  }
  const body = file ? (validateFileError(raw) ? raw : undefined) : (validateHttpError(raw) ? raw : undefined);
  return new ArkerError(String(raw.code), String(raw.message), status, body, raw);
}

function extractError(payload: unknown, status: number): ArkerError | undefined {
  if (!isObject(payload) || Object.keys(payload).length !== 1 || !isObject(payload.error)) return undefined;
  const raw = payload.error;
  if (typeof raw.code !== "string" || typeof raw.message !== "string") return undefined;
  return serverError(raw, status);
}

/** Seconds the server asked us to wait, or undefined if it did not say usefully. */
function wireRetryAfter(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 4294967295) return undefined;
  return value;
}

// Read from the raw envelope: the hint is on every typed error, including
// codes newer than the schema this SDK validates bodies against.
function retryAfterHint(error?: ArkerError): number | undefined {
  const envelope = error?.raw ?? error?.body;
  return isObject(envelope) ? wireRetryAfter(envelope.retry_after_seconds) : undefined;
}

/** Whether the same request could succeed later. */
function isRetryable(error: ArkerError): boolean {
  // A 409 is worth repeating only when the server says when to try again.
  if (error.status === 409) return retryAfterHint(error) !== undefined;
  if (error.status === 429) return error.code !== "quota_exceeded";
  return error.status === 408 || error.status >= 500;
}

/** The API's word on whether the failed request did any work, if it says. */
function recoveryWork({ raw }: ArkerError): unknown {
  return isObject(raw) && isObject(raw.recovery) ? raw.recovery.work : undefined;
}

/** Whether the API says the request did no work. */
function neverStarted(error: ArkerError): boolean {
  const details = isObject(error.raw) && isObject(error.raw.details) ? error.raw.details : {};
  return recoveryWork(error) === "not_started"
    || error.code === "request_timeout"
    || (error.code === "rate_limited" && details.limiter === "arker");
}

function retryDelay(retry: RetryConfig, attempt: number, error?: ArkerError): number {
  // The server's hint beats backoff, bounded by an explicitly configured
  // maxDelayMs - the caller's latency budget outranks the server. The DEFAULT
  // max only shapes backoff; applying it here would neuter real capacity waits.
  const hint = retryAfterHint(error);
  if (hint !== undefined) {
    return Math.min(hint * 1000, retry.hintCapMs ?? Number.POSITIVE_INFINITY) + jitter(retry.jitterMs);
  }
  const base = Math.min(retry.maxDelayMs, retry.baseDelayMs * 2 ** attempt);
  return base + jitter(retry.jitterMs);
}

/** The error for a request that got no usable answer. */
function unansweredError(
  method: HttpMethod, url: string, repeatable: boolean, key: string | undefined, cause: unknown,
): ArkerError {
  const detail = cause instanceof Error ? cause.message : String(cause);
  if (repeatable && !key) return new ArkerError("unavailable", detail, 0);
  return new ArkerError(
    "unavailable",
    `Network failure during ${method} ${new URL(url).pathname}. The operation outcome is unknown. ` +
      (key ? "Retry with the same idempotency key, or reconcile" : "Reconcile") +
      ` the resource state before a manual retry. Transport error: ${detail}`,
    0,
  );
}

/** Runs the part of a call that sends `key`, and reports the key on its error. */
async function reportingKey<T>(key: string | undefined, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (key && error instanceof ArkerError) error.idempotencyKey ??= key;
    throw error;
  }
}

function jitter(maxMs: number): number { return Math.floor(Math.random() * (maxMs + 1)); }

function checkedTimeout(ms: number | undefined): number | undefined {
  if (ms !== undefined && !(ms > 0)) throw new Error("callTimeoutMs must be greater than 0");
  return ms;
}

/** Rejects with the signal's reason once it aborts. */
function whenAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

/** The time limit and cancel signal of one call, which all its requests and waits share. */
class Call {
  /** Why the call stopped, once its limit passed or the caller cancelled it. */
  ended?: ArkerError;
  private readonly deadline: number;

  constructor(private readonly timeoutMs = Infinity, private readonly cancel?: AbortSignal) {
    this.deadline = Date.now() + timeoutMs;
  }

  /** Runs `step` for at most `limitMs`. Rejects at once when it has to stop, even if `step` ignores its signal. */
  async run<T>(step: (signal: AbortSignal) => Promise<T>, limitMs = Infinity): Promise<T> {
    const controller = new AbortController();
    const left = this.deadline - Date.now();
    const end = (code: string, why: string, cause?: unknown) => controller.abort(this.ended ??= new ArkerError(
      code, `${why}; work it started may continue server-side`, 0, undefined, undefined, { cause },
    ));
    const onCancel = () => end("cancelled", "the caller cancelled the call", this.cancel?.reason);
    const onTimeout = () => {
      if (left <= limitMs) end("timeout", `the call took longer than its limit of ${this.timeoutMs} ms`);
      else controller.abort(new Error(`no answer within ${limitMs / 1000} s`));
    };
    if (this.cancel?.aborted) onCancel();
    else if (left <= 0) onTimeout();
    controller.signal.throwIfAborted();

    const wait = Math.min(left, limitMs);
    const timer = wait < Infinity ? setTimeout(onTimeout, Math.min(wait, MAX_TIMER_MS)) : undefined;
    this.cancel?.addEventListener("abort", onCancel);
    try {
      return await Promise.race([whenAborted(controller.signal), step(controller.signal)]);
    } finally {
      clearTimeout(timer);
      this.cancel?.removeEventListener("abort", onCancel);
    }
  }

  sleep(ms: number): Promise<void> {
    return this.run((signal) => new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal.addEventListener("abort", () => clearTimeout(timer));
    }));
  }
}

function objectPayload(value: unknown, context: string): JsonObject {
  if (!isObject(value)) throw new ArkerError("internal", `${context} must be an object`, 200);
  return value;
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringField(value: unknown, context: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ArkerError("internal", `${context} must be a non-empty string`, 200);
  }
  return value;
}

function stringValue(value: unknown, context: string): string {
  if (typeof value !== "string") throw new ArkerError("internal", `${context} must be a string`, 200);
  return value;
}

function numberField(value: unknown, context: string): number {
  if (typeof value !== "number") throw new ArkerError("internal", `${context} must be a number`, 200);
  return value;
}

function assertWriteComplete(result: SyncWriteResult, context: string): void {
  if (result.complete && result.written) return;
  throw new ArkerError("internal", `${context} did not complete`, 200);
}

function ulid(): string {
  const time = BigInt(Date.now()) & ((1n << 48n) - 1n);
  const rand = Uint8Array.from({ length: 10 }, () => Math.random() * 256);
  // Node 18 has no global `crypto`, and every fork needs an id.
  globalThis.crypto?.getRandomValues(rand);
  let raw = (time << 80n) | rand.reduce((acc, byte) => (acc << 8n) | BigInt(byte), 0n);
  const out: string[] = [];
  for (let i = 0; i < 26; i++) {
    out.push(ULID_ALPHABET[Number(raw & 31n)]!);
    raw >>= 5n;
  }
  return out.reverse().join("");
}

function decodeBytes(text: string, encoding: string): Uint8Array {
  if (encoding === "base64") return base64ToBytes(text);
  return new TextEncoder().encode(text);
}

function bytesToBase64(data: Uint8Array): string {
  const buffer = bufferConstructor();
  if (buffer) return buffer.from(data).toString("base64");
  let binary = "";
  for (let offset = 0; offset < data.length; offset += 0x8000) {
    const chunk = data.subarray(offset, offset + 0x8000);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

/** Result of {@link VM.syncDir}. */
export interface SyncDirResult {
  /** Files uploaded (new or changed on the VM). */
  sent: number;
  /** Files already up-to-date on the VM (skipped). */
  skipped: number;
  /** Total uncompressed bytes of the uploaded files. */
  bytesSent: number;
  /**
   * True when the VM's manifest hit the server's entry cap (50,000 files) and
   * was truncated. Everything beyond the cap is invisible to the diff, so it is
   * treated as changed and re-uploaded - the sync stays CORRECT but stops being
   * a delta. If you see this, split the sync into subdirectories.
   */
  manifestTruncated?: boolean;
  /** Wall-clock ms per phase. Useful when a sync is slower than expected:
   * `hash` dominating means the caller is not reusing a `cache`, since an
   * uncached call re-reads and re-hashes every file in the tree. */
  timings?: { manifestMs: number; walkMs: number; hashMs: number; uploadMs: number };
}

/** Options for {@link VM.syncDir}. */
export interface SyncDirOptions {
  /** Caller-owned accelerator cache: absolute local path -> {size, mtimeMs, hash}.
   * Reused across calls it skips re-hashing files whose (size, mtime) are
   * unchanged. Pure optimization - it never affects which files are sent. */
  cache?: Map<string, { size: number; mtimeMs: number; hash: string }>;

  /** Skip the remote manifest round-trip and send everything.
   *
   * Set this when the destination is known to be empty, such as immediately
   * after a fork.
   *
   * Safe by construction: an empty manifest means "send everything", which is
   * what a first sync does anyway. Setting it wrongly re-sends files that were
   * already there - wasteful, never incorrect. */
  assumeEmpty?: boolean;
}

/** POSIX-single-quote a string so it is safe inside a `/bin/sh` command. */
function shellQuoteSingle(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

/** Whether a remote path names a Windows drive (`C:\...` or `C:/...`) or a UNC
 *  share (`\\server\share`). The VM record has no OS field, so syncDir reads a
 *  Windows guest from the path's shape. */
function isWindowsPath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
}

/** The permission bits syncDir compares for a file. A Windows VM keeps no POSIX
 *  permission bits after tar.exe extracts, so on Windows only file content is
 *  compared. */
function syncMode(mode: number | undefined, windows: boolean): number | undefined {
  if (mode === undefined || windows) return undefined;
  return mode & 0o7777;
}

/** The command that extracts `remoteTar` into `remoteRoot` in a Windows guest.
 *
 *  A Windows VM runs commands through cmd.exe, so the work is a PowerShell
 *  script handed over as base64 (`-EncodedCommand`, UTF-16LE) and cmd.exe
 *  interprets nothing inside it. `tar.exe` is the archive tool that ships with
 *  Windows and reads both .tar and .tar.gz. The script keeps a native
 *  command's stderr warning from failing a good extract: a global
 *  `$ErrorActionPreference='Stop'` lets Windows PowerShell 5.1 turn
 *  redirected stderr into a terminating NativeCommandError. */
function windowsExtractCommand(remoteTar: string, remoteRoot: string): string {
  // PowerShell also treats the typographic single quotes as string delimiters,
  // so double each of them along with the ASCII apostrophe.
  const quote = (value: string) => "'" + value.replace(/['\u2018\u2019\u201a\u201b]/g, (c) => c + c) + "'";
  const script = [
    "$ProgressPreference='SilentlyContinue'",
    `try { [void][IO.Directory]::CreateDirectory(${quote(remoteRoot)}) } ` +
      "catch { [Console]::Error.WriteLine($_); exit 1 }",
    `tar.exe -xpf ${quote(remoteTar)} -C ${quote(remoteRoot)}`,
    "if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
    `Remove-Item -LiteralPath ${quote(remoteTar)} -Force -ErrorAction Stop`,
  ].join("; ");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return `powershell.exe -NoProfile -NonInteractive -EncodedCommand ${encoded}`;
}

function base64ToBytes(text: string): Uint8Array {
  const buffer = bufferConstructor();
  if (buffer) {
    const decoded = buffer.from(text, "base64");
    return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
  }
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function bufferConstructor(): BufferConstructorLike | undefined {
  return (globalThis as unknown as { Buffer?: BufferConstructorLike }).Buffer;
}

// ── Transport ───────────────────────────────────────────────────────

interface TransportInit {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
}

interface TransportResponse {
  status: number;
  ok: boolean;
  text: string;
}

type Http2Module = typeof import("node:http2");
type Http2Session = ReturnType<Http2Module["connect"]>;

let http2Module: Promise<Http2Module | null> | undefined;
function loadHttp2(): Promise<Http2Module | null> {
  return (http2Module ??= (async () => {
    const proc = (globalThis as unknown as { process?: { versions?: { node?: string } } }).process;
    if (!proc?.versions?.node) return null;
    try {
      return (await import(/* webpackIgnore: true */ /* @vite-ignore */ "node:http2")) as Http2Module;
    } catch {
      return null;
    }
  })());
}

const BUN_RUNTIME = Boolean((globalThis as unknown as {
  process?: { versions?: { bun?: string } };
}).process?.versions?.bun);

// Node advertises a 64 KiB receive window by default, so a large response body
// drains one window per round trip. Raise it for each stream and for the session.
// Every request reads its body as it arrives and keeps all of it, so the window
// changes how fast a body arrives, not how much of it is held.
const HTTP2_RECEIVE_WINDOW_BYTES = 16 * 1024 * 1024;

// Node drops responses once a session has queued more than 10 MB. A request body is
// written in pieces of this size as its stream drains, so that many parallel uploads
// stay under that limit.
const HTTP2_WRITE_BYTES = 16 * 1024;

// One HTTP/2 session per origin; concurrent requests multiplex over it as streams.
// Protocol negotiation completes before any application request is sent. A TLS
// handshake that selected h2 via ALPN is proof enough, a round trip before the
// server's SETTINGS arrive. Cleartext, or a TLS server that ignores ALPN, has no
// such proof, so it waits for SETTINGS.
class Http2Connection {
  /** Whether the origin speaks HTTP/2. */
  private readonly negotiated: Promise<boolean>;
  private requests = 0;
  /** Set when a request got no answer: the connection may be dead. */
  private suspect = false;
  private readonly session: Http2Session;

  constructor(http2: Http2Module, origin: string) {
    this.session = http2.connect(origin, { settings: { initialWindowSize: HTTP2_RECEIVE_WINDOW_BYTES } });
    this.session.on("error", () => {});
    // Node has no connect option for the session window and rejects the call before
    // the socket connects. Every request waits for "connect", so none starts before it.
    // Bun stops delivering a body past 64 KiB once the session window is raised.
    if (!BUN_RUNTIME) {
      this.session.once("connect", () => this.session.setLocalWindowSize(HTTP2_RECEIVE_WINDOW_BYTES));
    }
    this.negotiated = new Promise((resolve) => {
      this.session.once("connect", () => { if (this.session.alpnProtocol === "h2") resolve(true); });
      this.session.once("remoteSettings", () => resolve(true));
      this.session.once("error", () => resolve(false));
      this.session.once("close", () => resolve(false));
    });
  }

  get usable(): boolean {
    return !this.suspect && !this.session.closed && !this.session.destroyed;
  }

  /** The answer, or undefined when the origin does not speak HTTP/2, so nothing was sent. */
  async request(path: string, init: TransportInit): Promise<TransportResponse | undefined> {
    // Ref the socket only while requests are in flight, so a pending request keeps
    // the process alive but an idle connection still lets it exit.
    if (this.requests++ === 0) this.session.ref();
    try {
      const negotiated = await Promise.race([whenAborted(init.signal), this.negotiated]);
      return negotiated ? await this.exchange(path, init) : undefined;
    } catch (error) {
      this.suspect = true;
      throw error;
    } finally {
      // The requests still running on a suspect connection may yet be answered.
      if (--this.requests === 0) {
        this.session.unref();
        if (this.suspect) this.session.destroy();
      }
    }
  }

  private exchange(path: string, { method, headers, body, signal }: TransportInit): Promise<TransportResponse> {
    const bytes = Buffer.from(body ?? "");
    return new Promise<TransportResponse>((resolve, reject) => {
      const stream = this.session.request({
        ...headers,
        ...(body === undefined ? {} : { "content-length": String(bytes.length) }),
        ":method": method,
        ":path": path,
      });
      signal.addEventListener("abort", () => stream.destroy(signal.reason));
      let status = 0;
      let length: number | undefined;
      const chunks: Uint8Array[] = [];
      stream.on("response", (responseHeaders) => {
        status = Number(responseHeaders[":status"]) || 0;
        if (responseHeaders["content-length"] !== undefined) length = Number(responseHeaders["content-length"]);
      });
      stream.on("data", (chunk: Uint8Array) => chunks.push(chunk));
      stream.on("end", () => {
        const received = Buffer.concat(chunks);
        // A reset stream also ends, with whatever part of the body had arrived.
        const complete = length === undefined ? !stream.rstCode : received.length === length;
        if (status === 0 || !complete) {
          reject(new Error("HTTP/2 stream ended before the whole response"));
          return;
        }
        resolve({ status, ok: status >= 200 && status < 300, text: received.toString("utf8") });
      });
      stream.on("error", reject);
      let sent = 0;
      const send = () => {
        while (bytes.length - sent > HTTP2_WRITE_BYTES) {
          if (!stream.write(bytes.subarray(sent, (sent += HTTP2_WRITE_BYTES)))) {
            stream.once("drain", send);
            return;
          }
        }
        stream.end(bytes.length === 0 ? undefined : bytes.subarray(sent));
      };
      send();
    });
  }
}

const http2Connections = new Map<string, Http2Connection | null>(); // null => origin known not to speak HTTP/2

async function sendRequest(
  url: string,
  init: TransportInit,
  fetchImpl: FetchLike,
  http2Enabled: boolean,
): Promise<TransportResponse> {
  const http2 = http2Enabled ? await loadHttp2() : null;
  const target = http2 ? new URL(url) : undefined;
  let connection = target && http2Connections.get(target.origin);
  if (http2 && target && connection !== null) {
    if (!connection?.usable) {
      connection = new Http2Connection(http2, target.origin);
      http2Connections.set(target.origin, connection);
    }
    const answer = await connection.request(`${target.pathname}${target.search}`, init);
    if (answer) return answer;
  }
  const response = await fetchImpl(url, init);
  // Do not cache HTTP/1 until it returns a response.
  if (target && connection && http2Connections.get(target.origin) === connection) {
    http2Connections.set(target.origin, null);
  }
  return { status: response.status, ok: response.ok, text: await response.text() };
}
