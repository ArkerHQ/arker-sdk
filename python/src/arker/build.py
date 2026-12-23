"""Apply parsed Dockerfile steps to a VM.

``ENV``, ``ARG`` and ``WORKDIR`` act on the build session, and ``USER`` on the
``RUN`` steps after it. ``COPY`` reads the local build context.
"""

from __future__ import annotations

import glob
import hashlib
import os
import posixpath
import re
import urllib.parse
import urllib.request
from shlex import quote
from typing import Protocol

from .build_spec import Step
from .dockerignore import load_dockerignore

__all__ = ["BuildError", "apply_steps"]


class BuildError(ValueError):
    """A Dockerfile that parsed but cannot be built, with the reason named."""


class _VM(Protocol):
    """The slice of ``VM`` this module uses."""

    def run(self, command: str, **kwargs): ...
    def sync(self, path: str, data: bytes | str | None = None): ...
    def sync_dir(self, local_dir: str, remote_dir: str, **kwargs): ...


def _env_value(value: str) -> str:
    """The shell word for an ENV or ARG value or a heredoc's content, where ``$$`` is a literal dollar."""
    if "$" not in value:
        return quote(value)
    return '"' + re.sub(r'\$\$|[\\"`]', lambda match: "\\" + match[0][0], value) + '"'


def _find(source: str, root: str) -> list[tuple[str, str]]:
    """What a COPY source names, relative to the context root, and the file or directory each one leads to."""

    def inside(path: str) -> str:
        if os.path.isabs(path) or os.path.normpath(path).split(os.sep)[0] == "..":
            raise BuildError(f"COPY {source} names a path outside the build context {root}")
        return path

    inside(source)
    names = sorted(glob.glob(source.replace("[^", "[!"), root_dir=root))
    matches = [name for name in names if os.path.exists(os.path.join(root, name))]
    if not matches:
        raise BuildError(f"COPY {source}: no such file or directory in the build context")
    # A symlink can also lead out of the context.
    real = [inside(os.path.relpath(os.path.realpath(os.path.join(root, match)), root)) for match in matches]
    return [
        (os.path.normpath(match).replace(os.sep, "/"), path.replace(os.sep, "/"))
        for match, path in zip(matches, real, strict=True)
    ]


def _download(step: Step) -> bytes:
    """Fetch an ADD source here, not in the VM, so the image needs no curl."""
    url = step.args[0]
    try:
        with urllib.request.urlopen(url, timeout=30) as response:
            payload = response.read()
    except Exception as error:
        raise BuildError(f"ADD {url}: {error}") from error
    if step.checksum:
        algorithm, _, expected = step.checksum.partition(":")
        digest = hashlib.new(algorithm, payload).hexdigest()
        if digest != expected.lower():
            raise BuildError(
                f"ADD {url}: checksum mismatch, expected {step.checksum} but the downloaded bytes are "
                f"{algorithm}:{digest}"
            )
    return payload


#: Go where Docker starts a build, and print it: the image's own WORKDIR, where
#: a VM starts too, or `/` for an image without one, where a VM starts at home.
_START = '[ "$PWD" != "$HOME" ] || cd /; pwd'


def apply_steps(
    vm: _VM,
    steps: list[Step],
    context_root: str,
    *,
    queueing_timeout: int | None = None,
) -> None:
    """Execute every step after ``FROM`` against ``vm``, in file order."""
    # Resolved, so that every file COPY finds compares with the root.
    root = os.path.realpath(context_root)
    ignored = load_dockerignore(root)
    user = None

    def run(command: str) -> str:
        result = vm.run(command, queueing_timeout=queueing_timeout)
        if result.exit_code == 0:
            return result.stdout
        problem = f"failed with exit code {result.exit_code}"
        if result.exit_code is None:
            problem = "ended with no exit status"
            if not result.fail_reason:
                problem += ": a program an earlier step started may be holding the session"
        detail = (result.fail_reason or result.stderr or result.stdout or "").strip()[:400]
        raise BuildError(f"{step.instruction} step {problem}{detail and ': '}{detail}")

    def resolve(dest: str) -> str:
        return posixpath.normpath(posixpath.join(workdir, dest))

    def target(dest: str, name: str, several: bool = False) -> str:
        """Inside a destination known to be a directory, otherwise the destination itself."""
        path = resolve(dest)
        return posixpath.join(path, name) if several or dest.endswith("/") or path == workdir else path

    for step in [Step("FROM", []), *steps]:
        if step.instruction == "FROM":
            workdir = run(_START).strip() or "/"
        elif step.instruction == "RUN":
            # In a shell of its own, so that a `cd` ends with the step.
            run(f"su -p {quote(user)} -c {quote(step.args[0])}" if user else f"(\n{step.args[0]}\n)")
        elif step.instruction in ("ENV", "ARG"):
            # USER does not wrap these: `su` is a new process, so the session
            # would not keep them. An ARG with no default stays unset.
            pairs = [arg.split("=", 1) for arg in step.args if "=" in arg]
            if pairs:
                run("export " + " ".join(f"{name}={_env_value(value)}" for name, value in pairs))
        elif step.instruction == "WORKDIR":
            workdir = resolve(step.args[0])
            run(f"mkdir -p {quote(workdir)} && cd {quote(workdir)}")
        elif step.instruction == "USER":
            user = step.args[0]
        elif step.instruction == "ADD":
            name = posixpath.basename(urllib.parse.unquote(urllib.parse.urlsplit(step.args[0]).path))
            vm.sync(target(step.args[1], name), _download(step))
        elif step.instruction == "COPY":
            *sources, dest = step.args
            # As in Docker, .dockerignore can leave a symlink out by its own name or by what it leads to.
            found = [pair for source in sources for pair in _find(source, root) if not any(map(ignored, pair))]
            several = len(found) + len(step.files) > 1
            for name, real in found:
                local = os.path.join(root, real)
                if os.path.isdir(local):
                    copied: set[str] = set()  # with the directories they are in

                    def skip(rel: str, real: str = real, copied: set[str] = copied) -> bool:
                        if ignored(posixpath.normpath(f"{real}/{rel}")):
                            return True
                        while rel:
                            copied.add(rel)
                            rel = posixpath.dirname(rel)
                        return False

                    vm.sync_dir(local, resolve(dest), ignore=skip)
                    if step.chmod and copied:
                        paths = (posixpath.join(resolve(dest), rel) for rel in sorted(copied))
                        run(f"chmod {quote(step.chmod)} {' '.join(map(quote, paths))}")
                    continue
                path = target(dest, posixpath.basename(name), several)
                with open(local, "rb") as handle:
                    vm.sync(path, handle.read())
                if step.chmod or os.stat(local).st_mode & 0o111:
                    run(f"chmod {quote(step.chmod or '+x')} {quote(path)}")
            for name, content in step.files:
                path = target(dest, name, several)
                run(
                    f"mkdir -p {quote(posixpath.dirname(path))} && printf %s {_env_value(content)} > {quote(path)}"
                    f" && chmod {quote(step.chmod or '644')} {quote(path)}"
                )
            if step.chown:
                run(f"chown -R {quote(step.chown)} {quote(resolve(dest))}")
