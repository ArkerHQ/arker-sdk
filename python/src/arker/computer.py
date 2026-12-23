"""Arker Python SDK.

A small wrapper around the VM API. Configure a region for the standard Arker
endpoints, or pass base_url directly for a custom endpoint.
"""

from __future__ import annotations

import atexit
import base64
import contextlib
import copy
import dataclasses
import gzip
import hashlib
import json
import math
import os
import re
import secrets
import shlex
import tarfile
import tempfile
import threading
import time
import types
import urllib.parse
import warnings
from collections.abc import Callable, Iterator, Sequence
from concurrent.futures import Future, ThreadPoolExecutor
from concurrent.futures import TimeoutError as FutureTimeoutError
from importlib.resources import files as package_files
from typing import (
    Any,
    Literal,
    TypeVar,
    Union,
    get_args,
    get_origin,
    get_type_hints,
)

import httpx2 as httpx
from jsonschema import Draft202012Validator, FormatChecker
from jsonschema.exceptions import ValidationError as SchemaValidationError
from pydantic import TypeAdapter, ValidationError

from ._version import __version__
from .generated.api_models import (
    ApiKeyScope,
    BackgroundRunResponse,
    CancelRunResponse,
    CompletedRunResponse,
    CreatedApiKey,
    CreatePoolRequest,
    CreateSessionRequest,
    DeleteFilesystemResponse,
    DeleteMountResponse,
    DeleteSessionResponse,
    DeleteVmResponse,
    ErrorBody,
    Filesystem,
    FilesystemCreateRequest,
    ListApiKeysResponse,
    ListFilesystemsParameters,
    ListFilesystemsResponse,
    ListMountsParameters,
    ListMountsResponse,
    ListOrgRunsParameters,
    ListOrgRunsResponse,
    ListPoolsParameters,
    ListPoolsResponse,
    ListPoolWorkersResponse,
    ListRegionsResponse,
    ListRunsParameters,
    ListRunsResponse,
    ListSessionsParameters,
    ListSessionsResponse,
    ListVmsParameters,
    Mount,
    MountCreateRequest,
    PatchSessionRequest,
    PatchSessionResponse,
    PatchVmRequest,
    PolicyDoc,
    PolicyUpdate,
    Pool,
    PoolCommitment,
    PtyTicketResponse,
    ResourcesAutoscalingUpdate,
    ResourcesInput,
    RetirePoolWorkerResponse,
    Run,
    RunRequest,
    RunResponse,
    Session,
    SyncChunkWrite,
    SyncFileError,
    SyncManifestOperationRequest,
    SyncManifestResponse,
    SyncReadInlineResponse,
    SyncReadOperationRequest,
    SyncReadPresignedResponse,
    SyncReadResponse,
    SyncWriteEntry,
    SyncWriteOperationRequest,
    SyncWriteResponse,
    SyncWriteResult,
    UpdatePoolRequest,
    Vm,
    VmNetwork,
    VmResources,
    WhoamiResponse,
)

Model = TypeVar("Model")


class _UnsetType:
    pass


class _ExplicitNullType:
    pass


_UNSET = _UnsetType()
_EXPLICIT_NULL = _ExplicitNullType()

CHUNK_SIZE = 4 * 1024 * 1024
# Below this a compressibility sample is not worth taking; above it sync_dir
# samples before choosing tar vs tar.gz.
COMPRESSION_SAMPLE_MIN_BYTES = 256 * 1024
# Compress only when the sample shrinks enough to offset processing overhead.
COMPRESSION_WORTH_IT_RATIO = 0.9

# Files hashed concurrently in sync_dir. hashlib releases the GIL, so this is
# real CPU parallelism; bounded to keep open file descriptors sane.
HASH_CONCURRENCY = 8

# Org id for callers that explicitly select an Arker-owned public source.
ARKER_ORG_ID = "ArkerHQ"

DEFAULT_RETRY_ATTEMPTS = 4
DEFAULT_RETRY_BASE_DELAY_S = 0.2
DEFAULT_RETRY_MAX_DELAY_S = 2.0
DEFAULT_RETRY_JITTER_S = 0.05
# ── Synchronous run() auto-poll ────────────────────────────────────
# When a run outlives its server-side sync window (``time_to_background``),
# the API hands back a background ack carrying a run_id. For a synchronous
# caller (one that did not ask to background) run() then polls get_run()
# under the hood until the run reaches a terminal state and returns the
# completed run - so the caller transparently gets the final result.
RUN_POLL_INITIAL_S = 0.5
RUN_POLL_MAX_S = 3.0
RUN_POLL_BACKOFF = 1.5
# Slack beyond the run's kill bound before we stop polling and raise a timeout.
RUN_POLL_MARGIN_S = 30.0
# An unbounded wait is not an infinite one. What still ends it is the SERVICE
# becoming unreachable: this many CONSECUTIVE failed status checks. Any
# answered check resets the counter (a run reported as still ``running`` is a
# successful check), so a long-running command and a transient network blip
# both survive; only a service that has stopped responding raises.
RUN_POLL_MAX_CONSECUTIVE_FAILURES = 10


def run_poll_budget_s(timeout: int | None) -> float | None:
    """How long run()'s poll may wait for a backgrounded run, in seconds -
    ``None`` for no limit.

    An unset or ``0`` timeout is unbounded server-side, so the poll is
    unbounded too: giving up at a client-side deadline the caller never asked
    for would abandon a run that is still going.
    """
    if timeout is None or timeout <= 0:
        return None
    return timeout + RUN_POLL_MARGIN_S


# Terminal run states - RunState ("pending" | "running" | "completed" |
# "failed" | "cancelled") minus the two NON-terminal states, "pending" and
# "running". A run is "pending" while it waits behind an earlier run on the
# same session; a poller must keep polling through it. Anything not in this
# set is treated as non-terminal, so an unknown future state degrades to
# "keep polling" rather than a false completion.
TERMINAL_RUN_STATES = frozenset({"completed", "failed", "cancelled"})
# The contract's longest sync window (`time_to_background`). A request must
# outlive it and the wait for a VM that is being recovered, or it is given up on
# just as the background ack arrives and run() never gets to poll.
MAX_TIME_TO_BACKGROUND_S = 300
VM_RECOVERY_S = 60
REQUEST_TIMEOUT_S = MAX_TIME_TO_BACKGROUND_S + VM_RECOVERY_S
PTY_CONNECT_TIMEOUT_S = 30.0
CLOCK_RESOLUTION_S = time.get_clock_info("monotonic").resolution
ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
ComputeProvider = str
DEFAULT_CONTROL_BASE_URL = "https://arker.ai/api"


@dataclasses.dataclass(frozen=True)
class RetryOptions:
    attempts: int = DEFAULT_RETRY_ATTEMPTS
    base_delay_s: float = DEFAULT_RETRY_BASE_DELAY_S
    # Caps backoff delays; when set explicitly, also caps a server retry_after
    # hint. None = the default backoff cap, which does not bound the hint.
    max_delay_s: float | None = None
    jitter_s: float = DEFAULT_RETRY_JITTER_S


# ── Resources ───────────────────────────────────────────────────────


@dataclasses.dataclass(frozen=True)
class VmList:
    vms: list[VM]
    next_cursor: str | None = None

    @property
    def items(self) -> list[VM]:
        return self.vms

    @property
    def total(self) -> int:
        return len(self.vms)

    def __iter__(self):
        return iter(self.vms)

    def __len__(self) -> int:
        return len(self.vms)


def _as_text(data: bytes) -> str:
    """Decode command output for the caller-facing ``stdout``/``stderr``.

    Never raises: bytes that are not valid UTF-8 become U+FFFD. Defined once so
    the conversion cannot drift between result types.
    """
    return data.decode("utf-8", "replace")


@dataclasses.dataclass(frozen=True)
class RunRecord(Run):
    """A fetched run. Output is available as text and as exact bytes.

    ``stdout``/``stderr`` are decoded text, ready to print or match on.
    ``stdout_bytes``/``stderr_bytes`` are exactly what the command wrote - use
    those when the output is not text (an image, an archive, anything binary),
    because decoding to text replaces undecodable bytes and cannot be undone.

    Subclasses the generated model rather than restating its fields, so schema
    additions flow through. ``Run`` stays the exact wire shape; on this type the
    text fields hold the *decoded* output rather than the encoded wire value.
    """

    stdout_bytes: bytes = b""
    stderr_bytes: bytes = b""


@dataclasses.dataclass(frozen=True)
class CompletedRunResult:
    stdout: str
    stderr: str
    stdout_bytes: bytes
    stderr_bytes: bytes
    # None when no exit status is available, as when a prompt ended the run
    # (expected for a REPL such as `python3`).
    exit_code: int | None
    run_id: str | None = None  # present for executed runs; None for operation acks
    # The session this run used. A run always occupies exactly one, and it could
    # not otherwise be learned: `session_idx` is find-or-create and `session_id`
    # is assigned server-side. None for operation acks, which run no command.
    session_id: str | None = None
    state: str = "completed"  # "completed" | "failed"; mirrors the run-status (Run) shape
    # System failure explanation when state is "failed"; distinct from
    # stderr (the program's own error output). None otherwise.
    fail_reason: str | None = None
    type: str = "completed"


@dataclasses.dataclass(frozen=True)
class BackgroundRunResult:
    run_id: str
    # The session this run is executing in. Matters most on THIS shape: a
    # backgrounded process outlives the call, and this is how you find it again
    # to inspect or stop it without guessing the index it landed on.
    session_id: str | None = None
    state: str = "running"
    type: str = "background"


# Result of VM.run(). A synchronous call (``time_to_background`` not zero) always
# returns a CompletedRunResult - if the run outlives its sync window run()
# polls it to completion under the hood. Only explicit ``time_to_background=0``
# yields a BackgroundRunResult (the running ack, returned immediately for the
# caller to poll via VM.get_run()).
RunResult = CompletedRunResult | BackgroundRunResult


@dataclasses.dataclass(eq=False)
class ArkerError(Exception):
    code: str
    message: str
    status: int
    body: ErrorBody | SyncFileError | None = None
    raw: Any = None
    # The key the failed call sent, if any. A fork sent again with it returns
    # the VM the first one made.
    idempotency_key: str | None = None

    def __post_init__(self) -> None:
        Exception.__init__(self, f"{self.code}: {self.message}")


# ── Client ──────────────────────────────────────────────────────────


def discover_regions(
    *,
    control_base_url: str | None = None,
    retry: RetryOptions | dict[str, Any] | bool | None = None,
) -> ListRegionsResponse:
    """Read the public placement catalog without configuring compute or auth."""
    base_url = _normalize_base_url(control_base_url or _env("ARKER_CONTROL_BASE_URL") or DEFAULT_CONTROL_BASE_URL)
    payload = _request_json(
        "GET",
        "/v1/regions",
        base_url=base_url,
        retry=_normalize_retry(retry),
    )
    return _decode_model(ListRegionsResponse, payload)


