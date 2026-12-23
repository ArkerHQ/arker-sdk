"""When a request is sent again, and what the error says when it is not, against a
local HTTP server."""

from __future__ import annotations

import json
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

import arker.computer as sdk

REQUEST_CASES = json.loads((Path(__file__).resolve().parents[3] / "tests" / "request-cases.json").read_text())

COMPLETED_RUN = {
    "run_id": "run_1",
    "state": "completed",
    "started_at": "2026-01-01T00:00:00Z",
    "exit_code": 0,
    "stdout": "",
    "stdout_encoding": "utf-8",
    "stderr": "",
    "stderr_encoding": "utf-8",
}
# One answer every kind of call reads as success.
SUCCESS = {
    "status": 200,
    "body": {
        **COMPLETED_RUN,
        "vm_id": "vm_1",
        "owner_org_id": "org",
        "created_at": "2026-01-01T00:00:00Z",
        "description": None,
        "public": False,
        "sessions": [],
        "resources": {},
        "network": {},
        "deleted": True,
    },
}


class Api:
    """A local API. ``answer(request)`` gives each request's answer in the form
    tests/request-cases.json uses, or sends one itself and returns None."""

    def __init__(self, answer: Callable[[BaseHTTPRequestHandler], dict[str, Any] | None]) -> None:
        self.requests: list[tuple[str, str]] = []
        self.keys: list[str | None] = []
        api = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def handle_request(self) -> None:
                self.rfile.read(int(self.headers.get("Content-Length", 0)))
                api.requests.append((self.command, self.path))
                api.keys.append(self.headers.get("Idempotency-Key"))
                reply = answer(self)
                if reply is not None:
                    self.reply(**reply)

            def reply(self, status: int = 0, body: Any = None, text: str = "", drop=False, cut_short=False) -> None:
                self.close_connection = drop or cut_short
                if drop:
                    return
                content = (text or json.dumps(body)).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(content) + 100 * cut_short))
                self.end_headers()
                self.wfile.write(content)

            def log_message(self, *_: Any) -> None:
                pass

            do_GET = do_POST = do_DELETE = handle_request

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"

    def client(self, **options: Any) -> sdk.Arker:
        retry = {"attempts": 2, "base_delay_s": 0, "jitter_s": 0}
        return sdk.Arker(**{"api_key": "k", "base_url": self.url, "retry": retry, **options})


@contextmanager
def serve(answer: Callable[[BaseHTTPRequestHandler], dict[str, Any] | None]) -> Iterator[Api]:
    api = Api(answer)
    threading.Thread(target=api.server.serve_forever, args=(0.01,), daemon=True).start()
    try:
        yield api
    finally:
        api.server.shutdown()
        api.server.server_close()


CALLS: dict[str, Callable[[sdk.Arker], Any]] = {
    "read": lambda arker: arker.get_vm("vm_1"),
    "fork": lambda arker: arker.fork(source_vm_name="base"),
    "run": lambda arker: arker.vm("vm_1").run("true"),
    "run_with_key": lambda arker: arker.vm("vm_1").run("true", idempotency_key="run-1"),
    "delete": lambda arker: arker.vm("vm_1").delete(),
}


@pytest.mark.parametrize("case", REQUEST_CASES["cases"], ids=lambda case: case["name"])
def test_requests_are_repeated_by_the_rule_every_sdk_shares(case: dict[str, Any]) -> None:
    sent = {}
    for kind, call in CALLS.items():
        with serve(lambda _: case["answer"] if len(api.keys) == 1 else SUCCESS) as api:
            error = None
            try:
                call(api.client())
            except sdk.ArkerError as raised:
                error = raised
        sent[kind] = len(api.keys)
        assert (error is None) == (len(api.keys) == 2), f"{kind}: {error}"
        assert len(set(api.keys)) == 1, f"{kind}: the key changed between attempts"
        assert bool(api.keys[0]) == (kind in ("fork", "run_with_key"))
        assert error is None or error.idempotency_key == api.keys[0]
    assert sent == case["requests"]


@pytest.mark.parametrize("case", REQUEST_CASES["failed_forks"]["cases"], ids=lambda case: case["name"])
def test_a_failed_fork_reports_its_key(case: dict[str, Any]) -> None:
    with serve(lambda _: case["answer"]) as api, pytest.raises(sdk.ArkerError) as caught:
        api.client().fork(source_vm_name="base")
    assert api.keys[0]
    assert caught.value.idempotency_key == api.keys[0]
