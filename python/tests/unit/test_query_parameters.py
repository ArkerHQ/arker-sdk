"""Each SDK call sends every current query parameter openapi.json declares for it, and no deprecated one.

A sync that adds a parameter fails here until the method takes it, so the
SDK cannot quietly lag its contract.
"""

from __future__ import annotations

import json
import urllib.parse
from collections.abc import Callable
from contextlib import contextmanager
from pathlib import Path

import httpx2 as httpx
import pytest

import arker.computer as sdk

SPEC = json.loads((Path(__file__).parents[3] / "openapi.json").read_text())
T = "2026-01-01T00:00:00Z"

# Operations with query parameters that this SDK does not call.
NOT_CALLED = {"listEvents", "getVmMetrics"}
WORKER_PROTOCOL = {"$ref": "#/components/parameters/WorkerIncarnation"}


def spec_query_parameters() -> dict[str, set[str]]:
    def resolve(parameter: dict) -> dict:
        ref = parameter.get("$ref")
        return SPEC["components"]["parameters"][ref.rsplit("/", 1)[-1]] if ref else parameter

    found: dict[str, set[str]] = {}
    for item in SPEC["paths"].values():
        for method, operation in item.items():
            if method == "parameters":
                continue
            raw = item.get("parameters", []) + operation.get("parameters", [])
            # The pool worker protocol is spoken by workers, not by the SDK.
            if WORKER_PROTOCOL in raw:
                continue
            names = {p["name"] for p in map(resolve, raw) if p["in"] == "query" and not p.get("deprecated")}
            if names:
                found[operation["operationId"]] = names
    return found


class Sent(Exception):
    def __init__(self, url: str) -> None:
        self.keys = set(urllib.parse.parse_qs(urllib.parse.urlsplit(url).query))


def stop_at_request(request: httpx.Request) -> httpx.Response:
    raise Sent(str(request.url))


@contextmanager
def capture(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(sdk, "_http_client", httpx.Client(transport=httpx.MockTransport(stop_at_request)))

    def open_pty(*, url: str, **_: object) -> None:
        raise Sent(url)

    monkeypatch.setattr(sdk, "Pty", open_pty)
    with pytest.raises(Sent) as sent:
        yield sent


# Each call passes every option its method takes.
CALLS: dict[str, Callable[[sdk.Arker], object]] = {
    "listVms": lambda c: c.list_vms(
        cursor="c",
        limit=1,
        region="us-west-2",
        provider="aws",
        org_id="o",
        public=True,
        state="running",
        platform="p",
        created_after=T,
        created_before=T,
        pool_id="p",
    ),
    "listOrgRuns": lambda c: c.list_runs(
        since=1,
        until=2,
        vm="v",
        vm_ids=["v"],
        search="s",
        limit=1,
        offset=1,
        lite=True,
        runtime="r",
        endpoint="run",
        actions=["a"],
        status=["200"],
        status_min=200,
        status_max=299,
        sort="when",
        dir="asc",
    ),
    "listFilesystems": lambda c: c.list_filesystems(cursor="c", limit=1, name_prefix="n"),
    "listPools": lambda c: c.list_pools(cursor="c", limit=1),
    "listMounts": lambda c: c.vm("vm_1").list_mounts(cursor="c", limit=1, filesystem_id="f"),
    "listRuns": lambda c: c.vm("vm_1").list_runs(
        cursor="c", limit=1, state="running", started_after=T, started_before=T, completed_after=T
    ),
    "listSessions": lambda c: c.vm("vm_1").list_sessions(cursor="c", limit=1, state="idle"),
    # The ticket is minted by the SDK, not passed in.
    "attachSessionPty": lambda c: c.vm("vm_1").connect_pty(
        session_id="s1",
        cols=80,
        rows=24,
        command="/bin/sh",
        persist=True,
        idle_timeout=60,
        use_ticket=False,
    ),
}


def test_every_operation_with_query_parameters_is_called_or_named() -> None:
    assert set(spec_query_parameters()) == CALLS.keys() | NOT_CALLED


@pytest.mark.parametrize("operation", sorted(CALLS))
def test_call_sends_every_declared_query_parameter(operation: str, monkeypatch: pytest.MonkeyPatch) -> None:
    client = sdk.Arker(api_key="ark_live_test", base_url="https://test.invalid/api", retry=False)
    declared = spec_query_parameters()[operation]
    if operation == "attachSessionPty":
        declared -= {"ticket"}
    with capture(monkeypatch) as sent:
        CALLS[operation](client)
    assert sent.value.keys == declared