class Arker:
    def __init__(
        self,
        api_key: str | None = None,
        base_url: str | None = None,
        control_base_url: str | None = None,
        region: str | None = None,
        provider: ComputeProvider | None = None,
        retry: RetryOptions | dict[str, Any] | bool | None = None,
        call_timeout: float | None = None,
    ) -> None:
        api_key = api_key or _env("ARKER_API_KEY")
        if not api_key:
            raise ValueError("api_key is required; pass api_key or set ARKER_API_KEY")

        # base_url fully determines routing, so provider/region are ignored when it is set.
        base_url = base_url or _env("ARKER_BASE_URL")
        # A base URL other than the public control plane pins the client: its
        # VMs are never readdressed to a regional endpoint.
        self._pinned = bool(base_url) and _normalize_base_url(base_url) != _normalize_base_url(DEFAULT_CONTROL_BASE_URL)
        if base_url:
            provider = region = None
        else:
            provider = provider or _env("ARKER_PROVIDER")
            region = region or _env("ARKER_REGION")
            if bool(provider) != bool(region):
                raise ValueError("provider and region are required together unless base_url is supplied")
            if provider and region:
                base_url = _compute_base_url(provider, region)

        self._api_key = api_key
        self._base_url = _normalize_base_url(base_url) if base_url else None
        self._control_base_url = _normalize_base_url(
            control_base_url or _env("ARKER_CONTROL_BASE_URL") or DEFAULT_CONTROL_BASE_URL
        )
        self._region = region
        self._provider = provider
        self._retry = _normalize_retry(retry)
        self._call_timeout = _checked_call_timeout(call_timeout)
        self._deadline: float | None = None

    def with_options(
        self,
        *,
        retry: RetryOptions | dict[str, Any] | bool | _UnsetType | None = _UNSET,
        call_timeout: float | _UnsetType | None = _UNSET,
    ) -> Arker:
        """Return a copy of this client with other options, for every call made
        through it and through the VMs it returns::

            vm = arker.with_options(call_timeout=30).fork(source_vm_name="ubuntu")

        ``call_timeout`` limits each whole call, in seconds: its requests, their
        retries and the waits between them, and the polling in :meth:`VM.run`.
        A call that reaches it raises :class:`ArkerError` with code
        ``"timeout"``; work it started may still go on. ``None`` means no limit.
        """
        client = copy.copy(self)
        if not isinstance(retry, _UnsetType):
            client._retry = _normalize_retry(retry)
        if not isinstance(call_timeout, _UnsetType):
            client._call_timeout = _checked_call_timeout(call_timeout)
        return client

    def _begin(self) -> Arker:
        """The client to make one call with: the call's time limit runs from
        here, or from where the call this one is part of began."""
        if self._call_timeout is None or self._deadline is not None:
            return self
        client = copy.copy(self)
        client._deadline = time.monotonic() + self._call_timeout
        return client

    @property
    def base_url(self) -> str:
        if not self._base_url:
            raise ValueError(
                "No placement configured; set ARKER_PROVIDER and ARKER_REGION, or pass Arker(provider=..., region=...)"
            )
        return self._base_url

    @property
    def control_base_url(self) -> str:
        return self._control_base_url

    @property
    def region(self) -> str | None:
        return self._region

    @property
    def provider(self) -> ComputeProvider | None:
        return self._provider

    def vm(self, vm_id: str) -> VM:
        return VM(self, vm_id)

    def fork(self, **options: Any) -> VM:
        """Create a VM from exactly one source accepted by POST /v1/fork.

        ``idempotency_key`` makes the fork replayable: a repeat of the same key
        returns the VM the first call created rather than building another one.
        Every call without one generates its own, which makes this SDK's retries
        safe, and a failed call reports the key it sent as
        :attr:`ArkerError.idempotency_key`. Supply one to dedupe across
        processes or restarts, where you can reconstruct the same key.
        The key is one-shot and bound to the VM it made: reusing it for a
        different request is a 409, and reusing it once that VM is deleted is a
        404, never a second machine. Maximum 64 characters. A Dockerfile build
        that fails deletes its VM, so its error carries no key.

        ``idempotency`` is accepted and does nothing; leave it out.
        """
        has_context = "context" in options
        context = options.pop("context", None)
        dockerfile = options.get("dockerfile")
        if has_context and not isinstance(dockerfile, str):
            raise TypeError("context is only valid with dockerfile")
        if context is not None and not isinstance(context, str):
            raise TypeError("context must be a string")
        if isinstance(dockerfile, str):
            del options["dockerfile"]
            return self._fork_dockerfile(
                dockerfile,
                context,
                options,
                base_url=self.base_url,
            )
        return self._fork(options, base_url=self.base_url)

    def _fork(self, options: dict[str, Any], *, base_url: str) -> VM:
        queueing_timeout = options.get("queueing_timeout")
        # Not contract fields: pop both before the body is built, or the
        # server's validator rejects the unknown keys and every fork 400s.
        idempotency_key = options.pop("idempotency_key", None) or f"sdk-fork-{secrets.token_hex(16)}"
        options.pop("idempotency", None)
        with _reporting_key(idempotency_key):
            payload = self._request(
                "POST",
                "/v1/fork",
                options,
                base_url=base_url,
                idempotency_key=idempotency_key,
                max_queueing_s=(queueing_timeout if type(queueing_timeout) is int else None),
                preserve_nulls=True,
                repeatable=True,
            )
            try:
                info = _vm_info(payload)
            except (AttributeError, TypeError) as error:
                raise ArkerError("internal", f"unreadable fork response: {error}", 200) from error
            if not info.vm_id:
                raise ArkerError("internal", "fork response has no vm_id", 200)
        return VM(self, info.vm_id, self._vm_base_url(info.provider, info.region, base_url), info)

    def _fork_dockerfile(
        self,
        dockerfile: str,
        context: str | None,
        fork_options: dict[str, Any],
        *,
        base_url: str,
    ) -> VM:
        from .build import apply_steps
        from .build_spec import DockerfileError, parse_dockerfile

        path = os.path.abspath(dockerfile) if os.path.isfile(dockerfile) else None
        if path is not None:
            with open(path, encoding="utf-8") as handle:
                text = handle.read()
        else:
            text = dockerfile

        try:
            parsed = parse_dockerfile(text)
        except DockerfileError as error:
            raise ArkerError("bad_request", f"fork: {error}", 400) from error

        context_root = (
            os.path.abspath(context) if context else (os.path.dirname(path) if path is not None else os.getcwd())
        )
        if not os.path.isdir(context_root):
            raise ArkerError("bad_request", f"fork: context is not a directory: {context_root}", 400)

        vm = self._begin()._fork(
            {**fork_options, "image": parsed.base_image},
            base_url=base_url,
        )
        try:
            apply_steps(
                vm,
                parsed.steps,
                context_root,
                queueing_timeout=fork_options.get("queueing_timeout"),
            )
        except BaseException:
            # The VM is deleted even when the build used up the call's limit.
            vm._client = self
            _delete_after_failed_build(vm)
            raise
        vm._client = self
        return vm

    def list_vms(
        self,
        *,
        cursor: str | None = None,
        limit: int | None = None,
        region: str | None = None,
        provider: str | None = None,
        org_id: str | None = None,
        public: bool | None = None,
        state: str | None = None,
        platform: str | None = None,
        created_after: str | None = None,
        created_before: str | None = None,
        pool_id: str | None = None,
        metadata: dict[str, str] | None = None,
    ) -> VmList:
        """Admin call - goes through the control plane so it can
        aggregate across providers and regions.

        ``metadata`` lists only the VMs whose metadata holds every given key
        with exactly that value.
        """
        parameters = ListVmsParameters(
            cursor=cursor,
            limit=limit,
            region=region,
            provider=provider,
            org_id=org_id,
            public=public,
            state=state,
            platform=platform,
            created_after=created_after,
            created_before=created_before,
            pool_id=pool_id,
            metadata=metadata,
        )
        path = _build_query("/v1/vms", parameters)
        payload = self._request("GET", path, base_url=self._control_base_url)
        vms = []
        for item in payload.get("vms", []):
            info = _vm_info(item)
            vms.append(VM(self, info.vm_id, self._vm_base_url(info.provider, info.region), info))
        return VmList(vms=vms, next_cursor=_optional_str(payload.get("next_cursor")))

    def list_runs(
        self,
        *,
        since: int | None = None,
        until: int | None = None,
        vm: str | None = None,
        vm_ids: list[str] | None = None,
        search: str | None = None,
        limit: int | None = None,
        offset: int | None = None,
        lite: bool | None = None,
        runtime: str | None = None,
        endpoint: str | None = None,
        actions: list[str] | None = None,
        status: list[str] | None = None,
        status_min: int | None = None,
        status_max: int | None = None,
        sort: str | None = None,
        dir: str | None = None,
    ) -> ListOrgRunsResponse:
        """List run activity across VMs through the control plane."""
        parameters = ListOrgRunsParameters(
            since=since,
            until=until,
            vm=vm,
            vms=",".join(vm_ids) if vm_ids else None,
            search=search,
            limit=limit,
            offset=offset,
            lite=lite,
            runtime=runtime,
            endpoint=endpoint,
            actions=",".join(actions) if actions else None,
            status=",".join(status) if status else None,
            status_min=status_min,
            status_max=status_max,
            sort=sort,
            dir=dir,
        )
        path = _build_query("/v1/runs", parameters)
        payload = self._request("GET", path, base_url=self._control_base_url)
        return _org_runs_response(payload)

    def list_regions(self) -> ListRegionsResponse:
        """List available public provider and region placements."""
        payload = self._request("GET", "/v1/regions", base_url=self._control_base_url)
        return _decode_model(ListRegionsResponse, payload)

    def whoami(self) -> WhoamiResponse:
        """Return the organization associated with these credentials."""
        payload = self._request("GET", "/v1/whoami", base_url=self._control_base_url)
        return _decode_model(WhoamiResponse, payload)

    def get_vm(self, vm_id: str) -> VM:
        base_url = self.base_url
        info = _vm_info(self._request("GET", _vm_path(vm_id), base_url=base_url))
        return VM(self, vm_id, self._vm_base_url(info.provider, info.region, base_url), info)

    # ── Filesystems (org-scoped, control-plane) ─────────────────────────
    def list_filesystems(
        self,
        *,
        cursor: str | None = None,
        limit: int | None = None,
        name_prefix: str | None = None,
    ) -> ListFilesystemsResponse:
        parameters = ListFilesystemsParameters(cursor=cursor, limit=limit, name_prefix=name_prefix)
        path = _build_query("/v1/filesystems", parameters)
        # Filesystem operations are region-scoped.
        payload = self._request("GET", path, base_url=self.base_url)
        return _decode_model(ListFilesystemsResponse, payload)

    def create_filesystem(self, *, name: str, type: Literal["s3", "cache"] | None = None) -> Filesystem:
        """Create a filesystem. Every mount of an ``s3`` filesystem, the default,
        shares the same files. Each mount of a ``cache`` filesystem is a private
        copy whose changes are saved back when the mount or its VM is deleted."""
        request = FilesystemCreateRequest(name=name, type=type)
        return _filesystem(self._request("POST", "/v1/filesystems", request, base_url=self.base_url))

    def get_filesystem(self, filesystem_id: str) -> Filesystem:
        return _filesystem(
            self._request(
                "GET",
                f"/v1/filesystems/{_segment(filesystem_id)}",
                base_url=self.base_url,
            )
        )

    def delete_filesystem(self, filesystem_id: str) -> DeleteFilesystemResponse:
        payload = self._request(
            "DELETE",
            f"/v1/filesystems/{_segment(filesystem_id)}",
            base_url=self.base_url,
        )
        return _decode_model(DeleteFilesystemResponse, payload)

    def list_pools(self, *, cursor: str | None = None, limit: int | None = None) -> ListPoolsResponse:
        """List pools across regions through the control plane."""
        path = _build_query("/v1/pools", ListPoolsParameters(cursor=cursor, limit=limit))
        return _decode_model(ListPoolsResponse, self._request("GET", path, base_url=self._control_base_url))

    def get_pool(self, pool_id: str) -> Pool:
        return _decode_value(Pool, self._request("GET", f"/v1/pools/{_segment(pool_id)}"))

    def create_pool(self, request: CreatePoolRequest | dict[str, Any]) -> Pool:
        """Create in this client's region. For BYOC, open the returned byoc.setup_url."""
        return _decode_value(Pool, self._request("POST", "/v1/pools", request))

    def update_pool(self, pool_id: str, request: UpdatePoolRequest | dict[str, Any]) -> Pool:
        """Replace supplied fields. Use {"name": None} to clear the name."""
        preserve_nulls = isinstance(request, dict)
        return _decode_value(
            Pool,
            self._request(
                "PATCH",
                f"/v1/pools/{_segment(pool_id)}",
                request,
                preserve_nulls=preserve_nulls,
            ),
        )

    def rename_pool(self, pool_id: str, name: str | None) -> Pool:
        return self.update_pool(pool_id, {"name": name})

    def delete_pool(self, pool_id: str) -> Pool:
        """Delete the pool and all its VMs. Refused during an active commitment."""
        return _decode_value(Pool, self._request("DELETE", f"/v1/pools/{_segment(pool_id)}"))

    def add_pool_commitment(self, pool_id: str, commitment: PoolCommitment) -> Pool:
        """Read then replace commitments. Serialize concurrent commitment edits."""
        client = self._begin()
        pool = client.get_pool(pool_id)
        if pool.type != "managed":
            raise ValueError(f"{pool.type} pools do not support commitments")
        return client.update_pool(pool_id, UpdatePoolRequest(commitments=[*pool.commitments, commitment]))

    def list_pool_workers(self, pool_id: str) -> ListPoolWorkersResponse:
        return _decode_model(
            ListPoolWorkersResponse,
            self._request(
                "GET",
                f"/v1/pools/{_segment(pool_id)}/workers",
            ),
        )

    def retire_pool_worker(
        self, pool_id: str, worker_id: str, *, revoke_all_pool_keys: bool
    ) -> RetirePoolWorkerResponse:
        """Retire one worker of a pool. A self-hosted pool needs
        ``revoke_all_pool_keys=True``, which withdraws the shared credentials
        of every worker in the pool. For BYOC, ``False`` retires only this host."""
        return _decode_model(
            RetirePoolWorkerResponse,
            self._request(
                "POST",
                f"/v1/pools/{_segment(pool_id)}/workers/{_segment(worker_id)}/retire",
                {"revoke_all_pool_keys": revoke_all_pool_keys},
            ),
        )

    # ── API keys (org-scoped, control-plane) ────────────────────────────
    def create_api_key(
        self,
        *,
        name: str | None = None,
        scopes: Sequence[ApiKeyScope | dict[str, str]] | None = None,
    ) -> CreatedApiKey:
        """Create a key with your role. ``scopes`` limits it to 1 to 16 ``{"vm_id"}``
        or to one ``{"pool_id"}``. The returned ``key`` is shown only once."""
        request = {"name": name, "scopes": None if scopes is None else list(scopes)}
        payload = self._request("POST", "/v1/api-keys", request, base_url=self._control_base_url)
        return _decode_model(CreatedApiKey, payload)

    def list_api_keys(self) -> ListApiKeysResponse:
        """List the organization's unrevoked keys, newest first. A key limited to a
        pool sees that pool's keys only."""
        payload = self._request("GET", "/v1/api-keys", base_url=self._control_base_url)
        return _decode_model(ListApiKeysResponse, payload)

    def revoke_api_key(self, api_key_id: str) -> None:
        """Revoke a key; requests with it are refused from then on."""
        self._request("DELETE", f"/v1/api-keys/{_segment(api_key_id)}", base_url=self._control_base_url)

    def _request(
        self,
        method: str,
        path: str,
        body: object | None = None,
        *,
        base_url: str | None = None,
        idempotency_key: str | None = None,
        max_queueing_s: int | None = None,
        preserve_nulls: bool = False,
        repeatable: bool = False,
    ) -> dict[str, Any]:
        return _request_json(
            method,
            path,
            body,
            base_url=base_url or self.base_url,
            retry=self._retry,
            api_key=self._api_key,
            idempotency_key=idempotency_key,
            max_queueing_s=max_queueing_s,
            preserve_nulls=preserve_nulls,
            repeatable=repeatable,
            deadline=self._begin()._deadline,
        )

    def _vm_base_url(self, provider: str | None, region: str | None, reached_through: str | None = None) -> str:
        """Where a VM's calls go: its own region when the placement is known and
        the client is not pinned, else the endpoint it was reached through (the
        client's base URL by default). The same rule in every SDK;
        tests/vm-endpoint-cases.json is the shared definition.
        """
        if not self._pinned and provider and region:
            return _compute_base_url(provider, region)
        return reached_through or self.base_url


