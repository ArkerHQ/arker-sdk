from __future__ import annotations

import dataclasses
import importlib
import os
import shlex
from typing import Any

from .computer import VM, Arker, ArkerError, CompletedRunResult

ARKER_CLIENT_KEYS = {
    "api_key",
    "base_url",
    "control_base_url",
    "region",
    "provider",
    "retry",
}


@dataclasses.dataclass(frozen=True)
class CommandResult:
    stdout: str
    stderr: str
    exit_code: int

    @property
    def exitCode(self) -> int:
        return self.exit_code


class UnsupportedMixin:
    _compat_name = "provider"

    def __getattr__(self, name: str) -> Any:
        raise AttributeError(
            f"'{name}' is not supported by the Arker compatibility layer for {self._compat_name}. "
            f"The compatibility layer covers create/connect/get, command execution, and core filesystem operations. "
            f"Use the native {self._compat_name} SDK directly for the full API."
        )


def arker_client(config: dict[str, Any] | None = None) -> Arker:
    cfg = {key: value for key, value in (config or {}).items() if key in ARKER_CLIENT_KEYS}
    return Arker(**cfg)


def arker_source(config: dict[str, Any] | None = None) -> str:
    cfg = config or {}
    source = cfg.get("source") or os.environ.get("ARKER_SOURCE") or os.environ.get("ARKER_SOURCE_VM")
    if not source:
        raise ValueError("Arker source is required; set source, ARKER_SOURCE, or ARKER_SOURCE_VM")
    return str(source)


def arker_create(
    config: dict[str, Any] | None = None,
    *,
    name: str | None = None,
    template_id: str | None = None,
    timeout: int | None = None,
) -> VM:
    """Fork the sandbox VM. With ``timeout``, it is deleted that many seconds after it is created."""
    cfg = config or {}
    source = template_id or arker_source(config)
    options: dict[str, Any] = {"source_vm_name": source, "name": name or cfg.get("name")}
    if timeout is not None:
        options["policies"] = {
            "rules": {"sandbox-timeout": {"type": "schedule", "after_created": timeout, "action": "delete"}}
        }
    return arker_client(config).fork(**options)


def arker_get(vm_id: str, config: dict[str, Any] | None = None) -> VM | None:
    try:
        return arker_client(config).get_vm(vm_id)
    except ArkerError as error:
        if error.status == 404:
            return None
        raise


def decode(data: bytes, encoding: str = "utf-8") -> str:
    return data.decode(encoding, "replace")


def run_command(vm: VM, command: str, *, timeout: int | None = None) -> CommandResult:
    result = vm.run(command, timeout=timeout)
    if not isinstance(result, CompletedRunResult):
        raise RuntimeError(f"Arker run did not complete synchronously (type={result.type}).")
    return CommandResult(
        stdout=result.stdout,
        stderr=result.stderr,
        exit_code=result.exit_code,
    )


def shell_command(parts: tuple[Any, ...]) -> str:
    if len(parts) == 1:
        value = parts[0]
        if isinstance(value, (list, tuple)):
            return " ".join(shlex.quote(str(part)) for part in value)
        return str(value)
    return " ".join(shlex.quote(str(part)) for part in parts)


def import_optional(module_name: str) -> Any | None:
    try:
        return importlib.import_module(module_name)
    except ModuleNotFoundError as error:
        if error.name != module_name:
            raise
        return None


def format_not_found(kind: str, sandbox_id: str) -> RuntimeError:
    return RuntimeError(f"{kind} {sandbox_id} not found")
