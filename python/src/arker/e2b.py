from __future__ import annotations

import math
import shlex
from typing import Any

from ._compat import (
    CommandResult,
    UnsupportedMixin,
    arker_create,
    arker_get,
    format_not_found,
    import_optional,
    run_command,
)
from .computer import VM


class Commands:
    def __init__(self, vm: VM | None = None, native: Any | None = None) -> None:
        self._vm = vm
        self._native = native

    def run(self, command: str) -> CommandResult | Any:
        if self._vm is not None:
            return run_command(self._vm, command)
        return self._native.run(command)


class Files(UnsupportedMixin):
    _compat_name = "e2b"

    def __init__(self, vm: VM | None = None, native: Any | None = None) -> None:
        self._vm = vm
        self._native = native

    def read(self, path: str) -> str:
        if self._vm is None:
            return self._native.read(path)
        return self._vm.sync(path).decode("utf-8", "replace")  # type: ignore[union-attr]

    def write(self, path: str, content: str) -> None:
        if self._vm is None:
            result = self._native.write(path, content)
            return None if result is None else result
        self._vm.sync(path, content)
        return None

    def make_dir(self, path: str) -> None:
        if self._vm is None:
            if hasattr(self._native, "make_dir"):
                return self._native.make_dir(path)
            return self._native.makeDir(path)
        result = run_command(self._vm, f"mkdir -p {shlex.quote(path)}")
        if result.exit_code != 0:
            raise RuntimeError(result.stderr or f"mkdir failed with exit {result.exit_code}")
        return None

    def makeDir(self, path: str) -> None:
        return self.make_dir(path)

    def list(self, path: str) -> list[Any]:
        if self._vm is None:
            return self._native.list(path)
        quoted = shlex.quote(path)
        script = (
            f"cd {quoted} 2>/dev/null || exit 3; "
            "for e in * .*; do "
            '[ "$e" = "." ] && continue; [ "$e" = ".." ] && continue; [ -e "$e" ] || continue; '
            'if [ -d "$e" ]; then t=dir; else t=file; fi; '
            'printf \'%s\t%s\n\' "$t" "$e"; done'
        )
        result = run_command(self._vm, script)
        if result.exit_code != 0:
            raise RuntimeError(result.stderr or f"list failed with exit {result.exit_code}")
        return [
            {"type": line.split("\t", 1)[0], "name": line.split("\t", 1)[1]}
            for line in result.stdout.splitlines()
            if "\t" in line
        ]

    def exists(self, path: str) -> bool:
        if self._vm is None:
            return bool(self._native.exists(path))
        return run_command(self._vm, f"test -e {shlex.quote(path)}").exit_code == 0

    def remove(self, path: str) -> None:
        if self._vm is None:
            result = self._native.remove(path)
            return None if result is None else result
        result = run_command(self._vm, f"rm -rf {shlex.quote(path)}")
        if result.exit_code != 0:
            raise RuntimeError(result.stderr or f"remove failed with exit {result.exit_code}")
        return None


def _timeout_seconds(kwargs: dict[str, Any]) -> int | None:
    """E2B's ``timeout`` is in seconds. ``timeout_ms`` and ``timeoutMs`` take milliseconds."""
    timeout = kwargs.pop("timeout", None)
    milliseconds = [kwargs.pop(key, None) for key in ("timeout_ms", "timeoutMs")]
    seconds = {math.ceil(value / 1000) for value in milliseconds if value is not None}
    if timeout is not None:
        seconds.add(math.ceil(timeout))
    if len(seconds) > 1:
        raise TypeError("Sandbox.create received different timeouts; pass one")
    return seconds.pop() if seconds else None


class Sandbox(UnsupportedMixin):
    _compat_name = "e2b"

    def __init__(self, vm: VM | None = None, native: Any | None = None) -> None:
        self._vm = vm
        self._native = native
        self.sandbox_id = vm.id if vm is not None else getattr(native, "sandbox_id", getattr(native, "id", None))
        self.sandboxId = self.sandbox_id
        self.commands = Commands(vm, getattr(native, "commands", None) if native is not None else None)
        self.files = Files(vm, getattr(native, "files", None) if native is not None else None)

    @staticmethod
    def _native_sandbox() -> Any | None:
        module = import_optional("e2b")
        return getattr(module, "Sandbox", None) if module is not None else None

    @classmethod
    def create(cls, template_id: str | None = None, **kwargs: Any) -> Sandbox:
        timeout = _timeout_seconds(kwargs)
        arker_config = kwargs.pop("arker", None)
        if kwargs:
            unsupported = ", ".join(sorted(kwargs))
            raise TypeError(f"Sandbox.create received unsupported option(s): {unsupported}")
        try:
            return cls(vm=arker_create(arker_config, template_id=template_id, timeout=timeout))
        except Exception:
            native = cls._native_sandbox()
            if native is None:
                raise
            if template_id is not None:
                return cls(
                    native=native.create(template_id, timeout=timeout)
                    if timeout is not None
                    else native.create(template_id)
                )
            return cls(native=native.create(timeout=timeout) if timeout is not None else native.create())

    @classmethod
    def connect(cls, sandbox_id: str, **kwargs: Any) -> Sandbox:
        arker_config = kwargs.pop("arker", None)
        if kwargs:
            unsupported = ", ".join(sorted(kwargs))
            raise TypeError(f"Sandbox.connect received unsupported option(s): {unsupported}")
        vm = arker_get(sandbox_id, arker_config)
        if vm is not None:
            return cls(vm=vm)
        native = cls._native_sandbox()
        if native is not None and hasattr(native, "connect"):
            return cls(native=native.connect(sandbox_id))
        raise format_not_found("Sandbox", sandbox_id)

    def kill(self) -> None:
        if self._vm is not None:
            self._vm.delete()
            return
        if hasattr(self._native, "kill"):
            self._native.kill()
            return
        if hasattr(self._native, "close"):
            self._native.close()
            return
        raise AttributeError("Native E2B sandbox does not expose kill().")