class VM:
    # Data fields - populated from fork/get/list/refresh; ``None`` on a bare
    # handle from ``arker.vm(id)`` until you call ``refresh()``. Names mirror
    # the contract ``Vm``.
    vm_id: str | None
    pool_id: str | None
    name: str | None
    description: str | None
    metadata: dict[str, str] | None
    state: str | None
    owner_org_id: str | None
    created_at: str | None
    public: bool | None
    region: str | None
    provider: str | None
    network: VmNetwork | None
    resources: VmResources | None
    max_vcpus: int | None
    max_memory_mib: int | None
    min_memory_mib: int | None
    last_active_at: str | None
    sessions: list[Session] | None

    def __init__(
        self,
        client: Arker,
        vm_id: str,
        base_url: str | None = None,
        data: Vm | None = None,
    ) -> None:
        self._client = client
        self.id = vm_id
        self.base_url = base_url or client.base_url
        for f in dataclasses.fields(Vm):
            setattr(self, f.name, getattr(data, f.name) if data is not None else None)

    def __repr__(self) -> str:
        return f"VM(id={self.id!r}, name={self.name!r}, state={self.state!r})"

    def with_options(
        self,
        *,
        retry: RetryOptions | dict[str, Any] | bool | _UnsetType | None = _UNSET,
        call_timeout: float | _UnsetType | None = _UNSET,
    ) -> VM:
        """Return a copy of this handle with other client options; see
        :meth:`Arker.with_options`."""
        return self._using(self._client.with_options(retry=retry, call_timeout=call_timeout))

    def _begin(self) -> VM:
        return self._using(self._client._begin())

    def _using(self, client: Arker) -> VM:
        vm = copy.copy(self)
        vm._client = client
        return vm

    def refresh(self) -> VM:
        """Re-fetch this VM and return a fresh, fully-populated handle."""
        info = _vm_info(self._client._request("GET", _vm_path(self.id), base_url=self.base_url))
        return VM(self._client, self.id, self._client._vm_base_url(info.provider, info.region, self.base_url), info)

    def fork(self, **options: Any) -> VM:
        """Fork this VM and return its child."""
        return self._client._fork(
            {**options, "source_vm_id": self.id},
            base_url=self.base_url,
        )

    def run(
        self,
        command: str,
        *,
        session_id: str | None = None,
        session_idx: int | None = None,
        timeout: int | None = None,
        time_to_background: int | None = None,
        queueing_timeout: int | None = None,
        end_symbol: str | None = None,
        end_after_all_subprocesses: bool | None = None,
        policies: PolicyDoc | dict[str, Any] | None = None,
        signal: str | None = None,
        idempotency_key: str | None = None,
    ) -> RunResult:
        """Run ``command`` in this VM via ``POST /v1/vms/{id}/runs``.

        Synchronous by default. If the run outlives the server sync window
        (``time_to_background``) the API returns a background ack with a
        ``run_id``; run() then transparently polls :meth:`get_run` until the run
        reaches a terminal state and returns the completed
        :class:`CompletedRunResult` - so a synchronous caller always receives
        the final result. Polling is bounded by ``timeout`` (the run's kill
        bound) plus a margin; if that budget is exceeded run() raises an
        :class:`ArkerError` with code ``"timeout"`` (the run keeps executing
        server-side - poll :meth:`get_run` to retrieve it). With no ``timeout``
        the run is unbounded server-side and the poll is unbounded with it. To
        limit the wait but not the run, use :meth:`with_options`.

        Pass ``time_to_background=0`` to skip the wait entirely: run() returns
        the running :class:`BackgroundRunResult` immediately and you manage
        polling yourself via :meth:`get_run`.

        Output is available WHILE a run is still going: poll :meth:`get_run` on
        a ``running`` run and its ``stdout`` grows as the command writes, so a
        long task can be followed live instead of read only at the end.

        Arker's run interface works like a terminal. Sessions are tabs: each
        keeps its own state - working directory, environment, shell history -
        and each handles one run at a time. Create one with
        :meth:`create_session`, which also sets its starting ``cwd`` and
        ``env``, then pass its id::

            server = vm.create_session()
            vm.run("nginx -g 'daemon off;'", time_to_background=0,
                   session_id=server.session_id)
            vm.run("echo hello")   # the default session - the server is untouched

        Run sequential commands in one session; for a long-running task, start
        it with ``time_to_background=0`` in a session of its own so later work does
        not interrupt it. Distinct sessions run concurrently. Omitting
        ``session_id`` uses the VM's default session, which every caller that
        omits it shares.

        ``timeout`` is the execution/kill bound in seconds: the maximum
        wall-clock time the command may run before the host kills it. ``None``
        and ``0`` both mean unbounded. It does not control the synchronous wait;
        use ``time_to_background`` for that.

        ``time_to_background`` is the HTTP sync window in seconds: how long the call
        blocks inline before backgrounding the run and returning a pollable
        ``run_id``. ``None`` (default) = 300, matching the server's
        ``DEFAULT_TIME_TO_BACKGROUND``. It does not bound command
        runtime - that is ``timeout``.

        ``exit_code`` is ``None`` when a prompt ends the run before a command
        completion marker is received. This is expected for ``end_symbol`` and
        REPL commands. If it is unexpected, inspect ``stdout``, exit the active
        interpreter, pass ``end_symbol="none"``, or use another session.

        ``end_after_all_subprocesses=True`` ends the run only after every
        process ``command`` started has exited, including backgrounded and
        detached ones (``cmd &``, ``nohup``, ``setsid``); processes an earlier
        run left on the session are not waited on. ``exit_code`` stays the
        foreground command's, and ``timeout`` still applies. The server refuses
        it with ``signal`` or an ``end_symbol``, on guests that cannot track
        the run's processes, and on a session that already has background
        processes: a synchronous call raises :class:`ArkerError` with code
        ``"unsupported_operation"``; a backgrounded run ends ``failed`` with
        the reason in ``fail_reason``.

        ``stdout``/``stderr`` are decoded text; ``stdout_bytes``/``stderr_bytes``
        carry the raw bytes for output that is not valid UTF-8 (the service
        base64-encodes those and this SDK decodes them for you). ``stderr`` is
        the program's own error output; ``fail_reason`` is the platform
        explaining a ``state == "failed"`` run, and the two are not the same.
        ``queueing_timeout`` (seconds) queues instead of failing fast: retries
        until the window elapses, then surfaces the error. ``None``/``0`` =
        fail fast.

        ``idempotency_key`` asks the server to deduplicate the command. It does
        not make an ambiguous network failure safe to retry automatically.

        ``policies`` changes the VM's network policy with :meth:`update`
        before the command, which runs only once the policy is applied; the
        change is kept afterwards. Prefer calling :meth:`update` yourself.
        """
        vm = self._begin()
        if policies is not None:
            vm.update(policies=policies)
        body = RunRequest(
            command=command,
            session_id=session_id,
            session_idx=session_idx,
            timeout=timeout,
            time_to_background=time_to_background,
            queueing_timeout=queueing_timeout,
            end_symbol=end_symbol,
            end_after_all_subprocesses=end_after_all_subprocesses,
            signal=signal,
        )
        with _reporting_key(idempotency_key):
            result = _run_response(
                vm._client._request(
                    "POST",
                    f"{_vm_path(self.id)}/runs",
                    body,
                    base_url=self.base_url,
                    idempotency_key=idempotency_key,
                    max_queueing_s=queueing_timeout,
                )
            )
            # The server backgrounds a run that outlived its sync window. When the
            # caller did NOT request background, poll get_run() to a terminal state
            # and hand back the completed run so the synchronous call is
            # transparent. Explicit zero is a pure pass-through - return the ack.
            if isinstance(result, BackgroundRunResult) and time_to_background != 0:
                return vm._await_run(result.run_id, timeout)
            return result

    def _await_run(self, run_id: str, timeout: int | None) -> CompletedRunResult:
        """Poll :meth:`get_run` until the run reaches a terminal state, then
        return it as a :class:`CompletedRunResult`. Backs the transparent
        synchronous :meth:`run`: invoked only when the server backgrounds a run
        that outlived its sync window.

        Bounded by ``timeout`` (the run's kill bound) plus a margin, so the
        poll outlives the server-side kill and reports its outcome. An unset or
        ``0`` timeout is unbounded server-side, so the poll is unbounded too -
        giving up at a client-side deadline the caller never asked for would
        abandon a run that is still going. The call's own limit ends it too."""
        budget_s = run_poll_budget_s(timeout)
        deadline = None if budget_s is None else time.monotonic() + budget_s
        limit = self._client._deadline
        delay = RUN_POLL_INITIAL_S
        consecutive_failures = 0
        while True:
            time.sleep(min(delay, _left(limit)))
            try:
                run = self.get_run(run_id)
            except ArkerError as e:
                consecutive_failures += 1
                if consecutive_failures >= RUN_POLL_MAX_CONSECUTIVE_FAILURES and _left(limit):
                    raise ArkerError(
                        "unavailable",
                        f"run {run_id}: {consecutive_failures} consecutive poll "
                        f"failures (last: {e.code}); the run may still be going "
                        f'server-side - poll get_run("{run_id}") to retrieve it',
                        0,
                    ) from e
            else:
                consecutive_failures = 0
                if run.state in TERMINAL_RUN_STATES:
                    return _run_to_completed_result(run)
            if not (_left(limit) and _left(deadline)):
                raise ArkerError(
                    "timeout",
                    f"run {run_id} did not reach a terminal state in time; it "
                    f'continues server-side - poll get_run("{run_id}") to retrieve it',
                    0,
                )
            delay = min(RUN_POLL_MAX_S, delay * RUN_POLL_BACKOFF)

    def update(
        self,
        *,
        vcpu: int | None = None,
        memory_mib: int | None = None,
        disk_mib: int | None = None,
        vgpu: float | None = None,
        description: str | _UnsetType | None = _UNSET,
        ssh_public_keys: list[str] | None = None,
        policies: PolicyUpdate | PolicyDoc | dict[str, Any] | None = None,
        immutable: bool | None = None,
        resources_autoscaling: ResourcesAutoscalingUpdate | dict[str, Any] | None = None,
        metadata: dict[str, str | None] | None = None,
    ) -> Vm:
        """Update this VM's description, metadata, resources, autoscaling rules,
        SSH keys, or network policy, or make it immutable, via
        ``PATCH /v1/vms/{id}``. A VM's pool
        is set when it is forked and never changes.

        Pass an empty ``ssh_public_keys`` list to remove all authorized keys.

        Pass ``None`` or an empty description to clear it. Omit
        ``description`` to leave it unchanged.

        ``metadata`` writes each key it names and keeps the rest; ``None``
        removes a key::

            vm.update(metadata={"team": "infra", "stage": None})

        ``policies`` changes the VM's network policy: ``rules`` writes each
        rule by id (``None`` removes one) and keeps the rules it does not
        name; ``secrets`` works the same way. An ordered ``policies`` list
        instead replaces the network rules and keeps schedule rules, and
        ``{"policies": []}`` removes every network rule, which allows all
        traffic. Omit it to leave the current policy unchanged::

            vm.update(policies={"rules": {
                "nap": {"type": "schedule", "after_last_running_start": 600,
                        "action": "suspend"},
                "old": None,
            }})

        ``resources_autoscaling`` sets a complete rule for each resource it
        names and keeps the rules it does not name; ``None`` for a resource
        turns its autoscaling off::

            vm.update(resources_autoscaling={
                "vcpu": {"min": 2, "max": 6},
                "memory_mib": None,
            })

        ``immutable=True`` freezes the VM for good: it can still be viewed,
        listed, forked, and deleted, but anything that changes or starts it is
        refused, and its forks are mutable. Send it alone, as the only
        argument. A running VM raises ``resource_busy``; retry once it is
        idle.

        Returns the updated :class:`Vm`."""
        resources: ResourcesInput | None = None
        if vcpu is not None or memory_mib is not None or disk_mib is not None or vgpu is not None:
            resources = ResourcesInput(
                vcpu=vcpu,
                memory_mib=memory_mib,
                disk_mib=disk_mib,
                vgpu=vgpu,
            )
        body: PatchVmRequest | dict[str, Any]
        if description is _UNSET:
            body = PatchVmRequest(
                resources=resources,
                ssh_public_keys=ssh_public_keys,
                policies=_policy_update(policies),
                immutable=immutable,
                resources_autoscaling=_explicit_nulls(resources_autoscaling),
                metadata=_explicit_nulls(metadata),
            )
        else:
            body = {
                "description": _EXPLICIT_NULL if description is None else description,
                "resources": resources,
                "ssh_public_keys": ssh_public_keys,
                "policies": _policy_update(policies),
                "immutable": immutable,
                "resources_autoscaling": _explicit_nulls(resources_autoscaling),
                "metadata": _explicit_nulls(metadata),
            }
        payload = self._client._request("PATCH", _vm_path(self.id), body, base_url=self.base_url)
        return _vm_info(payload)

    def delete(self) -> DeleteVmResponse:
        payload = self._client._request("DELETE", _vm_path(self.id), base_url=self.base_url)
        return _decode_model(DeleteVmResponse, payload)

    def restart(self) -> None:
        """Restart this VM from its disk via ``POST /v1/vms/{id}/restart``.
        Running commands are cancelled, and anything held only in memory is
        lost. Sessions keep their working directory and exported environment
        variables. Returns once the VM is ready."""
        self._client._request("POST", f"{_vm_path(self.id)}/restart", base_url=self.base_url)

    def get_policies(self) -> PolicyDoc:
        """Read this VM's network policy via ``GET /v1/vms/{id}/policies``."""
        payload = self._client._request("GET", f"{_vm_path(self.id)}/policies", base_url=self.base_url)
        return _decode_model(PolicyDoc, payload)

    def set_policies(self, doc: PolicyDoc | dict[str, Any]) -> PolicyDoc:
        """Replace this VM's network rules with the ordered list in ``doc`` via
        ``PUT /v1/vms/{id}/policies``. Schedule rules are kept, and so are
        secrets ``doc`` does not name. An empty doc (``{}`` or
        ``{"policies": []}``) removes every network rule, which allows all
        traffic. To change rules by id, use ``vm.update(policies={"rules": ...})``.

        Returns the stored policy document, including response-only hostname
        and warning fields::

            vm.set_policies({
                "policies": [
                    {"type": "outbound",
                     "match": {"hosts": ["github.com"], "ports": [443]},
                     "action": "allow"},
                    {"type": "outbound", "action": "deny"},
                ],
            })
        """
        payload = self._client._request("PUT", f"{_vm_path(self.id)}/policies", doc, base_url=self.base_url)
        return _decode_model(PolicyDoc, payload)

    def sync(self, path: str, data: bytes | str | None = None, *, is_secret: bool = False) -> bytes | None:
        """Read or write a file in this VM over ``POST /v1/vms/{id}/sync``.

        Omit ``data`` to read (returns ``bytes``); pass ``data`` to write
        (returns ``None``). Set ``is_secret=True`` to write with mode 0600.
        Writes use bounded chunks. To mount a standalone filesystem into the
        VM, use ``vm.create_mount``.
        """
        vm = self._begin()
        if data is None:
            return vm._sync_read(path)
        payload = data.encode("utf-8") if isinstance(data, str) else data
        vm._sync_write_inline(path, payload, is_secret=is_secret)
        return None

    def _sync_read(self, path: str) -> bytes:
        request = SyncReadOperationRequest(op="read", path=path)
        payload = self._client._request(
            "POST",
            f"{_vm_path(self.id)}/sync",
            request,
            base_url=self.base_url,
            repeatable=True,
        )
        response = _decode_value(SyncReadResponse, payload)
        if isinstance(response, SyncReadInlineResponse):
            return _decode_bytes(response.content, response.encoding)
        if not isinstance(response, SyncReadPresignedResponse):
            raise ArkerError("internal", "unrecognized sync read response", 200)
        deadline = self._client._deadline
        try:
            status, content = _http("GET", response.presigned_url, {}, None, deadline)
        except httpx.RequestError as error:
            raise _no_answer_error(f"the download of {path}", error, deadline) from error
        if status >= 400:
            raise ArkerError("internal", f"signed GET failed: {status}", status)
        return content

    def _sync_write_inline(self, path: str, data: bytes, *, is_secret: bool = False) -> None:
        self._sync_write_chunks(
            path, len(data), lambda start, length: data[start : start + length], is_secret=is_secret
        )

    def _sync_write_chunks(
        self, path: str, size: int, read: Callable[[int, int], bytes], *, is_secret: bool = False
    ) -> None:
        upload_id = _ulid()
        result = None
        # Initialize the upload before later chunks can write to its staging file.
        # The empty range creates an empty file.
        for start in range(0, max(size, 1), CHUNK_SIZE):
            end = min(start + CHUNK_SIZE, size)
            chunk = read(start, end - start)
            if len(chunk) != end - start:
                raise ArkerError("internal", "sync upload source ended before its declared size", 0)
            result = self._send_one_write(
                SyncChunkWrite(
                    path=path,
                    size=size,
                    upload_id=upload_id,
                    content=base64.b64encode(chunk).decode("ascii"),
                    start=start,
                    end=end,
                    is_secret=is_secret,
                )
            )
        _assert_write_complete(result, "inline write")

    def _send_one_write(self, entry: SyncWriteEntry) -> SyncWriteResult:
        return self._send_writes([entry])[0]

    def _send_writes(self, entries: list[SyncWriteEntry]) -> list[SyncWriteResult]:
        # Chunk entries share one upload_id, so a retry resends the same byte
        # ranges idempotently - the server's chunk ledger merges them.
        last_error: ArkerError | None = None
        for attempt in range(self._client._retry.attempts):
            request = SyncWriteOperationRequest(op="write", writes=entries)
            payload = self._client._request(
                "POST",
                f"{_vm_path(self.id)}/sync",
                request,
                base_url=self.base_url,
            )
            results = payload.get("results", [])
            if len(results) != len(entries):
                raise ArkerError("internal", "write response missing results", 200)
            raw = next((result["error"] for result in results if result.get("error")), None)
            if raw is None:
                return _decode_model(SyncWriteResponse, payload).results
            last_error = _server_error(raw, 200, file=True)
            retryable = last_error.code == "unavailable" and _work(last_error) in (None, "not_started")
            if not retryable or attempt == self._client._retry.attempts - 1:
                break
            time.sleep(min(_retry_delay(self._client._retry, attempt), _left(self._client._deadline)))
        raise last_error or ArkerError("internal", "write failed", 200)

    # ── Directory sync (rsync-style, manifest diff) ──────────────────
    def sync_dir(
        self,
        local_dir: str,
        remote_dir: str,
        *,
        cache: dict[str, tuple[int, int, str]] | None = None,
        ignore: Callable[[str], bool] | None = None,
    ) -> SyncDirResult:
        """Recursively sync a local directory INTO this VM at ``remote_dir``,
        rsync-style: compare the local tree with the VM's current contents and
        upload only files whose content or permissions differ. Works on a VM
        that has never run.

        The remote manifest is authoritative. ``cache`` (an optional dict you own
        and reuse across calls) is a pure accelerator: it skips re-hashing local
        files whose (size, mtime) are unchanged. It never decides remote state,
        so it can never cause a stale or missing upload - worst case it hashes a
        file it didn't need to.

        ``ignore`` is called with each file's context-relative, ``/``-separated
        path; returning True drops it. Applied BEFORE hashing, so an ignored
        file costs nothing and cannot perturb the incremental diff.

        A Windows VM takes a Windows path such as ``C:\\Users\\me\\project``, and
        its files are extracted with the guest's own ``tar.exe``.

        Returns a :class:`SyncDirResult` (sent / skipped / bytes).
        """
        vm = self._begin()
        local_root = os.path.abspath(local_dir)
        windows = _is_windows_path(remote_dir)
        remote_root = remote_dir.rstrip("\\/") if windows else "/" + remote_dir.strip("/")
        if windows and len(remote_root) == 2:
            remote_root += "\\"  # a drive root such as C:\ keeps its separator

        # 1. Authoritative remote manifest: rel_path -> sha256. A directory that
        #    doesn't exist yet (or an empty VM) yields {} -> everything is sent.
        remote, manifest_truncated = vm._remote_manifest(remote_root)

        # 2. Enumerate local regular files (skip symlinks - the manifest lists
        #    regular files only, so a symlink would always look "missing").
        local_files: dict[str, tuple[str, int, int, int | None]] = {}
        for root, _dirs, files in os.walk(local_root):
            for name in files:
                abs_path = os.path.join(root, name)
                if os.path.islink(abs_path) or not os.path.isfile(abs_path):
                    continue
                rel = os.path.relpath(abs_path, local_root).replace(os.sep, "/")
                if ignore is not None and ignore(rel):
                    continue
                st = os.stat(abs_path)
                local_files[rel] = (abs_path, st.st_size, st.st_mtime_ns, _sync_mode(st.st_mode, windows))

        # 3. Diff local vs the REMOTE manifest → the set of new/changed files.
        result = SyncDirResult(manifest_truncated=manifest_truncated)
        changed: list[tuple[str, str]] = []  # (rel, abs_path)
        entries = sorted(local_files.items())
        # Hash in a thread pool. Unlike Node - where JS is single-threaded and
        # hash.update() blocks - CPython's hashlib RELEASES THE GIL while
        # digesting, so this genuinely spreads SHA-256 across cores rather than
        # only overlapping I/O. Hashing dominates sync_dir on a large tree.
        if len(entries) > 1:
            with ThreadPoolExecutor(max_workers=HASH_CONCURRENCY) as pool:
                hashes = list(
                    pool.map(
                        lambda item: _file_hash_cached(item[1][0], item[1][1], item[1][2], cache),
                        entries,
                    )
                )
        else:
            hashes = [
                _file_hash_cached(abs_path, size, mtime_ns, cache)
                for _rel, (abs_path, size, mtime_ns, _mode) in entries
            ]

        # Diff in sorted order so the tarball is reproducible and the counters
        # are deterministic regardless of which hash finished first.
        for (rel, (abs_path, size, _mtime_ns, mode)), local_hash in zip(entries, hashes, strict=True):
            if remote.get(rel) == (local_hash, mode):
                result.skipped += 1
                continue
            changed.append((rel, abs_path))
            result.sent += 1
            result.bytes_sent += size

        # 4. Upload the changed files in one batch. A failed operation is
        #    surfaced, and any omitted file is sent again on the next call.
        if changed:
            vm._upload_and_extract_tarball(changed, remote_root)
        return result

    def _remote_manifest(self, path: str) -> tuple[dict[str, tuple[str, int | None]], bool]:
        """Fetch the VM's file manifest under ``path`` → ({rel_path: (sha256,
        permission bits)}, truncated). Permission bits are None on a Windows VM,
        where only content is compared. A path that doesn't exist yet yields an
        empty manifest.

        The server caps the walk (50,000 entries) and reports ``truncated``.
        Past the cap every omitted file looks absent, so the diff marks it
        changed and re-uploads it: correct, but it silently turns the delta sync
        into a full sync on exactly the trees where the delta matters most."""
        request = SyncManifestOperationRequest(op="manifest", path=path)
        payload = self._client._request(
            "POST",
            f"{_vm_path(self.id)}/sync",
            request,
            base_url=self.base_url,
            repeatable=True,
        )
        response = _decode_model(SyncManifestResponse, payload)
        windows = _is_windows_path(path)
        return (
            {entry.path: (entry.hash, _sync_mode(entry.mode, windows)) for entry in response.entries},
            bool(getattr(response, "truncated", False)),
        )

    @staticmethod
    def _should_compress(changed: list[tuple[str, str]]) -> bool:
        """Decide whether gzip earns its keep for this file set.

        Samples the head of a handful of files rather than compressing
        everything twice. Falls back to compressing when the sample is too
        small to be meaningful.
        """
        raw = 0
        compressed = 0
        for _rel, abs_path in changed[:8]:
            try:
                with open(abs_path, "rb") as fh:
                    chunk = fh.read(128 * 1024)
            except OSError:
                continue  # unreadable sample; the tar step will surface it
            if not chunk:
                continue
            raw += len(chunk)
            compressed += len(gzip.compress(chunk))
        if raw < COMPRESSION_SAMPLE_MIN_BYTES:
            return True
        return compressed / raw < COMPRESSION_WORTH_IT_RATIO

    def _upload_and_extract_tarball(self, changed: list[tuple[str, str]], remote_root: str) -> None:
        """Pack the changed files (arcname = path relative to ``remote_root``)
        into ONE tar, upload it in a single write, and extract it in the guest
        with `tar -x` (which preserves mode/exec bits and creates missing parent
        dirs; a Windows guest runs its own tar.exe through PowerShell and keeps
        no mode bits). The extract's exit is checked so any failure surfaces."""
        # Sample first to avoid recompressing data that is already compact.
        compress = self._should_compress(changed)
        mode = "tar.gz" if compress else "tar"
        with tempfile.NamedTemporaryFile(suffix=f".{mode}", delete=False) as tf:
            tar_local = tf.name
        try:
            with tarfile.open(tar_local, "w:gz" if compress else "w") as tar:
                for rel, abs_path in changed:
                    tar.add(abs_path, arcname=rel, recursive=False)
            windows = _is_windows_path(remote_root)
            if windows:
                # A Windows guest has no /tmp; stage in its system temp directory.
                remote_tar = f"C:\\Windows\\Temp\\.arker-sync-{_ulid()}.{mode}"
            else:
                remote_tar = f"/tmp/.arker-sync-{_ulid()}.{mode}"
            with open(tar_local, "rb") as fh:
                self._sync_write_chunks(remote_tar, os.path.getsize(tar_local), lambda _start, length: fh.read(length))

            if windows:
                cmd = _windows_extract_command(remote_tar, remote_root)
            else:
                q = shlex.quote
                # `set -e` + explicit rm: any extract failure exits non-zero; the
                # tarball is removed on success. Missing parent dirs are created by
                # mkdir/tar.
                cmd = (
                    f"set -e; mkdir -p {q(remote_root)}; "
                    f"tar -xpf {q(remote_tar)} -C {q(remote_root)}; rm -f {q(remote_tar)}"
                )
            res = self.run(cmd)
            code = getattr(res, "exit_code", None)
            state = getattr(res, "state", None)
            if code != 0 or state == "failed":
                stderr = getattr(res, "stderr", b"")
                if isinstance(stderr, (bytes, bytearray)):
                    stderr = stderr.decode("utf-8", "replace")
                raise ArkerError(
                    "internal",
                    f"sync_dir tar extract failed (exit={code}, state={state}): {stderr[:300]}",
                    200,
                )
        finally:
            with contextlib.suppress(OSError):
                os.unlink(tar_local)

    # ── Mounts: bindings of a filesystem into this VM at a path ────────
    def list_mounts(
        self,
        *,
        cursor: str | None = None,
        limit: int | None = None,
        filesystem_id: str | None = None,
    ) -> ListMountsResponse:
        parameters = ListMountsParameters(
            id=self.id,
            cursor=cursor,
            limit=limit,
            filesystem_id=filesystem_id,
        )
        path = _build_query(f"{_vm_path(self.id)}/mounts", parameters, path_fields={"id"})
        payload = self._client._request("GET", path, base_url=self.base_url)
        return _decode_model(ListMountsResponse, payload)

    def create_mount(self, *, filesystem_id: str, path: str | None = None) -> Mount:
        """Bind a filesystem into this VM at ``path``."""
        request = MountCreateRequest(filesystem_id=filesystem_id, path=path)
        payload = self._client._request("POST", f"{_vm_path(self.id)}/mounts", request, base_url=self.base_url)
        return _mount(payload)

    def delete_mount(self, mount_id: str) -> DeleteMountResponse:
        payload = self._client._request(
            "DELETE",
            f"{_vm_path(self.id)}/mounts/{_segment(mount_id)}",
            base_url=self.base_url,
        )
        return _decode_model(DeleteMountResponse, payload)

    # ── Runs ──────────────────────────────────────────────────────────
    def list_runs(
        self,
        *,
        cursor: str | None = None,
        limit: int | None = None,
        state: str | None = None,
        started_after: str | None = None,
        started_before: str | None = None,
        completed_after: str | None = None,
    ) -> ListRunsResponse:
        parameters = ListRunsParameters(
            id=self.id,
            cursor=cursor,
            limit=limit,
            state=state,
            started_after=started_after,
            started_before=started_before,
            completed_after=completed_after,
        )
        path = _build_query(f"{_vm_path(self.id)}/runs", parameters, path_fields={"id"})
        payload = self._client._request("GET", path, base_url=self.base_url)
        return _decode_model(ListRunsResponse, payload)

    def get_run(self, run_id: str) -> RunRecord:
        """Fetch a past run.

        ``stdout``/``stderr`` are bytes, matching what :meth:`run` returns.
        ``stdout_encoding``/``stderr_encoding`` report how the service encoded
        them on the wire, for callers that need to know.
        """
        wire = _run_status_response(
            self._client._request(
                "GET",
                f"{_vm_path(self.id)}/runs/{_segment(run_id)}",
                base_url=self.base_url,
            )
        )
        return _decode_run_record(wire)

    def cancel_run(self, run_id: str) -> CancelRunResponse:
        payload = self._client._request(
            "DELETE",
            f"{_vm_path(self.id)}/runs/{_segment(run_id)}",
            base_url=self.base_url,
        )
        return _decode_model(CancelRunResponse, payload)

    # ── Sessions ──────────────────────────────────────────────────────
    def list_sessions(
        self,
        *,
        cursor: str | None = None,
        limit: int | None = None,
        state: str | None = None,
    ) -> ListSessionsResponse:
        parameters = ListSessionsParameters(id=self.id, cursor=cursor, limit=limit, state=state)
        path = _build_query(f"{_vm_path(self.id)}/sessions", parameters, path_fields={"id"})
        payload = self._client._request("GET", path, base_url=self.base_url)
        return _decode_model(ListSessionsResponse, payload)

    def create_session(
        self,
        *,
        env: dict[str, str] | None = None,
        cwd: str | None = None,
        pty: bool | None = None,
        cols: int | None = None,
        rows: int | None = None,
        command: str | None = None,
    ) -> Session:
        """``pty`` marks the session for an interactive terminal; ``cols``,
        ``rows`` and ``command`` are its advisory initial size and command."""
        request = CreateSessionRequest(env=env, cwd=cwd, pty=pty, cols=cols, rows=rows, command=command)
        payload = self._client._request("POST", f"{_vm_path(self.id)}/sessions", request, base_url=self.base_url)
        return _session_info(payload)

    def get_session(self, session_id: str) -> Session:
        payload = self._client._request(
            "GET",
            f"{_vm_path(self.id)}/sessions/{_segment(session_id)}",
            base_url=self.base_url,
        )
        return _session_info(payload)

    def delete_session(self, session_id: str) -> DeleteSessionResponse:
        payload = self._client._request(
            "DELETE",
            f"{_vm_path(self.id)}/sessions/{_segment(session_id)}",
            base_url=self.base_url,
        )
        return _decode_model(DeleteSessionResponse, payload)

    def update_session(
        self,
        session_id: str,
        *,
        cols: int | None = None,
        rows: int | None = None,
        timeout_secs: int | None = None,
    ) -> PatchSessionResponse:
        """Update a session via ``PATCH /v1/vms/{id}/sessions/{sid}``: resize its
        PTY (``cols``/``rows``) and/or set the idle ``timeout_secs``. Works whether
        or not a PTY is currently attached - the REST equivalent of
        :meth:`Pty.resize` (which sends an in-band control frame on the live
        WebSocket).
        """
        request = PatchSessionRequest(cols=cols, rows=rows, timeout_secs=timeout_secs)
        payload = self._client._request(
            "PATCH",
            f"{_vm_path(self.id)}/sessions/{_segment(session_id)}",
            request,
            base_url=self.base_url,
        )
        return _decode_model(PatchSessionResponse, payload)

    # ── Interactive PTY ────────────────────────────────────────────────
    def connect_pty(
        self,
        *,
        on_data: Callable[[bytes], None] | None = None,
        session_id: str | None = None,
        cols: int | None = None,
        rows: int | None = None,
        command: str | None = None,
        persist: bool | None = None,
        idle_timeout: int | None = None,
        on_close: Callable[[Pty.CloseEvent], None] | None = None,
        on_error: Callable[[Exception], None] | None = None,
        use_ticket: bool = True,
        env: dict[str, str] | None = None,
        plain: bool = True,
    ) -> Pty:
        """Open an interactive pseudo-terminal in this VM over a WebSocket.

        Mirrors the TypeScript ``connectPty``. Creates a session if
        ``session_id`` is omitted, mints a browser PTY ticket
        (``POST .../pty-ticket``), then opens the PTY WebSocket against this
        VM's *regional* base url. Server→client binary frames are delivered to
        ``on_data`` from a background reader thread.

        Reconnect/persist: pass an existing ``session_id`` with
        ``persist=True`` (the default backend behavior) to reattach to a
        running shell (scrollback is replayed).

        Requires the ``websocket-client`` package - ``pip install 'arker[pty]'``.
        """
        if getattr(self, "pool_id", None):
            raise ValueError("Pool VMs do not support interactive shells; use run instead.")
        vm = self._begin()
        # Plain-text by default. A PTY inherits its session's environment, so
        # this is set when the session is created - no per-command prefixing and
        # no server-side change. An explicit `env` wins over the plain defaults,
        # so a caller can override just `TERM` and keep the rest.
        session_env: dict[str, str] = {}
        if plain:
            session_env.update(PLAIN_PTY_ENV)
        if env:
            session_env.update(env)

        if session_id:
            sid = session_id
            # Reattaching: the session already exists, so its env is fixed. Say
            # so rather than silently ignoring the argument.
            if env and not plain:
                pass
        else:
            sid = vm.create_session(env=session_env or None).session_id

        params: dict[str, Any] = {
            "cols": _clamp_pty_dimension(cols) if cols is not None else None,
            "rows": _clamp_pty_dimension(rows) if rows is not None else None,
            "command": command,
            "persist": persist,
            "idle_timeout": idle_timeout,
        }

        ticket: str | None = None
        headers: dict[str, str] | None = None
        if use_ticket:
            payload = vm._client._request(
                "POST",
                f"{_vm_path(self.id)}/sessions/{_segment(sid)}/pty-ticket",
                {},
                base_url=self.base_url,
            )
            response = _decode_model(PtyTicketResponse, payload)
            ticket = response.ticket
        else:
            # Header auth (server-side use): Bearer key on the WS upgrade.
            headers = {"user-agent": USER_AGENT, "authorization": f"Bearer {self._client._api_key}"}

        ws_params = dict(params)
        if ticket is not None:
            ws_params["ticket"] = ticket
        url = _build_pty_ws_url(self.base_url, self.id, sid, ws_params)

        deadline = vm._client._deadline
        try:
            return Pty(
                session_id=sid,
                url=url,
                headers=headers,
                on_data=on_data,
                on_close=on_close,
                on_error=on_error,
                connect_timeout=min(PTY_CONNECT_TIMEOUT_S, _left(deadline)),
            )
        except ArkerError as error:
            if _left(deadline):
                raise
            raise _no_answer_error("the PTY connection", error, deadline) from error


