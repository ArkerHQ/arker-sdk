"""Dockerfile builds against a fake VM that records calls."""

from __future__ import annotations

import contextlib
import io
import json
import os
import pathlib
import urllib.error
import urllib.request
from types import SimpleNamespace

import pytest

from arker.build import _START, BuildError, apply_steps
from arker.build_spec import DockerfileError, Step, parse_dockerfile
from arker.dockerignore import load_dockerignore

CASES = json.loads((pathlib.Path(__file__).parents[3] / "tests" / "dockerfile-cases.json").read_text())


def cases(kind: str):
    return pytest.mark.parametrize("case", CASES[kind], ids=lambda case: case["name"])


class FakeVM:
    """Records what the driver asks a VM to do."""

    def __init__(self, exit_codes=None, start=""):
        self.start = start
        self.calls: list[list[str]] = []
        self.run_kwargs: list[dict] = []
        self.exit_codes = exit_codes or {}

    def run(self, command, **kwargs):
        self.run_kwargs.append(kwargs)
        if command == _START:
            return SimpleNamespace(exit_code=0, stdout=f"{self.start}\n")
        self.calls.append(["run", command])
        return SimpleNamespace(
            exit_code=self.exit_codes.get(command, 0), stdout="", stderr="no space", fail_reason=None
        )

    def sync(self, path, data=None):
        self.calls.append(["write", path, data.decode()])

    def sync_dir(self, local_dir, remote_dir, ignore):
        files = [p.relative_to(local_dir).as_posix() for p in pathlib.Path(local_dir).rglob("*") if p.is_file()]
        self.calls.append(["sync", remote_dir, *sorted(file for file in files if not ignore(file))])


@cases("dockerfiles")
def test_dockerfile_cases_shared_by_every_sdk(case):
    if "error" in case:
        with pytest.raises(DockerfileError) as refused:
            parse_dockerfile(case["dockerfile"])
        assert case["error"] in str(refused.value)
        return
    parsed = parse_dockerfile(case["dockerfile"])
    assert parsed.base_image == case["image"]
    assert parsed.steps == [Step(**step) for step in case["steps"]]


@cases("dockerignores")
def test_dockerignore_cases_shared_by_every_sdk(case, tmp_path):
    (tmp_path / ".dockerignore").write_bytes(case["dockerignore"].encode())
    paths = case["ignored"] + case["kept"]
    assert list(filter(load_dockerignore(str(tmp_path)), paths)) == case["ignored"]


@cases("builds")
def test_build_cases_shared_by_every_sdk(case, tmp_path, monkeypatch):
    for name, content in case.get("files", {}).items():
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)
        path.chmod(0o755 if content.startswith("#!") else 0o644)
    for link, leads_to in case.get("links", {}).items():
        (tmp_path / link).symlink_to(leads_to)

    def download(url, timeout=None):
        if url not in case["downloads"]:
            raise urllib.error.HTTPError(url, 404, "Not Found", None, None)
        return contextlib.closing(io.BytesIO(case["downloads"][url].encode()))

    monkeypatch.setattr(urllib.request, "urlopen", download)
    vm = FakeVM(start=case.get("start", ""))
    with pytest.raises(BuildError) if "error" in case else contextlib.nullcontext() as failed:
        apply_steps(vm, parse_dockerfile(case["dockerfile"]).steps, str(tmp_path))
    assert vm.calls == case["calls"]
    if failed:
        assert case["error"] in str(failed.value)


@pytest.mark.parametrize(("code", "reason"), [(17, "exit code 17: no space"), (None, "no exit status")])
def test_a_step_that_does_not_exit_0_ends_the_build(code, reason, tmp_path):
    vm = FakeVM(exit_codes={"(\nboom\n)": code})
    with pytest.raises(BuildError, match=reason):
        apply_steps(vm, parse_dockerfile("FROM x\nRUN ok\nRUN boom\nRUN never\n").steps, str(tmp_path))
    assert vm.calls == [["run", "(\nok\n)"], ["run", "(\nboom\n)"]]


def test_a_context_and_a_file_reached_through_symlinks(tmp_path):
    """The rules still apply to a symlinked context, and a symlink cannot lead out of it."""
    context = tmp_path / "context"
    context.mkdir()
    (context / ".dockerignore").write_text("*\n!keep.txt\n!out\n")
    (context / "keep.txt").write_text("k")
    (tmp_path / "secret").write_text("s")
    os.symlink(tmp_path / "secret", context / "out")
    os.symlink(context, tmp_path / "link")

    vm = FakeVM()
    with pytest.raises(BuildError, match="outside the build context"):
        apply_steps(vm, parse_dockerfile("FROM x\nCOPY keep.txt /\nCOPY out /\n").steps, str(tmp_path / "link"))
    assert vm.calls == [["write", "/keep.txt", "k"]]


@pytest.mark.parametrize("window", [900, None])
def test_build_steps_inherit_the_fork_queueing_window(window, tmp_path):
    vm = FakeVM()
    apply_steps(vm, parse_dockerfile("FROM x\nRUN one\n").steps, str(tmp_path), queueing_timeout=window)
    assert vm.run_kwargs == [{"queueing_timeout": window}] * 2


def test_a_step_the_platform_ended_gives_its_reason(tmp_path, monkeypatch):
    lost = SimpleNamespace(exit_code=None, stdout="", stderr="", fail_reason="the VM became unavailable")
    monkeypatch.setattr(FakeVM, "run", lambda *_, **__: lost)
    with pytest.raises(BuildError, match="the VM became unavailable"):
        apply_steps(FakeVM(), parse_dockerfile("FROM x\nRUN make\n").steps, str(tmp_path))
