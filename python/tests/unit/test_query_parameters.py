"""Each SDK call sends every query parameter openapi.json declares for it.

A sync that adds a parameter fails here until the method takes it, so the
SDK cannot quietly lag its contract.
"""

from __future__ import annotations

from collections.abc import Callable

import pytest
from openapi_spec import capture, client, spec_operations

import arker.computer as sdk

T = "2026-01-01T00:00:00Z"

# Operations with query parameters that this SDK does not call.
NOT_CALLED = {"listEvents", "getVmMetrics"}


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
        metadata={"team": "infra"},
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
    with_query = {name for name, operation in spec_operations().items() if operation.query}
    assert with_query == CALLS.keys() | NOT_CALLED


@pytest.mark.parametrize("operation", sorted(CALLS))
def test_call_sends_every_declared_query_parameter(operation: str, monkeypatch: pytest.MonkeyPatch) -> None:
    declared = spec_operations()[operation].query
    if operation == "attachSessionPty":
        declared -= {"ticket"}
    with capture(monkeypatch) as sent:
        CALLS[operation](client())
    assert sent.value.query == declared