class Pty:
    """An interactive pseudo-terminal connection to a VM over a WebSocket.

    Mirrors the TypeScript ``PtyConnection``. Server→client terminal output is
    delivered to the ``on_data`` callback from a background reader thread; use
    :meth:`send_input` to write stdin, :meth:`resize` to change dimensions,
    :meth:`kill` to destroy the shell, and :meth:`close` to detach.

    Obtain one via :meth:`VM.connect_pty`. Requires the ``websocket-client``
    package (``pip install 'arker[pty]'``).
    """

    @dataclasses.dataclass
    class CloseEvent:
        code: int | None = None
        reason: str | None = None

    def __init__(
        self,
        *,
        session_id: str,
        url: str,
        headers: dict[str, str] | None = None,
        on_data: Callable[[bytes], None] | None = None,
        on_close: Callable[[Pty.CloseEvent], None] | None = None,
        on_error: Callable[[Exception], None] | None = None,
        connect_timeout: float = PTY_CONNECT_TIMEOUT_S,
    ) -> None:
        try:
            import websocket  # type: ignore
        except ImportError as error:  # pragma: no cover - import guard
            raise ArkerError(
                "missing_dependency",
                "interactive PTY needs the 'websocket-client' package; install with: pip install 'arker[pty]'",
                0,
            ) from error

        self.session_id = session_id
        self._data_listeners: list[Callable[[bytes], None]] = []
        self._close_listeners: list[Callable[[Pty.CloseEvent], None]] = []
        self._error_listeners: list[Callable[[Exception], None]] = []
        if on_data is not None:
            self._data_listeners.append(on_data)
        if on_close is not None:
            self._close_listeners.append(on_close)
        if on_error is not None:
            self._error_listeners.append(on_error)

        self._open = threading.Event()
        self._open_error: Exception | None = None
        self._closed = False

        header_list = [f"{k}: {v}" for k, v in (headers or {}).items()]
        self._ws = websocket.WebSocketApp(
            url,
            header=header_list,
            on_open=self._handle_open,
            on_message=self._handle_message,
            on_error=self._handle_error,
            on_close=self._handle_close,
        )
        self._thread = threading.Thread(target=self._ws.run_forever, name="arker-pty", daemon=True)
        self._thread.start()

        if not self._open.wait(timeout=connect_timeout):
            self.close()
            raise ArkerError("unavailable", "PTY WebSocket failed to open (timeout)", 0)
        if self._open_error is not None:
            raise ArkerError("unavailable", f"PTY WebSocket failed to open: {self._open_error}", 0)

    # ── Listener registration ──────────────────────────────────────────
    def on_data(self, listener: Callable[[bytes], None]) -> Callable[[], None]:
        self._data_listeners.append(listener)
        return lambda: self._data_listeners.remove(listener) if listener in self._data_listeners else None

    def on_close(self, listener: Callable[[Pty.CloseEvent], None]) -> Callable[[], None]:
        self._close_listeners.append(listener)
        return lambda: self._close_listeners.remove(listener) if listener in self._close_listeners else None

    def on_error(self, listener: Callable[[Exception], None]) -> Callable[[], None]:
        self._error_listeners.append(listener)
        return lambda: self._error_listeners.remove(listener) if listener in self._error_listeners else None

    # ── I/O ─────────────────────────────────────────────────────────────
    def send_input(self, data: bytes | str) -> None:
        """Write stdin bytes to the terminal (a binary frame)."""
        import websocket  # type: ignore

        payload = data.encode("utf-8") if isinstance(data, str) else bytes(data)
        self._ws.send(payload, opcode=websocket.ABNF.OPCODE_BINARY)

    # Alias matching the TS ``send`` surface.
    send = send_input

    def resize(self, cols: int, rows: int) -> None:
        """Resize the terminal (a JSON control frame)."""
        self._send_control(
            {
                "type": "resize",
                "cols": _clamp_pty_dimension(cols),
                "rows": _clamp_pty_dimension(rows),
            }
        )

    def kill(self) -> None:
        """Destroy the shell (a JSON ``kill`` control frame)."""
        self._send_control({"type": "kill"})

    def ping(self) -> None:
        self._send_control({"type": "ping"})

    def close(self, code: int | None = None, reason: str | None = None) -> None:
        """Detach: close the WebSocket. With ``persist`` the shell keeps
        running and can be reattached via the same ``session_id``."""
        try:
            if code is not None:
                self._ws.close(status=code, reason=(reason or "").encode("utf-8"))
            else:
                self._ws.close()
        except Exception:
            pass

    # ── Internals ───────────────────────────────────────────────────────
    def _send_control(self, message: dict[str, Any]) -> None:
        import websocket  # type: ignore

        self._ws.send(json.dumps(message), opcode=websocket.ABNF.OPCODE_TEXT)

    def _handle_open(self, _ws: Any) -> None:
        self._open.set()

    def _handle_message(self, _ws: Any, message: Any) -> None:
        if isinstance(message, str):
            message = message.encode("utf-8")
        for listener in list(self._data_listeners):
            listener(message)

    def _handle_error(self, _ws: Any, error: Any) -> None:
        exc = error if isinstance(error, Exception) else Exception(str(error))
        if not self._open.is_set():
            self._open_error = exc
            self._open.set()
        for listener in list(self._error_listeners):
            listener(exc)

    def _handle_close(self, _ws: Any, code: Any, reason: Any) -> None:
        self._closed = True
        # Unblock the constructor if we closed before opening.
        self._open.set()
        event = Pty.CloseEvent(
            code=int(code) if isinstance(code, int) else None,
            reason=reason if isinstance(reason, str) else None,
        )
        for listener in list(self._close_listeners):
            listener(event)


