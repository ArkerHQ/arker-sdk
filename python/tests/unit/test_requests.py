"""When a request is sent again, when a call gives up, and what the error says,
against a local HTTP server."""

from __future__ import annotations

import json
import sys
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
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
        "ok": True,
        "op": "write",
        "results": [
            {**dict.fromkeys(["path", "size", "received_bytes"]), "ranges": [], "complete": True, "written": True}
        ],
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


@pytest.mark.parametrize("case", REQUEST_CASES["failed_runs"]["cases"], ids=lambda case: case["name"])
def test_a_run_the_api_ends_says_why(case: dict[str, Any]) -> None:
    with serve(lambda _: case["answer"]) as api, pytest.raises(sdk.ArkerError) as caught:
        api.client().vm("vm_1").run("true", idempotency_key="run-1")
    assert api.keys == ["run-1"]
    error, want = caught.value, case["answer"]["body"]["error"]
    assert (error.code, error.raw) == (want["code"], want)
    left = sdk.RecoveryDetails(vm_id="vm_1", run_id="run_1")
    assert error.recovery == sdk.RecoveryContext(want["recovery"]["work"], left)
    assert error.body is None or error.body.recovery == error.recovery


@pytest.mark.parametrize("case", REQUEST_CASES["file_errors"]["cases"], ids=lambda case: case["name"])
def test_a_file_that_is_unavailable_is_sent_again(case: dict[str, Any]) -> None:
    failed = {"status": 200, "body": {"results": [{"complete": False, "written": False, "error": case["error"]}]}}
    with serve(lambda _: failed if len(api.keys) == 1 else SUCCESS) as api:
        error = None
        try:
            api.client().vm("vm_1").sync("/f", b"x")
        except sdk.ArkerError as raised:
            error = raised
    assert len(api.keys) == case["requests"]
    assert (error is None) == (case["requests"] == 2), error


def waits(case: dict[str, Any], monkeypatch: pytest.MonkeyPatch) -> tuple[list[float], list[int]]:
    """Makes the call of a case on a clock that only the call's own waits move.
    Gives the time of each request and of the end, in milliseconds."""
    now, sent_at, queueing = 0.0, [], []

    def wait(seconds: float) -> None:
        nonlocal now
        now += seconds

    monkeypatch.setattr(sdk.time, "monotonic", lambda: now)
    monkeypatch.setattr(sdk.time, "sleep", wait)
    answers = [REQUEST_CASES["waits"]["answers"][name] for name, times in case["answers"] for _ in range(times)]

    def answer(request: sdk.httpx.Request) -> sdk.httpx.Response:
        sent_at.append(now * 1000)
        body = json.loads(request.content or "{}")
        if "queueing_timeout" in body:
            queueing.append(body["queueing_timeout"])
        given = answers.pop(0) if len(answers) > 1 else answers[0]
        if given.get("silent"):
            wait(request.extensions["timeout"]["read"])
            raise sdk.httpx.ReadTimeout("no answer", request=request)
        return sdk.httpx.Response(given["status"], json=given["body"])

    monkeypatch.setattr(sdk, "_http_client", sdk.httpx.Client(transport=sdk.httpx.MockTransport(answer)))
    options: dict[str, Any] = {}
    if retry := dict(case.get("retry", {})):
        if "max_delay_ms" in retry:
            retry["max_delay_s"] = retry.pop("max_delay_ms") / 1000
        options["retry"] = retry
    arker = sdk.Arker(api_key="k", base_url="http://region.invalid", **options)
    calls: dict[str, Callable[[], Any]] = {
        "read": lambda: arker.get_vm("vm_1"),
        "run": lambda: arker.vm("vm_1").run(
            "true", queueing_timeout=case.get("queueing_timeout"), timeout=case.get("timeout")
        ),
        "write": lambda: arker.vm("vm_1").sync("/f", b"x"),
        "build": lambda: arker.fork(dockerfile="FROM ubuntu\nRUN false\n"),
    }
    error = None
    try:
        calls[case["call"]]()
    except sdk.ArkerError as raised:
        error = raised
    assert (error and error.code) == case["error"], error
    if "recovery" in case:
        assert error.recovery == sdk._decode_model(sdk.RecoveryContext, case["recovery"])
    return [*sent_at, now * 1000], queueing


@pytest.mark.filterwarnings("ignore:build failed")
@pytest.mark.parametrize("case", REQUEST_CASES["waits"]["cases"], ids=lambda case: case["name"])
def test_calls_wait_as_long_as_in_every_sdk(case: dict[str, Any], monkeypatch) -> None:
    got, queueing = waits(case, monkeypatch)
    want = [*case["sent_at"], case["ends_at"]]
    assert (len(got), got[0], queueing) == (len(want), want[0], case.get("queueing_sent", [])), got
    longer = [(b - a) - (d - c) for a, b, c, d in zip(got, got[1:], want, want[1:], strict=False)]
    assert all(-0.001 <= more <= REQUEST_CASES["waits"]["jitter_ms"] + 0.001 for more in longer), got


def test_waits_use_the_jitter_of_every_sdk(monkeypatch) -> None:
    case, jitter = REQUEST_CASES["waits"]["cases"][0], REQUEST_CASES["waits"]["jitter_ms"]
    most = max(waits(case, monkeypatch)[0][1] - case["sent_at"][1] for _ in range(100))
    assert jitter * 0.8 <= most <= jitter + 0.001


# ── call_timeout ────────────────────────────────────────────────────

