"""Each SDK call that builds a JSON body sends every property openapi.json declares for it.

A sync that adds a property fails here until the method takes it, so the SDK
cannot quietly lag its contract.
"""

from __future__ import annotations

import json
from collections.abc import Callable
from pathlib import Path

import httpx2 as httpx
import pytest

import arker.computer as sdk

SPEC = json.loads((Path(__file__).parents[3] / "openapi.json").read_text())

# Operations whose body the caller passes in whole, so the SDK cannot drop a property.
PASSED_THROUGH = {"fork", "createPool", "updatePool", "putVmPolicies", "sync"}

# Each call passes every option its method takes.
CALLS: dict[str, Callable[[sdk.Arker], object]] = {
    "createRun": lambda c: c.vm("vm_1").run(
        "true",
        session_id="s1",
        session_idx=0,
        timeout=1,
        time_to_background=1,
        queueing_timeout=1,
        end_symbol="x",
        end_after_all_subprocesses=True,
        signal="SIGTERM",
    ),
    "patchVm": lambda c: c.vm("vm_1").update(
        vcpu=1,
        memory_mib=512,
        disk_mib=1024,
        vgpu=0,
        description="d",
        ssh_public_keys=[],
        policies={"rules": {}},
        immutable=False,
        resources_autoscaling={"vcpu": None},
    ),
    "createSession": lambda c: c.vm("vm_1").create_session(
        env={}, cwd="/", pty=True, cols=80, rows=24, command="/bin/sh"
    ),
    "patchSession": lambda c: c.vm("vm_1").update_session("s1", cols=80, rows=24, timeout_secs=60),
    "createMount": lambda c: c.vm("vm_1").create_mount(filesystem_id="f", path="/mnt"),
    "createFilesystem": lambda c: c.create_filesystem(name="n"),
    "createApiKey": lambda c: c.create_api_key(name="n", scopes=[{"vm_id": "vm_1"}]),
}


def spec_bodies() -> dict[str, tuple[set[str], set[str]]]:
    """Each operation's writable body properties, and the subset not deprecated."""

    def properties(schema: dict) -> dict[str, dict]:
        if "$ref" in schema:
            return properties(SPEC["components"]["schemas"][schema["$ref"].rsplit("/", 1)[-1]])
        found = dict(schema.get("properties", {}))
        for variant in schema.get("oneOf", []):
            found |= properties(variant)
        return found

    bodies = {}
    for item in SPEC["paths"].values():
        # The pool worker protocol is spoken by workers, not by the SDK.
        if {"$ref": "#/components/parameters/WorkerIncarnation"} in item.get("parameters", []):
            continue
        for method, operation in item.items():
            content = operation.get("requestBody", {}).get("content", {}) if method != "parameters" else {}
            if "application/json" not in content:
                continue
            writable = {
                k: v for k, v in properties(content["application/json"]["schema"]).items() if not v.get("readOnly")
            }
            current = {k for k, v in writable.items() if not v.get("deprecated")}
            bodies[operation["operationId"]] = (set(writable), current)
    return bodies


class Sent(Exception):
    def __init__(self, request: httpx.Request) -> None:
        self.keys = set(json.loads(request.content))


def stop_at_request(request: httpx.Request) -> httpx.Response:
    raise Sent(request)


def test_every_operation_with_a_body_is_called_or_passed_through() -> None:
    assert set(spec_bodies()) == CALLS.keys() | PASSED_THROUGH


@pytest.mark.parametrize("operation", sorted(CALLS))
def test_call_sends_every_declared_body_property(operation: str, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sdk, "_http_client", httpx.Client(transport=httpx.MockTransport(stop_at_request)))
    client = sdk.Arker(api_key="ark_live_test", base_url="https://test.invalid/api", retry=False)
    writable, current = spec_bodies()[operation]
    with pytest.raises(Sent) as sent:
        CALLS[operation](client)
    assert current <= sent.value.keys <= writable
