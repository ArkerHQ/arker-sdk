"""The calls that are not generated from openapi.json must send everything it declares for them."""

from __future__ import annotations

from collections.abc import Callable

import pytest
from openapi_spec import capture, client, spec_operations

import arker.computer as sdk

# Each operation's calls, together, pass every option its methods take. A fork
# is left out: its body is what the caller passes.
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
}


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
    assert not spec.query, "nothing sends these query parameters"


def test_connect_pty_sends_every_declared_query_parameter(monkeypatch: pytest.MonkeyPatch) -> None:
    with capture(monkeypatch) as sent:
        client().vm("vm_1").connect_pty(
            session_id="s1",
            cols=80,
            rows=24,
            command="/bin/sh",
            persist=True,
            idle_timeout=60,
            use_ticket=False,
        )
    # The ticket is minted by the SDK, not passed in.
    assert sent.value.query == spec_operations()["attachSessionPty"].query - {"ticket"}
