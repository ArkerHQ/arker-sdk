"""Live Python SDK end-to-end suite.

Every test costs real VMs, so the module-scoped ``vm`` is forked once and shared;
tests that need their own VM fork from it and delete in ``finally``.

    ARKER_API_KEY=ark_live_... \\
    ARKER_PROVIDER=aws \\
    ARKER_REGION=us-west-2 \\
    ARKER_SOURCE_VM=<source-name> \\
    uv run pytest tests/e2e/test_e2e.py -q

Or run the file directly, which hands itself to pytest:

    python tests/e2e/test_e2e.py
"""

from __future__ import annotations

import hashlib
import os
import secrets
import sys
import time
from collections.abc import Iterator

import pytest

from arker import VM, Arker, ArkerError

API_KEY = os.environ.get("ARKER_API_KEY")
BASE_URL = os.environ.get("ARKER_BASE_URL")
REGION = os.environ.get("ARKER_REGION")
PROVIDER = os.environ.get("ARKER_PROVIDER")
SOURCE_VM = os.environ.get("ARKER_SOURCE_VM")

PAYLOAD = b"hello-from-python-sdk\n"
REMOTE_PATH = "/home/user/python-sdk-e2e.txt"


@pytest.fixture(scope="module")
def arker() -> Arker:
    return Arker(api_key=API_KEY, base_url=BASE_URL, provider=PROVIDER, region=REGION)


@pytest.fixture(scope="module")
def vm(arker: Arker) -> Iterator[VM]:
    """One fork of the source VM for the whole module; deleted even on failure."""
    forked = arker.vm(SOURCE_VM).fork(name="python-sdk-e2e")
    try:
        yield forked
    finally:
        forked.delete()


def test_fork_produces_a_running_vm(vm: VM) -> None:
    assert vm.id
    assert vm.run("printf 'ready\\n'").stdout == "ready\n"


def test_fork_inherits_the_parent_filesystem(vm: VM) -> None:
    vm.sync(REMOTE_PATH, PAYLOAD)

    child = vm.fork(name="python-sdk-e2e-inherit")
    try:
        assert child.id != vm.id
        assert child.sync(REMOTE_PATH) == PAYLOAD
    finally:
        child.delete()


def test_fork_isolates_child_writes_from_the_parent(vm: VM) -> None:
    child_only = "/home/user/child-only.txt"

    child = vm.fork(name="python-sdk-e2e-isolation")
    try:
        child.sync(child_only, b"child\n")
        assert child.run(f"test -f {child_only}").exit_code == 0
        assert vm.run(f"test -f {child_only}").exit_code != 0
    finally:
        child.delete()


def test_nested_forks_inherit_the_whole_chain(vm: VM) -> None:
    """Fork a fork a fork: each level must carry every ancestor's writes."""
    vm.sync("/home/user/depth-0.txt", b"0\n")

    chain: list[VM] = []
    try:
        parent = vm
        for depth in range(1, 4):
            child = parent.fork(name=f"python-sdk-e2e-depth-{depth}")
            chain.append(child)
            child.sync(f"/home/user/depth-{depth}.txt", str(depth).encode() + b"\n")
            parent = child

        deepest = chain[-1]
        for depth in range(4):
            assert deepest.sync(f"/home/user/depth-{depth}.txt") == str(depth).encode() + b"\n"
    finally:
        for child in reversed(chain):
            child.delete()


def test_run_reports_a_failing_command(vm: VM) -> None:
    run = vm.run("printf 'to-stderr\\n' >&2; exit 3")

    assert run.exit_code == 3
    assert "to-stderr" in run.stderr


def test_sync_round_trips_bytes(vm: VM) -> None:
    vm.sync(REMOTE_PATH, PAYLOAD)

    assert vm.sync(REMOTE_PATH) == PAYLOAD


def test_sync_streams_a_large_payload(vm: VM) -> None:
    """5MB round-trip with a digest check on both the read-back and the guest's own view."""
    payload = secrets.token_bytes(5 * 1024 * 1024)
    digest = hashlib.sha256(payload).hexdigest()
    path = "/home/user/large.bin"

    vm.sync(path, payload)

    assert hashlib.sha256(vm.sync(path)).hexdigest() == digest
    assert vm.run(f"sha256sum {path}").stdout.split()[0] == digest