# ── Helpers ─────────────────────────────────────────────────────────


# Shared client, one connection per concurrent request. HTTP/2 multiplexes every
# request onto a single socket, and a socket operation that returns EAGAIN there
# aborts the request instead of waiting for readiness: 10 concurrent forks lose 7
# to "Network failure ... outcome is unknown", each one orphaning the VM the
# server may already have created. The connection limit is the real concurrency
# bound.
USER_AGENT = f"arker-python/{__version__}"
_http_client = httpx.Client(
    http2=False,
    limits=httpx.Limits(max_connections=256, max_keepalive_connections=256),
)
atexit.register(_http_client.close)


def _left(deadline: float | None) -> float:
    """Seconds until the deadline, 0 once it has passed. A wait can end one tick
    of the clock early, so the last tick counts as passed."""
    left = math.inf if deadline is None else deadline - time.monotonic()
    return left if left > CLOCK_RESOLUTION_S else 0.0


def _http(
    method: str, url: str, headers: dict[str, str], data: bytes | None, deadline: float | None = None
) -> tuple[int, bytes]:
    if deadline is None:
        return _exchange(method, url, headers, data, None)
    if not _left(deadline):
        raise httpx.ReadTimeout("no time left to send the request")
    # An HTTP timeout bounds one socket operation, and name resolution not at
    # all, so only another thread can end the whole exchange at the deadline.
    answer: Future[tuple[int, bytes]] = Future()

    def exchange() -> None:
        try:
            answer.set_result(_exchange(method, url, headers, data, deadline))
        except BaseException as error:
            answer.set_exception(error)

    threading.Thread(target=exchange, name="arker-request", daemon=True).start()
    try:
        return answer.result(_left(deadline))
    except FutureTimeoutError:
        raise httpx.ReadTimeout("no complete answer in time") from None


