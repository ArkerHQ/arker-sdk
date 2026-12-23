# Generated from openapi.json by scripts/generate-openapi. Do not edit.
from __future__ import annotations

import urllib.parse
from collections.abc import Callable, Iterator, Sequence
from typing import TYPE_CHECKING, Any, Literal

from .api_models import *  # noqa: F403

if TYPE_CHECKING:
    from ..computer import VM, VmList


def _segment(value: str) -> str:
    return urllib.parse.quote(value, safe="")


def _pages(
    fetch: Callable[..., Any], rows: str, *, cursor: str | None, query_in_cursor: bool = False, **options: Any
) -> Iterator[Any]:
    while True:
        page = fetch(cursor=cursor, **options)
        yield from getattr(page, rows)
        if not page.next_cursor or page.next_cursor == cursor:
            return
        cursor = page.next_cursor
        if query_in_cursor:  # the cursor holds the query it continues
            options = {"limit": options["limit"]}


class ClientMethods:
    def _call(self, returns: Any, method: str, path: str, **request: Any) -> Any:
        raise NotImplementedError

    def _vm_list(self, page: ListVmsResponse) -> VmList:
        raise NotImplementedError

    def create_api_key(
        self, *, name: str | None = None, scopes: Sequence[ApiKeyScope | dict[str, Any]] | None = None
    ) -> CreatedApiKey:
        """Create an API key, optionally limited to VMs or one pool. The key has its creator's role and is
        returned only once. A key limited to a pool manages that pool's keys only; a key limited to VMs
        manages none."""
        return self._call(CreatedApiKey, "POST", "/v1/api-keys", body={"name": name, "scopes": scopes}, control=True)

    def create_filesystem(self, *, name: str, type: Literal["s3", "cache"] | None = None) -> Filesystem:
        """Create a shared filesystem owned by the authenticated caller's organization."""
        return self._call(Filesystem, "POST", "/v1/filesystems", body={"name": name, "type": type})

    def create_pool(self, request: CreatePoolRequest | dict[str, Any]) -> Pool:
        """Create a pool accessible through the regional endpoint used to invoke this operation. A `managed`
        pool starts `running`; a `byoc` or `self_hosted` pool starts `creating`. Requires an admin API key
        not limited to a VM or pool. Returns 404 when pools are not enabled for the organization.
        `self_hosted` pools may be unavailable to the organization or in the region, and creating one then
        returns 422 `unsupported_operation`. Returns 429 `quota_exceeded` when the organization already has
        as many pools in the region as its `pools` quota allows, or when a `managed` pool would take the
        organization's `managed` pools in the region past its `vcpus`, `ram_mib` or `disk_mib` quota."""
        return self._call(Pool, "POST", "/v1/pools", body=request)

    def delete_filesystem(self, filesystem_id: str) -> DeleteFilesystemResponse:
        """Delete a shared filesystem after all VM mounts have been removed."""
        return self._call(DeleteFilesystemResponse, "DELETE", f"/v1/filesystems/{_segment(filesystem_id)}")

    def delete_pool(self, pool_id: str) -> Pool:
        """Do NOT invoke this unless you're sure you want to completely delete the pool. Resize to zero in most
        cases, e.g. to end Arker billing. The pool turns `deleting`, its workers are told to leave, every VM
        in it is deleted, and its API keys are revoked once it is gone. Refused during a commitment.
        Deleting a pool that is already deleting answers the same way. Requires an admin API key with access
        to the pool. Returns 404 when pools are not enabled for the organization."""
        return self._call(Pool, "DELETE", f"/v1/pools/{_segment(pool_id)}")

    def get_filesystem(self, filesystem_id: str) -> Filesystem:
        """Return one shared filesystem visible to the authenticated caller."""
        return self._call(Filesystem, "GET", f"/v1/filesystems/{_segment(filesystem_id)}")

    def get_pool(self, pool_id: str) -> Pool:
        """Return one of the organization's pools, including while it is `deleting`. Returns 404 when pools are
        not enabled for the organization."""
        return self._call(Pool, "GET", f"/v1/pools/{_segment(pool_id)}")

    def health(self) -> HealthResponse:
        """Public health and readiness probe. Returns service status and server time."""
        return self._call(HealthResponse, "GET", "/v1/health")

    def list_api_keys(self) -> ListApiKeysResponse:
        """List the organization's unrevoked API keys, newest first. A key limited to a pool manages that
        pool's keys only; a key limited to VMs manages none."""
        return self._call(ListApiKeysResponse, "GET", "/v1/api-keys", control=True)

    def list_events(
        self,
        *,
        search: str | None = None,
        category: str | None = None,
        actions: list[str] | None = None,
        states: list[str] | None = None,
        regions: list[str] | None = None,
        vm_ids: list[str] | None = None,
        actors: list[str] | None = None,
        actor_types: list[str] | None = None,
        request_ids: list[str] | None = None,
        error_codes: list[str] | None = None,
        exit_code: int | None = None,
        requested_at_gte: str | None = None,
        requested_at_lt: str | None = None,
        started_at_gte: str | None = None,
        started_at_lt: str | None = None,
        ended_at_gte: str | None = None,
        ended_at_lt: str | None = None,
        duration_ms_gte: int | None = None,
        duration_ms_lt: int | None = None,
        order_by: str | None = None,
        order: str | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> ListEventsResponse:
        """A record of compute and administrative operations. Requests to a VM's ports and refused outbound
        requests are not listed."""
        return self._call(
            ListEventsResponse,
            "GET",
            "/v1/events",
            query={
                "search": search,
                "category": category,
                "actions": actions,
                "states": states,
                "regions": regions,
                "vm_ids": vm_ids,
                "actors": actors,
                "actor_types": actor_types,
                "request_ids": request_ids,
                "error_codes": error_codes,
                "exit_code": exit_code,
                "requested_at_gte": requested_at_gte,
                "requested_at_lt": requested_at_lt,
                "started_at_gte": started_at_gte,
                "started_at_lt": started_at_lt,
                "ended_at_gte": ended_at_gte,
                "ended_at_lt": ended_at_lt,
                "duration_ms_gte": duration_ms_gte,
                "duration_ms_lt": duration_ms_lt,
                "order_by": order_by,
                "order": order,
                "limit": limit,
                "cursor": cursor,
            },
            control=True,
        )

    def all_events(
        self,
        *,
        search: str | None = None,
        category: str | None = None,
        actions: list[str] | None = None,
        states: list[str] | None = None,
        regions: list[str] | None = None,
        vm_ids: list[str] | None = None,
        actors: list[str] | None = None,
        actor_types: list[str] | None = None,
        request_ids: list[str] | None = None,
        error_codes: list[str] | None = None,
        exit_code: int | None = None,
        requested_at_gte: str | None = None,
        requested_at_lt: str | None = None,
        started_at_gte: str | None = None,
        started_at_lt: str | None = None,
        ended_at_gte: str | None = None,
        ended_at_lt: str | None = None,
        duration_ms_gte: int | None = None,
        duration_ms_lt: int | None = None,
        order_by: str | None = None,
        order: str | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> Iterator[Event]:
        """Walk every page of the listing above, from ``cursor`` on."""
        return _pages(
            self.list_events,
            "events",
            search=search,
            category=category,
            actions=actions,
            states=states,
            regions=regions,
            vm_ids=vm_ids,
            actors=actors,
            actor_types=actor_types,
            request_ids=request_ids,
            error_codes=error_codes,
            exit_code=exit_code,
            requested_at_gte=requested_at_gte,
            requested_at_lt=requested_at_lt,
            started_at_gte=started_at_gte,
            started_at_lt=started_at_lt,
            ended_at_gte=ended_at_gte,
            ended_at_lt=ended_at_lt,
            duration_ms_gte=duration_ms_gte,
            duration_ms_lt=duration_ms_lt,
            order_by=order_by,
            order=order,
            limit=limit,
            cursor=cursor,
            query_in_cursor=True,
        )

    def list_filesystems(
        self, *, cursor: str | None = None, limit: int | None = None, name_prefix: str | None = None
    ) -> ListFilesystemsResponse:
        """List shared filesystems visible to the authenticated caller."""
        return self._call(
            ListFilesystemsResponse,
            "GET",
            "/v1/filesystems",
            query={"cursor": cursor, "limit": limit, "name_prefix": name_prefix},
        )

    def all_filesystems(
        self, *, cursor: str | None = None, limit: int | None = None, name_prefix: str | None = None
    ) -> Iterator[Filesystem]:
        """Walk every page of the listing above, from ``cursor`` on."""
        return _pages(self.list_filesystems, "filesystems", cursor=cursor, limit=limit, name_prefix=name_prefix)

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
        """Deprecated: use `GET /v1/events`, which lists every action across regions. Lists pending, running,
        and finished runs plus fork and sync activity in the serving endpoint's region. Runs remain visible
        after their VM is deleted, within the retained history window. Query regional endpoints separately
        to list across regions. Placement query parameters are not supported."""
        return self._call(
            ListOrgRunsResponse,
            "GET",
            "/v1/runs",
            query={
                "since": since,
                "until": until,
                "vm": vm,
                "vms": ",".join(vm_ids) if vm_ids else None,
                "search": search,
                "limit": limit,
                "offset": offset,
                "lite": lite,
                "runtime": runtime,
                "endpoint": endpoint,
                "actions": ",".join(actions) if actions else None,
                "status": ",".join(status) if status else None,
                "status_min": status_min,
                "status_max": status_max,
                "sort": sort,
                "dir": dir,
            },
            control=True,
        )

    def list_pool_workers(self, pool_id: str) -> ListPoolWorkersResponse:
        """List the workers of a `byoc` or `self_hosted` pool. Unsupported on a `managed` pool. Returns 404
        when pools are not enabled for the organization."""
        return self._call(ListPoolWorkersResponse, "GET", f"/v1/pools/{_segment(pool_id)}/workers")

    def list_pools(self, *, cursor: str | None = None, limit: int | None = None) -> ListPoolsResponse:
        """List the organization's pools in this region, newest first; at https://arker.ai/api without a
        `region` query parameter, in every region. A key limited to a pool lists that pool only. A pool
        being deleted is listed until it is gone. Returns 404 when pools are not enabled for the
        organization."""
        return self._call(ListPoolsResponse, "GET", "/v1/pools", query={"cursor": cursor, "limit": limit}, control=True)

    def all_pools(self, *, cursor: str | None = None, limit: int | None = None) -> Iterator[Pool]:
        """Walk every page of the listing above, from ``cursor`` on."""
        return _pages(self.list_pools, "pools", cursor=cursor, limit=limit)

    def list_regions(self) -> ListRegionsResponse:
        """Public placement catalog. Each item supplies the provider, region, regional endpoint, and the
        platforms the placement serves. Every listed placement accepts fork, run, and sync requests.
        Unavailable placements are omitted."""
        return self._call(ListRegionsResponse, "GET", "/v1/regions", control=True)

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
        """List VMs visible to the authenticated caller, optionally filtered by region, provider, owner,
        visibility, lifecycle state, platform, creation time, or metadata. All filters compose with AND
        semantics."""
        return self._vm_list(
            self._call(
                ListVmsResponse,
                "GET",
                "/v1/vms",
                query={
                    "cursor": cursor,
                    "limit": limit,
                    "region": region,
                    "provider": provider,
                    "org_id": org_id,
                    "public": public,
                    "state": state,
                    "platform": platform,
                    "created_after": created_after,
                    "created_before": created_before,
                    "pool_id": pool_id,
                    "metadata": metadata,
                },
                control=True,
            )
        )

    def all_vms(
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
    ) -> Iterator[VM]:
        """Walk every page of the listing above, from ``cursor`` on."""
        return _pages(
            self.list_vms,
            "vms",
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

    def retire_pool_worker(
        self, pool_id: str, worker_id: str, *, revoke_all_pool_keys: bool
    ) -> RetirePoolWorkerResponse:
        """Requires an organization administrator with an unrestricted credential. For self-hosted pools,
        revoke_all_pool_keys must be true. This withdraws shared credentials for all workers in the pool and
        interrupts peers until they have new keys. For BYOC, set it to false to retire only this host.
        Previously issued storage grants can remain valid after the response."""
        return self._call(
            RetirePoolWorkerResponse,
            "POST",
            f"/v1/pools/{_segment(pool_id)}/workers/{_segment(worker_id)}/retire",
            body={"revoke_all_pool_keys": revoke_all_pool_keys},
        )

    def revoke_api_key(self, api_key_id: str) -> None:
        """Revoke an API key; requests with it are refused within about 30 seconds. A key limited to a pool
        manages that pool's keys only; a key limited to VMs manages none."""
        return self._call(None, "DELETE", f"/v1/api-keys/{_segment(api_key_id)}", control=True)

    def update_pool(self, pool_id: str, request: UpdatePoolRequest | dict[str, Any]) -> Pool:
        """Rename or resize a pool; commitments may be unavailable. Requires an admin API key with access to
        the pool. Returns 404 when pools are not enabled for the organization. Growing a `managed` pool
        returns 429 `quota_exceeded` when the organization's `managed` pools in the region would reserve
        more than its `vcpus`, `ram_mib` or `disk_mib` quota."""
        return self._call(
            Pool, "PATCH", f"/v1/pools/{_segment(pool_id)}", body=request, keep_nulls=isinstance(request, dict)
        )

    def whoami(self) -> WhoamiResponse:
        """Returns the organization associated with the authenticated API key or session."""
        return self._call(WhoamiResponse, "GET", "/v1/whoami", control=True)


class VmMethods:
    id: str

    def _call(self, returns: Any, method: str, path: str, **request: Any) -> Any:
        raise NotImplementedError

    def cancel_run(self, run_id: str) -> CancelRunResponse:
        """Request cancellation of an in-flight run."""
        return self._call(CancelRunResponse, "DELETE", f"/v1/vms/{_segment(self.id)}/runs/{_segment(run_id)}")

    def create_mount(self, *, filesystem_id: str, path: str | None = None) -> Mount:
        """Mount an existing filesystem into this VM at `path`. Repeating the same filesystem and path returns
        the existing mount. Returns `ErrorResponse` code `conflict` if another filesystem occupies the path
        or this filesystem is mounted at another path on the VM."""
        return self._call(
            Mount, "POST", f"/v1/vms/{_segment(self.id)}/mounts", body={"filesystem_id": filesystem_id, "path": path}
        )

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
        """Create a persistent command session in a VM."""
        return self._call(
            Session,
            "POST",
            f"/v1/vms/{_segment(self.id)}/sessions",
            body={"env": env, "cwd": cwd, "pty": pty, "cols": cols, "rows": rows, "command": command},
        )

    def delete_mount(self, mount_id: str) -> DeleteMountResponse:
        """Remove a persistent filesystem mount from a VM."""
        return self._call(DeleteMountResponse, "DELETE", f"/v1/vms/{_segment(self.id)}/mounts/{_segment(mount_id)}")

    def delete_session(self, session_id: str) -> DeleteSessionResponse:
        """Close and remove a persistent VM session. Every run admitted to the session ends `cancelled`,
        including queued and backgrounded runs, and everything the session started, detached processes
        included, is stopped. A request that names the session after the delete begins is refused. If the
        delete cannot complete it returns 503, and the session stays hidden and refuses new runs until a
        retried delete finishes it. An id that is not a session of this VM, including one already deleted,
        returns 404."""
        return self._call(
            DeleteSessionResponse, "DELETE", f"/v1/vms/{_segment(self.id)}/sessions/{_segment(session_id)}"
        )

    def delete(self) -> DeleteVmResponse:
        """Delete a VM owned by the authenticated caller."""
        return self._call(DeleteVmResponse, "DELETE", f"/v1/vms/{_segment(self.id)}")

    def get_session(self, session_id: str) -> Session:
        """Return one persistent VM session."""
        return self._call(Session, "GET", f"/v1/vms/{_segment(self.id)}/sessions/{_segment(session_id)}")

    def get_metrics(
        self, *, started_at_gte: str | None = None, started_at_lt: str | None = None, step: int | None = None
    ) -> VmMetrics:
        """Get a VM's key metrics including resource usage."""
        return self._call(
            VmMetrics,
            "GET",
            f"/v1/vms/{_segment(self.id)}/metrics",
            query={"started_at_gte": started_at_gte, "started_at_lt": started_at_lt, "step": step},
        )

    def get_policies(self) -> PolicyDoc:
        """Deprecated: read `policies` on `GET /v1/vms/{id}`. Returns the VM's network policy together with its
        derived inbound exposure and enforcement metadata. The base application hostname is nullable; non-
        default ports use `<vm>-<port>.<provider>-<region>.arker.app`."""
        return self._call(PolicyDoc, "GET", f"/v1/vms/{_segment(self.id)}/policies")

    def list_mounts(
        self, *, cursor: str | None = None, limit: int | None = None, filesystem_id: str | None = None
    ) -> ListMountsResponse:
        """List persistent filesystem mounts for one VM, optionally filtered by filesystem."""
        return self._call(
            ListMountsResponse,
            "GET",
            f"/v1/vms/{_segment(self.id)}/mounts",
            query={"cursor": cursor, "limit": limit, "filesystem_id": filesystem_id},
        )

    def all_mounts(
        self, *, cursor: str | None = None, limit: int | None = None, filesystem_id: str | None = None
    ) -> Iterator[Mount]:
        """Walk every page of the listing above, from ``cursor`` on."""
        return _pages(self.list_mounts, "mounts", cursor=cursor, limit=limit, filesystem_id=filesystem_id)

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
        """List recorded runs for one VM, with optional lifecycle and time filters."""
        return self._call(
            ListRunsResponse,
            "GET",
            f"/v1/vms/{_segment(self.id)}/runs",
            query={
                "cursor": cursor,
                "limit": limit,
                "state": state,
                "started_after": started_after,
                "started_before": started_before,
                "completed_after": completed_after,
            },
        )

    def all_runs(
        self,
        *,
        cursor: str | None = None,
        limit: int | None = None,
        state: str | None = None,
        started_after: str | None = None,
        started_before: str | None = None,
        completed_after: str | None = None,
    ) -> Iterator[RunSummary]:
        """Walk every page of the listing above, from ``cursor`` on."""
        return _pages(
            self.list_runs,
            "runs",
            cursor=cursor,
            limit=limit,
            state=state,
            started_after=started_after,
            started_before=started_before,
            completed_after=completed_after,
        )

    def list_sessions(
        self, *, cursor: str | None = None, limit: int | None = None, state: str | None = None
    ) -> ListSessionsResponse:
        """List persistent command sessions for one VM."""
        return self._call(
            ListSessionsResponse,
            "GET",
            f"/v1/vms/{_segment(self.id)}/sessions",
            query={"cursor": cursor, "limit": limit, "state": state},
        )

    def all_sessions(
        self, *, cursor: str | None = None, limit: int | None = None, state: str | None = None
    ) -> Iterator[Session]:
        """Walk every page of the listing above, from ``cursor`` on."""
        return _pages(self.list_sessions, "sessions", cursor=cursor, limit=limit, state=state)

    def update_session(
        self, session_id: str, *, cols: int | None = None, rows: int | None = None, timeout_secs: int | None = None
    ) -> PatchSessionResponse:
        """Resize the session's PTY (cols/rows). A resize applies at once to the session's open terminal,
        attached or detached, and is the size the next attach opens at. REST equivalent of the WebSocket
        {"type":"resize"} control frame - usable from any client, attached or not."""
        return self._call(
            PatchSessionResponse,
            "PATCH",
            f"/v1/vms/{_segment(self.id)}/sessions/{_segment(session_id)}",
            body={"cols": cols, "rows": rows, "timeout_secs": timeout_secs},
        )

    def set_policies(self, doc: PolicyWriteRequest | PolicyDoc | dict[str, Any]) -> PolicyDoc:
        """Deprecated: use `policies` on `PATCH /v1/vms/{id}`, which changes rules by id without resending the
        others. Replaces the network rules of a mutable VM owned by the authenticated caller and applies
        them to the running VM. Schedule rules are kept, and so are secrets the request does not name. Rules
        in the ordered list get ids `rule-0`, `rule-1`, ..., skipping any id a kept rule has, and priorities
        that keep their order. Public base VMs are immutable."""
        return self._call(PolicyDoc, "PUT", f"/v1/vms/{_segment(self.id)}/policies", body=doc)

    def restart(self) -> None:
        """Restart a VM from its disk. Running commands are cancelled, and anything held only in memory is
        lost. Sessions keep their working directory and exported environment variables. Returns once the VM
        is ready."""
        return self._call(None, "POST", f"/v1/vms/{_segment(self.id)}/restart")
