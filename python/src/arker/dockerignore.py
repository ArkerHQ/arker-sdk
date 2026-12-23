"""`.dockerignore` matching for the build context.

* One pattern per line; blank lines and `#` comments ignored.
* Paths are matched relative to the context root, with `/` separators.
* `*` and `?` match within one path segment; `**` matches across segments.
* `!` negates, and the last matching pattern wins.
"""

from __future__ import annotations

import os
import re
from collections.abc import Callable

__all__ = ["load_dockerignore"]

_WILDCARDS = {r"\*\*/": "(?:.*/)?", r"\*\*": ".*", r"\*": "[^/]*", r"\?": "[^/]"}


def load_dockerignore(context_root: str) -> Callable[[str], bool]:
    """Read `<context_root>/.dockerignore` into a test of a context-relative path."""
    try:
        with open(os.path.join(context_root, ".dockerignore"), encoding="utf-8") as handle:
            lines = [line.strip() for line in handle]
    except (FileNotFoundError, NotADirectoryError, IsADirectoryError):
        lines = []

    rules: list[tuple[re.Pattern[str], bool]] = []
    for line in lines:
        pattern = line.removeprefix("!").strip().strip("/")
        if pattern and not line.startswith("#"):
            regex = re.sub(r"\\\*\\\*/|\\\*\\\*|\\\*|\\\?", lambda match: _WILDCARDS[match[0]], re.escape(pattern))
            # Naming a directory covers everything under it.
            rules.append((re.compile(regex + "(?:/.*)?"), not line.startswith("!")))

    def ignored(path: str) -> bool:
        if path == ".":
            return False  # `*` means everything in the context, not the context
        return next((ignore for regex, ignore in reversed(rules) if regex.fullmatch(path)), False)

    return ignored
