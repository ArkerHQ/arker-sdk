"""What openapi.json says the SDK must send for each operation."""

from __future__ import annotations

import json
import urllib.parse
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

import httpx2 as httpx
import pytest

import arker.computer as sdk

SPEC = json.loads((Path(__file__).parents[3] / "openapi.json").read_text())


@dataclass(frozen=True)
class Operation:
    query: set[str]
    body: set[str]  # writable body properties
    current_body: set[str]  # the writable ones not deprecated


def _resolve(node: dict, section: str) -> dict:
    ref = node.get("$ref")
    return _resolve(SPEC["components"][section][ref.rsplit("/", 1)[-1]], section) if ref else node


def _properties(schema: dict) -> dict[str, dict]:
    schema = _resolve(schema, "schemas")
    found: dict[str, dict] = {}
    for variant in schema.get("oneOf", []):
        found |= _properties(variant)
    return found | schema.get("properties", {})


def spec_operations() -> dict[str, Operation]:
    """Every operation but the pool worker protocol, which workers speak, not the SDK."""
    found = {}
    for item in SPEC["paths"].values():
        for method, operation in item.items():
            if method == "parameters":
                continue
            raw = item.get("parameters", []) + operation.get("parameters", [])
            if {"$ref": "#/components/parameters/WorkerIncarnation"} in raw:
                continue
            content = operation.get("requestBody", {}).get("content", {})
            body = {
                name: p
                for name, p in _properties(content.get("application/json", {}).get("schema", {})).items()
                if not p.get("readOnly")
            }
            found[operation["operationId"]] = Operation(
                query={
                    p["name"]
                    for p in (_resolve(p, "parameters") for p in raw)
                    if p["in"] == "query" and not p.get("deprecated")
                },
                body=set(body),
                current_body={name for name, p in body.items() if not p.get("deprecated")},
            )
    return found


class Sent(Exception):
    """Stops a call at its first request and keeps what the request carried."""

    def __init__(self, url: str, content: bytes = b"") -> None:
        # `metadata[team]` is one key of the parameter `metadata`.
        self.query = {name.split("[")[0] for name in urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)}
        self.body = set(json.loads(content)) if content else set()


def stop_at_request(request: httpx.Request) -> httpx.Response:
    raise Sent(str(request.url), request.content)


@contextmanager
def capture(monkeypatch: pytest.MonkeyPatch) -> Iterator[pytest.ExceptionInfo[Sent]]:
    """Run a call until its first request, an HTTP one or a PTY WebSocket."""
    monkeypatch.setattr(sdk, "_http_client", httpx.Client(transport=httpx.MockTransport(stop_at_request)))

    def open_pty(*, url: str, **_: object) -> None:
        raise Sent(url)

    monkeypatch.setattr(sdk, "Pty", open_pty)
    with pytest.raises(Sent) as sent:
        yield sent


def client() -> sdk.Arker:
    return sdk.Arker(api_key="ark_live_test", base_url="https://test.invalid/api", retry=False)
