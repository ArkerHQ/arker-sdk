"""Each SDK call that builds a JSON body sends every property openapi.json declares for it.

A sync that adds a property fails here until the method takes it, so the SDK
cannot quietly lag its contract.
"""

from __future__ import annotations

from collections.abc import Callable

import pytest
from openapi_spec import capture, client, spec_operations

import arker.computer as sdk

# Operations whose body the caller passes in whole, so the SDK cannot drop a property.
PASSED_THROUGH = {"fork", "createPool", "updatePool", "putVmPolicies"}

# Each operation's calls, together, pass every option its methods take.
CALLS: dict[str, list[Callable[[sdk.Arker], object]]] = {
    "sync": [lambda c: c.vm("vm_1").sync("/f"), lambda c: c.vm("vm_1").sync("/f", b"x")],
    "createRun": [
        lambda c: c.vm("vm_1").run(
            "true",
            session_id="s1",
            session_idx=0,
            timeout=1,
            time_to_background=1,
            queueing_timeout=1,
            end_symbol="x",
            end_after_all_subprocesses=True,
            signal="SIGTERM",
        )
    ],
    "patchVm": [
        lambda c: c.vm("vm_1").update(
            vcpu=1,
            memory_mib=512,
            disk_mib=1024,
            vgpu=0,
            description="d",
            ssh_public_keys=[],
            policies={"rules": {}},
            immutable=False,
            resources_autoscaling={"vcpu": None},
            metadata={"stage": None},
        )
    ],
    "createSession": [
        lambda c: c.vm("vm_1").create_session(env={}, cwd="/", pty=True, cols=80, rows=24, command="/bin/sh")
    ],
    "patchSession": [lambda c: c.vm("vm_1").update_session("s1", cols=80, rows=24, timeout_secs=60)],
    "createMount": [lambda c: c.vm("vm_1").create_mount(filesystem_id="f", path="/mnt")],
    "createFilesystem": [lambda c: c.create_filesystem(name="n", type="cache")],
    "retirePoolWorker": [lambda c: c.retire_pool_worker("p1", "w1", revoke_all_pool_keys=True)],
    "createApiKey": [lambda c: c.create_api_key(name="n", scopes=[{"vm_id": "vm_1"}])],
}


def test_every_operation_with_a_body_is_called_or_passed_through() -> None:
    with_body = {name for name, operation in spec_operations().items() if operation.body}
    assert with_body == CALLS.keys() | PASSED_THROUGH


@pytest.mark.parametrize("operation", sorted(CALLS))
def test_calls_send_every_declared_body_property(operation: str, monkeypatch: pytest.MonkeyPatch) -> None:
    spec = spec_operations()[operation]
    carried: set[str] = set()
    for call in CALLS[operation]:
        with capture(monkeypatch) as sent:
            call(client())
        assert sent.value.body <= spec.body
        carried |= sent.value.body
    assert spec.current_body <= carried