def _exchange(
    method: str, url: str, headers: dict[str, str], data: bytes | None, deadline: float | None
) -> tuple[int, bytes]:
    timeout = min(REQUEST_TIMEOUT_S, _left(deadline))
    with _http_client.stream(method, url, headers=headers, content=data, timeout=timeout) as response:
        chunks = []
        try:
            for chunk in response.iter_bytes():
                if not _left(deadline):
                    raise httpx.ReadTimeout("no complete answer in time")
                chunks.append(chunk)
        except httpx.RequestError:
            if response.status_code >= 400:
                return response.status_code, b""
            raise
        return response.status_code, b"".join(chunks)


def _request_json(
    method: str,
    path: str,
    body: object | None = None,
    *,
    base_url: str,
    retry: RetryOptions,
    api_key: str | None = None,
    idempotency_key: str | None = None,
    max_queueing_s: int | None = None,
    preserve_nulls: bool = False,
    repeatable: bool = False,
    deadline: float | None = None,
) -> dict[str, Any]:
    """Make one API call with retries, all before ``deadline``. ``repeatable``
    marks a POST that cannot act twice: a read, or a fork, whose key names the
    VM it made."""
    url = base_url + path
    headers = {"user-agent": USER_AGENT}
    if api_key:
        headers["authorization"] = f"Bearer {api_key}"
    if idempotency_key:
        headers["Idempotency-Key"] = idempotency_key
    data = None
    payload_dict: Any = None

    if body is not None:
        headers["content-type"] = "application/json"
        payload_dict = body if preserve_nulls else _drop_none(body)
        data = json.dumps(payload_dict).encode("utf-8")

    # queueing_timeout swaps the retry budget from attempt count to wall-clock
    # window; retry=False (attempts = 1) still means exactly one request.
    window = time.monotonic() + max_queueing_s if max_queueing_s and retry.attempts > 1 else None
    repeatable = repeatable or method == "GET"
    mutation = not repeatable or bool(idempotency_key)

    attempt = 0
    while True:
        if window is not None and attempt > 0 and isinstance(payload_dict, dict):
            # Retries re-send the remaining window.
            remaining = max(1, math.ceil(window - time.monotonic()))
            data = json.dumps({**payload_dict, "queueing_timeout": remaining}).encode("utf-8")
        cause = None
        try:
            status, raw = _http(method, url, headers, data, deadline)
        except httpx.RequestError as error:
            cause = error
            failure = _no_answer_error(f"{method} {path}", error, deadline, mutation=mutation, key=idempotency_key)
            again = repeatable and failure.code != "timeout"
        else:
            text = raw.decode("utf-8", "replace")
            payload = _parse_json(text)
            failure = _extract_error(payload, status)
            if failure is None and status < 400 and isinstance(payload, dict):
                return payload
            if failure is None:
                message = "response must be a JSON object" if status < 400 else text[:300] or f"HTTP {status}"
                failure = ArkerError("internal", message, status)
            # A mutation is sent again only when it cannot act twice.
            # tests/request-cases.json defines this rule for every SDK.
            replay_safe = repeatable or _never_started(failure) or (bool(idempotency_key) and _work(failure) is None)
            again = replay_safe and _is_retryable(failure)
        delay = _retry_delay(retry, attempt, failure)
        if not again or not _can_retry_again(retry, attempt, window, delay):
            raise failure from cause
        time.sleep(min(delay, _left(deadline)))
        attempt += 1