LIMIT_S = 0.4


def hang(_: Any) -> None:
    time.sleep(3 * LIMIT_S)


def drip(request: Any) -> None:
    """An answer that keeps arriving, so no single wait for it is long."""
    request.send_response(200)
    request.send_header("Content-Length", "1000")
    request.end_headers()
    for _ in range(30):
        request.wfile.write(b" ")
        time.sleep(LIMIT_S / 10)


def busy(_: Any) -> dict[str, Any]:
    return {"status": 503, "body": {"error": {"code": "unavailable", "message": "full", "retry_after_seconds": 30}}}


def still_running(_: Any) -> dict[str, Any]:
    return {"status": 200, "body": {**COMPLETED_RUN, "state": "running", "exit_code": None}}


def background_then_running(request: Any) -> dict[str, Any]:
    if request.command == "GET":
        return still_running(request)
    return {"status": 202, "body": {"run_id": "run_1", "state": "running"}}


def presigned_then_drip(request: Any) -> dict[str, Any] | None:
    if request.command == "GET":
        return drip(request)
    url = f"http://{request.headers['Host']}/file"
    read = {
        "ok": True,
        "op": "read",
        "path": "/f",
        "size": 1000,
        "presigned_url": url,
        "expires_in": 9,
        "method": "GET",
    }
    return {"status": 200, "body": read}


def slow_chunk(_: Any) -> dict[str, Any]:
    time.sleep(LIMIT_S / 4)
    chunk = {"path": "/f", "size": 20, "received_bytes": 1, "ranges": [], "complete": False, "written": False}
    return {"status": 200, "body": {"ok": True, "op": "write", "results": [chunk]}}


@pytest.mark.parametrize(
    ("answer", "call"),
    [
        pytest.param(hang, CALLS["fork"], id="no answer"),
        pytest.param(drip, CALLS["read"], id="an answer that never ends"),
        pytest.param(busy, CALLS["fork"], id="a wait before the next attempt"),
        pytest.param(background_then_running, CALLS["run_with_key"], id="a run that is polled"),
        pytest.param(presigned_then_drip, lambda arker: arker.vm("vm_1").sync("/f"), id="a download"),
        pytest.param(slow_chunk, lambda arker: arker.vm("vm_1").sync("/f", "x" * 20), id="many short requests"),
    ],
)
def test_the_limit_covers_the_whole_call(monkeypatch, answer: Any, call: Any) -> None:
    monkeypatch.setattr(sdk, "CHUNK_SIZE", 1)
    with serve(answer) as api:
        arker = api.client(call_timeout=LIMIT_S)
        started = time.monotonic()
        with pytest.raises(sdk.ArkerError) as caught:
            call(arker)
        elapsed = time.monotonic() - started
    assert (caught.value.code, caught.value.status) == ("timeout", 0)
    assert caught.value.idempotency_key == api.keys[0]
    assert LIMIT_S * 0.9 < elapsed < LIMIT_S * 2


def test_a_build_that_reaches_the_limit_still_deletes_its_vm(tmp_path) -> None:
    def answer(request: Any) -> dict[str, Any] | None:
        return hang(request) if request.path.endswith("/runs") else SUCCESS

    with serve(answer) as api, pytest.raises(sdk.ArkerError) as caught:
        api.client(call_timeout=LIMIT_S).fork(dockerfile="FROM ubuntu\nRUN sleep 99", context=str(tmp_path))
    assert caught.value.code == "timeout"
    assert caught.value.idempotency_key is None, "the key names a VM that is gone"
    assert api.requests[-1] == ("DELETE", "/v1/vms/vm_1")


def test_each_call_on_a_returned_vm_has_the_whole_limit(tmp_path) -> None:
    with serve(lambda _: SUCCESS) as api:
        arker = api.client().with_options(call_timeout=LIMIT_S)
        built = arker.fork(dockerfile="FROM ubuntu\nRUN true", context=str(tmp_path))
        time.sleep(LIMIT_S)
        assert built.run("true").exit_code == 0


def test_with_options_changes_the_copy_and_the_vms_it_returns() -> None:
    def attempts(call: Callable[[], Any]) -> int:
        before = len(api.requests)
        with pytest.raises(sdk.ArkerError):
            call()
        return len(api.requests) - before

    with serve(lambda request: SUCCESS if request.path == "/v1/fork" else {"status": 503, "text": "busy"}) as api:
        arker = api.client()
        assert attempts(arker.with_options(retry=False).fork(source_vm_name="base").refresh) == 1
        assert attempts(arker.vm("vm_1").with_options(retry=False).refresh) == 1
        assert attempts(arker.with_options(call_timeout=60).vm("vm_1").refresh) == 2


def test_the_limit_covers_opening_a_pty(monkeypatch) -> None:
    class SilentSocket:
        def __init__(self, *_: Any, **__: Any) -> None:
            self.closed = threading.Event()
            self.run_forever = self.closed.wait
            self.close = self.closed.set

    monkeypatch.setitem(sys.modules, "websocket", SimpleNamespace(WebSocketApp=SilentSocket))
    vm = sdk.Arker(api_key="k", base_url="http://test.invalid", call_timeout=LIMIT_S).vm("vm_1")
    started = time.monotonic()
    with pytest.raises(sdk.ArkerError) as caught:
        vm.connect_pty(session_id="s1", use_ticket=False)
    assert caught.value.code == "timeout"
    assert time.monotonic() - started < LIMIT_S * 2