def test_secret_writes_are_private_to_the_owner(vm: VM) -> None:
    vm.sync("/home/user/secret.txt", b"s3cret\n", is_secret=True)
    vm.sync("/home/user/plain.txt", b"plain\n")

    assert vm.run("stat -c %a /home/user/secret.txt").stdout.strip() == "600"
    assert vm.run("stat -c %a /home/user/plain.txt").stdout.strip() != "600"
    assert vm.sync("/home/user/secret.txt") == b"s3cret\n"


def test_metadata_is_set_merged_and_copied_to_forks(vm: VM) -> None:
    tag = secrets.token_hex(4)
    child = vm.fork(name="python-sdk-e2e-metadata", metadata={"suite": "python-e2e", "run": tag})
    try:
        assert child.refresh().metadata == {"suite": "python-e2e", "run": tag}

        updated = child.update(metadata={"stage": "test", "suite": None})
        assert updated.metadata == {"run": tag, "stage": "test"}

        grandchild = child.fork(name="python-sdk-e2e-metadata-copy")
        try:
            assert grandchild.refresh().metadata == {"run": tag, "stage": "test"}
        finally:
            grandchild.delete()
    finally:
        child.delete()


def test_list_filters_vms_by_metadata(arker: Arker, vm: VM) -> None:
    tag = secrets.token_hex(4)
    child = vm.fork(name="python-sdk-e2e-metadata-list", metadata={"run": tag})
    try:
        listed = arker.list_vms(metadata={"run": tag}).vms
        assert [v.id for v in listed] == [child.id]
        assert arker.list_vms(metadata={"run": tag, "other": "x"}).vms == []
    finally:
        child.delete()


def test_restart_keeps_the_disk_and_drops_memory(vm: VM) -> None:
    child = vm.fork(name="python-sdk-e2e-restart")
    try:
        child.sync("/home/user/on-disk.txt", b"disk\n")
        child.run("sync; echo mem > /dev/shm/in-memory.txt")

        child.restart()

        assert child.sync("/home/user/on-disk.txt") == b"disk\n"
        assert child.run("test -e /dev/shm/in-memory.txt").exit_code != 0
    finally:
        child.delete()


def test_an_immutable_vm_refuses_changes_and_forks_mutable(vm: VM) -> None:
    frozen = vm.fork(name="python-sdk-e2e-immutable")
    try:
        frozen.sync("/home/user/frozen.txt", b"frozen\n")
        deadline = time.monotonic() + 120
        while True:
            try:
                frozen.update(immutable=True)
                break
            except ArkerError as error:
                if error.code != "resource_busy" or time.monotonic() > deadline:
                    raise
                time.sleep(2)

        with pytest.raises(ArkerError):
            frozen.run("true")
        with pytest.raises(ArkerError):
            frozen.update(metadata={"k": "v"})

        child = frozen.fork(name="python-sdk-e2e-immutable-child")
        try:
            assert child.sync("/home/user/frozen.txt") == b"frozen\n"
            assert child.run("printf ok").stdout == "ok"
        finally:
            child.delete()
    finally:
        frozen.delete()


def test_a_cache_mount_is_saved_back_for_the_next_mount(arker: Arker, vm: VM) -> None:
    try:
        filesystem = arker.create_filesystem(name=f"python-sdk-e2e-{secrets.token_hex(4)}", type="cache")
    except ArkerError as error:
        if error.code != "unsupported_operation":
            raise
        pytest.skip("this region has no cache filesystems")
    try:
        assert arker.get_filesystem(filesystem.filesystem_id).type == "cache"

        def run_with_mount(command: str) -> str:
            child = vm.fork(name="python-sdk-e2e-cache")
            try:
                assert child.create_mount(filesystem_id=filesystem.filesystem_id, path="/mnt/cache").state == "mounted"
                return child.run(command).stdout
            finally:
                child.delete()

        assert run_with_mount("echo built > /mnt/cache/out && sync && echo ok") == "ok\n"
        # The save happens some time after the VM is deleted.
        deadline = time.monotonic() + 240
        while run_with_mount("cat /mnt/cache/out") != "built\n":
            assert time.monotonic() < deadline
            time.sleep(5)
    finally:
        arker.delete_filesystem(filesystem.filesystem_id)


def test_control_plane_works_without_placement(monkeypatch) -> None:
    """No placement still reaches the control plane, and says so for compute."""
    for name in ("ARKER_BASE_URL", "ARKER_PROVIDER", "ARKER_REGION"):
        monkeypatch.delenv(name, raising=False)
    control_only = Arker(api_key=API_KEY)

    assert control_only.whoami().org_id
    assert control_only.list_regions().regions

    with pytest.raises(ValueError, match="No placement configured"):
        control_only.vm("vm_01")


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-q"]))