def _can_retry_again(retry: RetryOptions, attempt: int, deadline: float | None, delay_s: float) -> bool:
    """No window: the attempt count is the budget. With one: the retry's
    sleep must still land inside the window."""
    if deadline is not None:
        return time.monotonic() + delay_s < deadline
    return attempt < retry.attempts - 1


def _retry_delay(retry: RetryOptions, attempt: int, error: ArkerError | None = None) -> float:
    """Wait before the next attempt.

    The server's hint beats backoff, bounded by an explicitly configured
    max_delay_s - the caller's latency budget outranks the server. The default
    max only shapes backoff; applying it here would neuter real capacity waits.
    """
    jitter_range = max(1, int(retry.jitter_s * 1000) + 1)
    jitter = secrets.randbelow(jitter_range) / 1000.0
    hint = _retry_after_hint(error)
    if hint is not None:
        if retry.max_delay_s is not None:
            hint = min(float(hint), retry.max_delay_s)
        return float(hint) + jitter
    max_delay = DEFAULT_RETRY_MAX_DELAY_S if retry.max_delay_s is None else retry.max_delay_s
    # A queueing window leaves the attempt count unbounded; cap the exponent so
    # the doubling stays convertible to float. It is long past max_delay by 32.
    base = min(max_delay, retry.base_delay_s * (2 ** min(attempt, 32)))
    return base + jitter


def _no_answer_error(
    what: str, error: Exception, deadline: float | None, *, mutation: bool = False, key: str | None = None
) -> ArkerError:
    if _left(deadline):
        code, message = "unavailable", f"Network failure during {what}: {error}."
    else:
        code, message = "timeout", f"The call reached its time limit during {what}."
    if mutation:
        advice = "Retry with the same idempotency key" if key else "Reconcile the resource state before a manual retry"
        message += f" The operation outcome is unknown. {advice}."
    return ArkerError(code, message, 0)


@contextlib.contextmanager
def _reporting_key(key: str | None) -> Iterator[None]:
    """Put the key a call sent on whatever error ends it."""
    try:
        yield
    except ArkerError as error:
        error.idempotency_key = key or None
        raise


def _build_query(
    path: str,
    parameters: object,
    *,
    path_fields: set[str] | frozenset[str] = frozenset(),
) -> str:
    values = _drop_none(parameters)
    if not isinstance(values, dict):
        raise TypeError("operation parameters must serialize to an object")
    pairs = [
        (f"{key}[{name}]" if name else key, str(item))
        for key, value in values.items()
        if key not in path_fields
        for name, item in (value.items() if isinstance(value, dict) else [("", value)])
    ]
    qs = urllib.parse.urlencode(pairs)
    return f"{path}?{qs}" if qs else path


def _env(name: str) -> str | None:
    return os.environ.get(name, "").strip() or None


def _normalize_base_url(base_url: str) -> str:
    """Strip the trailing slash so path joins do not double up."""
    return base_url.rstrip("/")


def _compute_base_url(provider: str, region: str) -> str:
    """Derive the regional API URL from a provider and region pair."""
    return f"https://{provider}-{region}.arker.ai/api"


def _normalize_retry(
    retry: RetryOptions | dict[str, Any] | bool | None,
) -> RetryOptions:
    if retry is False:
        return RetryOptions(attempts=1, base_delay_s=0, max_delay_s=0, jitter_s=0)
    if isinstance(retry, RetryOptions):
        return retry
    if isinstance(retry, dict):
        return RetryOptions(
            attempts=max(1, int(retry.get("attempts", DEFAULT_RETRY_ATTEMPTS))),
            base_delay_s=max(0.0, float(retry.get("base_delay_s", DEFAULT_RETRY_BASE_DELAY_S))),
            max_delay_s=max(0.0, float(retry["max_delay_s"])) if "max_delay_s" in retry else None,
            jitter_s=max(0.0, float(retry.get("jitter_s", DEFAULT_RETRY_JITTER_S))),
        )
    return RetryOptions()


def _checked_call_timeout(seconds: float | None) -> float | None:
    if seconds is not None and seconds <= 0:
        raise ValueError("call_timeout must be more than 0 seconds, or None for no limit")
    return seconds


def _vm_path(vm_id: str) -> str:
    return f"/v1/vms/{_segment(vm_id)}"


def _segment(value: str) -> str:
    return urllib.parse.quote(value, safe="")


def _clamp_pty_dimension(value: int) -> int:
    try:
        n = int(value)
    except (TypeError, ValueError):
        return 1
    return max(1, min(1000, n))


#: Environment that makes a PTY emit PLAIN TEXT instead of colour, cursor
#: addressing and OSC hyperlinks.
#:
#: Applied by default (see ``VM.connect_pty(plain=...)``). The overwhelmingly
#: common consumer of a PTY here is a program, not a person: escape sequences
#: are noise it has to strip, and stripping them is lossy - `\x1b[2K` plus `\r`
#: means "rewrite this line", so discarding the codes leaves every intermediate
#: frame of a progress bar concatenated. Far better to ask the program not to
#: emit them.
#:
#: ``TERM=dumb`` also suppresses cursor addressing, so a full-screen TUI (vim,
#: an interactive Claude Code session) will refuse or degrade - pass
#: ``plain=False`` when a human is actually watching.
PLAIN_PTY_ENV: dict[str, str] = {
    "TERM": "dumb",
    "NO_COLOR": "1",
    "FORCE_COLOR": "0",
    "CLICOLOR": "0",
}


def _build_pty_ws_url(base_url: str, vm_id: str, session_id: str, params: dict[str, Any]) -> str:
    """Build the ``wss://`` PTY URL for ``base_url`` (the VM's regional base)."""
    http_url = f"{_normalize_base_url(base_url)}{_vm_path(vm_id)}/sessions/{_segment(session_id)}/pty"
    parsed = urllib.parse.urlsplit(http_url)
    if parsed.scheme == "https":
        scheme = "wss"
    elif parsed.scheme == "http":
        scheme = "ws"
    else:
        raise ValueError(f"unsupported PTY WebSocket protocol: {parsed.scheme}")
    pairs: list[tuple[str, str]] = []
    for key, value in params.items():
        if value is None:
            continue
        if isinstance(value, bool):
            value = "true" if value else "false"
        pairs.append((key, str(value)))
    query = urllib.parse.urlencode(pairs)
    return urllib.parse.urlunsplit((scheme, parsed.netloc, parsed.path, query, ""))


# What a policy read reports but an update refuses, so a policy read back can
# be sent as an update.
_READ_ONLY_POLICY_FIELDS = frozenset({"hostname", "mitm_domains", "warnings"})


def _policy_update(policies: Any) -> Any:
    """Rules and secrets merge by name: a ``None`` one is removed."""
    if dataclasses.is_dataclass(policies) and not isinstance(policies, type):
        policies = {field.name: getattr(policies, field.name) for field in dataclasses.fields(policies)}
    if not isinstance(policies, dict):
        return policies
    # A policy read back masks its secrets as ``***``, which a write refuses;
    # leaving them out keeps them as they are.
    return {
        key: _explicit_nulls({name: item for name, item in value.items() if not (key == "secrets" and item == "***")})
        if key in ("rules", "secrets") and isinstance(value, dict)
        else value
        for key, value in policies.items()
        if key not in _READ_ONLY_POLICY_FIELDS
    }


def _explicit_nulls(items: Any) -> Any:
    """In a map an update merges by name, a ``None`` entry removes that name, so
    it must reach the wire as ``null`` rather than be pruned like an unset
    field. A dataclass passes as it is: there ``None`` means unset."""
    if not isinstance(items, dict):
        return items
    return {name: _EXPLICIT_NULL if item is None else item for name, item in items.items()}


def _drop_none(value: Any) -> Any:
    if value is _EXPLICIT_NULL:
        return None
    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        value = {field.name: getattr(value, field.name) for field in dataclasses.fields(value)}
    if isinstance(value, list):
        return [_drop_none(item) for item in value]
    if isinstance(value, dict):
        return {key: _drop_none(item) for key, item in value.items() if item is not None}
    return value


def _decode_model(model: type[Model], payload: dict[str, Any]) -> Model:
    """Decode known response fields and require all mandatory model fields.

    Responses only. Unknown keys are dropped, which is right for a payload the
    server sent and wrong for one a caller wrote: it would swallow a typo that
    the server would have rejected by name.
    """
    fields = dataclasses.fields(model)
    hints = get_type_hints(model)
    values = {
        field.name: _decode_value(hints[field.name], payload[field.name]) for field in fields if field.name in payload
    }
    return model(**values)


def _decode_value(annotation: Any, value: Any) -> Any:
    if value is None:
        return None
    origin = get_origin(annotation)
    if origin is list:
        (item_type,) = get_args(annotation)
        return [_decode_value(item_type, item) for item in value]
    if origin is dict:
        _, value_type = get_args(annotation)
        return {key: _decode_value(value_type, item) for key, item in value.items()}
    # A union with a Literal member (PolicyAction: a verb or an object) is a
    # typing.Union, not a types.UnionType.
    if origin in (types.UnionType, Union):
        args = get_args(annotation)
        model_types = [member for member in args if isinstance(member, type) and dataclasses.is_dataclass(member)]
        if isinstance(value, dict):
            candidates: list[tuple[tuple[int, int], type[Any]]] = []
            for model_type in model_types:
                tag = get_type_hints(model_type).get("type")
                if get_origin(tag) is Literal and value.get("type") not in get_args(tag):
                    continue
                fields = dataclasses.fields(model_type)
                field_names = {field.name for field in fields}
                required = {
                    field.name
                    for field in fields
                    if field.default is dataclasses.MISSING and field.default_factory is dataclasses.MISSING
                }
                if required.issubset(value):
                    candidates.append(
                        (
                            (len(required), len(field_names.intersection(value))),
                            model_type,
                        )
                    )
            if candidates:
                _, model_type = max(candidates, key=lambda candidate: candidate[0])
                return _decode_model(model_type, value)
        # Optional[list[Dataclass]] / Optional[dict[str, Dataclass]]: the
        # single non-null member is itself a parameterized container, not a
        # bare dataclass type (that case is handled above), so it never
        # matched `model_types` and fell through to a raw passthrough -
        # e.g. PolicyDoc.policies: list[PolicyEntry] | None decoded as
        # plain dicts instead of PolicyEntry instances. Recurse into the
        # single non-null member so its own list/dict branch above can
        # decode each item.
        non_none = [member for member in args if member is not type(None)]
        if len(non_none) == 1 and get_origin(non_none[0]) in (list, dict):
            return _decode_value(non_none[0], value)
        return value
    if isinstance(annotation, type) and dataclasses.is_dataclass(annotation):
        return _decode_model(annotation, value)
    return value


def _parse_json(text: str) -> Any:
    if not text:
        return {}
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return None


_HTTP_ERROR_ADAPTER = TypeAdapter(ErrorBody)
_FILE_ERROR_ADAPTER = TypeAdapter(SyncFileError)
_ERROR_SCHEMA = json.loads(package_files("arker").joinpath("_openapi.json").read_text())
_ERROR_VALIDATORS = {
    file: Draft202012Validator(
        {**_ERROR_SCHEMA, "$ref": f"#/components/schemas/{name}"}, format_checker=FormatChecker()
    )
    for file, name in ((False, "ErrorBody"), (True, "SyncFileError"))
}


def _server_error(raw: Any, status: int, *, file: bool = False) -> ArkerError:
    if not isinstance(raw, dict) or not isinstance(raw.get("code"), str) or not isinstance(raw.get("message"), str):
        return ArkerError("internal", "Malformed API error response", status, raw=raw)
    try:
        _ERROR_VALIDATORS[file].validate(raw)
        body = (_FILE_ERROR_ADAPTER if file else _HTTP_ERROR_ADAPTER).validate_python(raw)
    except (ValidationError, SchemaValidationError):
        body = None
    return ArkerError(raw["code"], raw["message"], status, body, raw)


def _extract_error(payload: Any, status: int = 0) -> ArkerError | None:
    if not isinstance(payload, dict) or set(payload) != {"error"}:
        return None
    raw = payload["error"]
    if not isinstance(raw, dict) or not isinstance(raw.get("code"), str) or not isinstance(raw.get("message"), str):
        return None
    return _server_error(raw, status)


def _wire_retry_after(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= 4294967295:
        return None
    return float(value)


def _retry_after_hint(error: ArkerError | None) -> float | None:
    return _wire_retry_after(_object(error.raw).get("retry_after_seconds")) if error else None


def _delete_after_failed_build(vm: VM, attempts: int = 3, base_delay_s: float = 1.0) -> None:
    for attempt in range(attempts):
        try:
            vm.delete()
            return
        except Exception as error:
            if attempt == attempts - 1:
                warnings.warn(
                    f"build failed and VM {vm.id} could not be deleted: {error}", RuntimeWarning, stacklevel=4
                )
                return
            time.sleep(base_delay_s * (attempt + 1))


def _is_retryable(error: ArkerError) -> bool:
    """Whether the same request could succeed later."""
    if error.status == 409:
        return _retry_after_hint(error) is not None
    if error.status == 429:
        return error.code != "quota_exceeded"
    return error.status == 408 or error.status >= 500


def _work(error: ArkerError) -> str | None:
    """What the API says became of the work, if it says."""
    return _object(_object(error.raw).get("recovery")).get("work")


def _never_started(error: ArkerError) -> bool:
    return (
        _work(error) == "not_started"
        or error.code == "request_timeout"
        or (error.code == "rate_limited" and _object(_object(error.raw).get("details")).get("limiter") == "arker")
    )


def _object(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _ulid() -> str:
    raw = ((int(time.time() * 1000) & ((1 << 48) - 1)) << 80) | secrets.randbits(80)
    out = []
    for _ in range(26):
        out.append(ULID_ALPHABET[raw & 31])
        raw >>= 5
    return "".join(reversed(out))


def _is_windows_path(path: str) -> bool:
    r"""Whether ``path`` names a Windows drive (``C:\...`` or ``C:/...``) or a
    UNC share (``\\server\share``).

    The VM record has no OS field, so a remote path's shape is how sync_dir
    recognises a Windows guest."""
    if path.startswith("\\\\"):
        return True
    return len(path) >= 3 and path[0].isascii() and path[0].isalpha() and path[1] == ":" and path[2] in "\\/"


def _sync_mode(mode: int, windows: bool) -> int | None:
    """The permission bits sync_dir compares for a file.

    A Windows VM keeps no POSIX permission bits after tar.exe extracts, so on
    Windows only file content is compared (``None``); Linux compares
    ``mode & 0o7777``."""
    if windows:
        return None
    return mode & 0o7777


def _windows_extract_command(remote_tar: str, remote_root: str) -> str:
    """The command that extracts ``remote_tar`` into ``remote_root`` in a
    Windows guest.

    A Windows VM runs commands through cmd.exe, so the work is a PowerShell
    script handed over as base64 (``-EncodedCommand``, UTF-16LE) and cmd.exe
    interprets nothing inside it. ``tar.exe`` is the archive tool that ships
    with Windows and reads both .tar and .tar.gz. The script keeps a native
    command's stderr warning from failing a good extract: a global
    ``$ErrorActionPreference='Stop'`` lets Windows PowerShell 5.1 turn
    redirected stderr into a terminating NativeCommandError."""

    def quote(value: str) -> str:
        # PowerShell also treats the typographic single quotes as string
        # delimiters, so double each of them along with the ASCII apostrophe.
        return "'" + re.sub("['\u2018\u2019\u201a\u201b]", lambda m: m.group(0) * 2, value) + "'"

    script = "; ".join(
        (
            "$ProgressPreference='SilentlyContinue'",
            f"try {{ [void][IO.Directory]::CreateDirectory({quote(remote_root)}) }} "
            "catch { [Console]::Error.WriteLine($_); exit 1 }",
            f"tar.exe -xpf {quote(remote_tar)} -C {quote(remote_root)}",
            "if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
            f"Remove-Item -LiteralPath {quote(remote_tar)} -Force -ErrorAction Stop",
        )
    )
    encoded = base64.b64encode(script.encode("utf-16-le")).decode("ascii")
    return f"powershell.exe -NoProfile -NonInteractive -EncodedCommand {encoded}"


def _decode_bytes(text: str, encoding: str) -> bytes:
    if encoding == "base64":
        return base64.b64decode(text)
    return text.encode("utf-8", "replace")


def _assert_write_complete(result: SyncWriteResult, context: str) -> None:
    if result.complete and result.written:
        return
    raise ArkerError("internal", f"{context} did not complete", 200)


@dataclasses.dataclass
class SyncDirResult:
    """Outcome of :meth:`VM.sync_dir`."""

    sent: int = 0
    """Files uploaded (new or changed)."""
    skipped: int = 0
    """Files whose remote hash already matched (nothing sent)."""
    bytes_sent: int = 0
    """Total bytes of the uploaded files."""
    manifest_truncated: bool = False
    """True when the VM's manifest hit the server's 50,000-entry cap and was
    truncated. Everything beyond the cap is invisible to the diff, so it is
    treated as changed and re-uploaded - the sync stays CORRECT but stops being
    a delta. If you see this, split the sync into subdirectories."""


def _file_hash_cached(
    abs_path: str,
    size: int,
    mtime_ns: int,
    cache: dict[str, tuple[int, int, str]] | None,
) -> str:
    """Lowercase-hex sha256 of a file, reusing ``cache`` when (size, mtime) are
    unchanged. The cache is a pure accelerator: on any mismatch (or no cache) the
    file is re-hashed, so a stale cache entry can never cause a wrong upload."""
    if cache is not None:
        cached = cache.get(abs_path)
        if cached is not None and cached[0] == size and cached[1] == mtime_ns:
            return cached[2]
    hasher = hashlib.sha256()
    with open(abs_path, "rb") as fh:
        for block in iter(lambda: fh.read(1024 * 1024), b""):
            hasher.update(block)
    digest = hasher.hexdigest()
    if cache is not None:
        cache[abs_path] = (size, mtime_ns, digest)
    return digest


def _session_info(payload: dict[str, Any]) -> Session:
    return _decode_model(Session, payload)


def _filesystem(payload: dict[str, Any]) -> Filesystem:
    return _decode_model(Filesystem, payload)


def _mount(payload: dict[str, Any]) -> Mount:
    return _decode_model(Mount, payload)


def _vm_info(payload: dict[str, Any]) -> Vm:
    return _decode_model(Vm, payload)


def _terminal_state(state: str | None, exit_code: int | None) -> str:
    """Terminal state for a finished run.

    A negative ``exit_code`` means no process status was obtained - the run was
    killed or the compute was lost - which is ``"failed"``. Keeps the
    synchronous run result and :meth:`VM.get_run` reporting the same state for
    the same run.
    """
    if exit_code is not None and exit_code < 0:
        return "failed"
    return state or "completed"


def _run_response(payload: dict[str, Any]) -> RunResult:
    response = _decode_value(RunResponse, payload)
    if isinstance(response, CompletedRunResponse):
        return CompletedRunResult(
            stdout=_as_text(_decode_bytes(response.stdout, response.stdout_encoding)),
            session_id=getattr(response, "session_id", None),
            stderr=_as_text(_decode_bytes(response.stderr, response.stderr_encoding)),
            stdout_bytes=_decode_bytes(response.stdout, response.stdout_encoding),
            stderr_bytes=_decode_bytes(response.stderr, response.stderr_encoding),
            exit_code=response.exit_code,
            run_id=response.run_id,
            state=_terminal_state(response.state, response.exit_code),
            fail_reason=_optional_str(payload.get("fail_reason")),
        )

    if isinstance(response, BackgroundRunResponse):
        return BackgroundRunResult(
            run_id=response.run_id,
            session_id=getattr(response, "session_id", None),
            state=response.state or "running",
        )

    raise ArkerError("internal", "unrecognized run response shape", 200)


def _run_to_completed_result(run: RunRecord) -> CompletedRunResult:
    """Project a terminal run-status (:class:`Run`) into the
    :class:`CompletedRunResult` a synchronous :meth:`VM.run` resolves to. The
    stored run carries no memory-override fields, so those stay ``None``.

    ``run.stdout``/``run.stderr`` are already bytes - :func:`_run_status_response`
    decodes at the wire boundary - so they pass through untouched here. Decoding
    again would corrupt base64 payloads."""
    return CompletedRunResult(
        stdout=run.stdout,
        stderr=run.stderr,
        stdout_bytes=run.stdout_bytes,
        stderr_bytes=run.stderr_bytes,
        exit_code=run.exit_code,
        run_id=run.run_id,
        session_id=run.session_id,
        state=run.state,
        fail_reason=run.fail_reason,
    )


def _run_status_response(payload: dict[str, Any]) -> Run:
    return _decode_model(Run, payload)


def _decode_run_record(wire: Run) -> RunRecord:
    """Project a wire run record into :class:`RunRecord`, decoding
    ``stdout``/``stderr`` to bytes."""
    fields = dataclasses.asdict(wire)
    stdout_bytes = _decode_bytes(wire.stdout, wire.stdout_encoding)
    stderr_bytes = _decode_bytes(wire.stderr, wire.stderr_encoding)
    fields["stdout"] = _as_text(stdout_bytes)
    fields["stderr"] = _as_text(stderr_bytes)
    return RunRecord(**fields, stdout_bytes=stdout_bytes, stderr_bytes=stderr_bytes)


def _org_runs_response(payload: dict[str, Any]) -> ListOrgRunsResponse:
    return _decode_model(ListOrgRunsResponse, payload)


def _optional_str(value: Any) -> str | None:
    return value if isinstance(value, str) else None


def _optional_int(value: Any) -> int | None:
    return int(value) if isinstance(value, int) else None
