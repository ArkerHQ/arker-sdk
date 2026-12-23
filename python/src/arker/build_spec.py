"""Read a Dockerfile into the steps ``build.py`` applies to a VM.

``tests/dockerfile-cases.json`` is the definition every SDK shares, and what
``docker build`` does is what it follows. Multi-stage builds, a local ``ADD``,
an ``ARG`` in ``FROM`` and every directive with no equivalent on a VM are
refused by name. ``$NAME`` is left as written: the shell expands it in ``RUN``,
``ENV``, ``ARG`` and the heredocs of a ``COPY`` whose end is not quoted, and
nothing does elsewhere.
"""

from __future__ import annotations

import json
import re
import shlex
from collections.abc import Iterator
from dataclasses import dataclass, field

__all__ = ["DockerfileError", "ParsedDockerfile", "Step", "parse_dockerfile"]


class DockerfileError(ValueError):
    """A Dockerfile this SDK will not build, with the reason named."""


@dataclass(frozen=True)
class Step:
    """One instruction after ``FROM``.

    ``args`` are its words. ``RUN``, ``ENTRYPOINT`` and ``CMD`` have one, a
    shell command line. ``ENV``, ``ARG`` and ``LABEL`` have ``NAME=value``
    pairs, and an ``ARG`` with no default is a bare ``NAME``. ``files`` are the
    heredocs of a ``COPY``, each a name and a content. In a content, and in the
    value of an ``ENV`` or ``ARG``, ``${NAME...}`` expands and ``$$`` is a
    literal dollar.
    """

    instruction: str
    args: list[str]
    chown: str | None = None
    chmod: str | None = None
    checksum: str | None = None
    files: list[list[str]] = field(default_factory=list)


@dataclass
class ParsedDockerfile:
    """A Dockerfile that passed validation."""

    base_image: str
    steps: list[Step] = field(default_factory=list)


_SUPPORTED = "ADD, ARG, CMD, COPY, ENTRYPOINT, ENV, EXPOSE, FROM, LABEL, RUN, SHELL, USER, WORKDIR"

#: What an instruction cannot be written without.
_REQUIRED = {
    "FROM": "an image reference",
    "RUN": "a command",
    "WORKDIR": "a directory",
    "USER": "a username",
    "EXPOSE": "a port",
    "ARG": "a name",
    "ENV": "at least one key",
    "LABEL": "at least one key",
}

#: ``ENV`` and ``ARG`` become ``export NAME=value``, which cannot quote the
#: name: one like ``a;id;b`` would run.
_PAIR = {
    "ENV": re.compile(r"[A-Za-z_][A-Za-z0-9_]*="),
    "ARG": re.compile(r"[A-Za-z_][A-Za-z0-9_]*(=|$)"),
    "LABEL": re.compile(r"[^=]+="),
}

_ESCAPE_DIRECTIVE = re.compile(
    r"([ \t]*#[ \t]*(syntax|check)[ \t]*=.*\n)*[ \t]*#[ \t]*escape[ \t]*=[ \t]*(?P<escape>[\\`])[ \t\r]*\n", re.I
)
#: A line that closes its quotes, the words of one, where a heredoc may have a
#: space before its end, and a word that is one. Each takes time in proportion to
#: the line, whatever it holds.
_CLOSED = re.compile(r"""(?:[^'"\\]|'[^']*'|"(?:[^"\\]|\\.)*"|\\.)*""")
_WORD = re.compile(r"""(?:\d{0,4}<<\s*)?(?:[^'"\s\\]|'[^']*'?|"(?:[^"\\]|\\.)*"?|\\.)+""")
_HEREDOC = re.compile(r"\d*<<(?P<tabs>-?)\s*(?P<end>[^\s<][^<]*|)")

#: What a ``$`` can start; any other, as in ``$(id)``, is literal. A shell sets
#: the ``unset`` ones, such as ``$$`` and ``$1``, and Docker leaves them empty.
_DOLLAR = (
    r"(?P<name>\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\}))"
    r"|(?P<open>\$\{[A-Za-z_]\w*(?::?[-+?]|[#%/]))"
    r"|(?P<unset>\$(?:\d+|[@*#?$!-]))"
)


def _unparseable(name: str) -> DockerfileError:
    return DockerfileError(
        f"{name} is not parseable: a quote or `${{` is not closed, `${{...}}` holds a quoted `}}` or is not a "
        "substitution Docker supports, or nothing follows an escape character"
    )


@dataclass
class _Heredoc:
    word: str  # as written, such as `<<-"EOF"`
    end: str
    tabs: bool  # whether it drops leading tabs, as `<<-` does
    body: str = ""

    @property
    def content(self) -> str:
        return re.sub(r"^\t+", "", self.body, flags=re.M) if self.tabs else self.body


class _Lexer:
    """Reads quotes and continued lines with the file's escape character."""

    def __init__(self, text: str) -> None:
        self.lines = iter(text.split("\n"))
        directive = _ESCAPE_DIRECTIVE.match(text)
        self.escape = directive["escape"] if directive else "\\"
        esc = re.escape(self.escape)
        quoted = rf"""'[^']*'|"(?:[^"{esc}]|{esc}.)*"|{esc}."""
        self.word = re.compile(rf"""(?:[^'"\s{esc}]|{quoted})+""")
        self.part = re.compile(rf"""{_DOLLAR}|\$\{{|{esc}.|[^$'"}}{esc}]+|.""", re.A | re.S)
        # A doubled escape character does not continue the line.
        self.continuation = re.compile(rf"(^|[^{esc}]){esc}[ \t\r]*\n", re.M)

    def instructions(self) -> Iterator[str]:
        """Continued lines joined, without the blank and comment lines between them."""
        joined = ""
        for line in self.lines:
            if line.strip() and not line.lstrip().startswith("#"):
                joined, continued = self.continuation.subn(r"\1", f"{joined}{line}\n")
                if not continued:
                    yield joined.strip()
                    joined = ""
        if joined.strip():
            yield joined.strip()

    def flags(self, arg: str, instruction: str) -> tuple[dict[str, str], str]:
        """Peel leading ``--name=value`` words off."""
        flags = {}
        while arg.startswith("--"):
            flag, arg = _cut(arg)
            name, _, value = self.unquote(flag, instruction).partition("=")
            flags[name] = value
        return flags, arg

    def heredocs(self, arg: str, name: str) -> list[_Heredoc]:
        """Take the heredocs that ``arg`` starts off the lines after it."""
        found = []
        words = _WORD.findall(arg) if _CLOSED.fullmatch(arg) else []
        for match in filter(None, map(_HEREDOC.fullmatch, words)):
            doc = _Heredoc(match[0], _BACKSLASH.unquote(match["end"], name), bool(match["tabs"]))
            if not doc.end:
                continue
            for line in self.lines:
                if (line.lstrip("\t") if doc.tabs else line).rstrip("\r") == doc.end:
                    break
                doc.body += line + "\n"
            else:
                raise DockerfileError(f"{name} has a heredoc with no `{doc.end}` line to end it")
            found.append(doc)
        return found

    def unquote(self, text: str, name: str, expands: bool = False) -> str:
        """The value Docker's shell lexer reads, in the form :class:`Step` gives."""
        value = ""
        inside = [""]  # the open `"` and `${`
        while text:
            match = self.part.match(text)
            part, text = match[0], text[match.end() :]
            quoted = inside[-1] == '"'
            if part == '"':
                inside.pop() if quoted else inside.append(part)
            elif part == "}" and inside[-1] == "${":
                inside.pop()
                value += part
            elif match["name"]:
                value += "${" + part.strip("${}") + "}" if expands else part
            elif match["open"]:
                inside.append("${")
                value += part
            elif not match["unset"]:
                bad = part == "${"
                if part == "'" and not quoted:
                    part, closing, text = text.partition("'")
                    bad = not closing
                elif part[0] == self.escape and (not quoted or part[1:] in ('"', "$", self.escape)):
                    part = part[1:]
                    bad = not part
                if bad or ("}" in part and "${" in inside):
                    raise _unparseable(name)
                value += part.replace("$", "$$") if expands else part
        if len(inside) > 1:
            raise _unparseable(name)
        return value


#: Docker reads a heredoc with this escape character, whatever the file's is.
_BACKSLASH = _Lexer("")


def _script(arg: str, heredocs: list[_Heredoc]) -> str:
    """What a shell runs for ``RUN arg``."""
    if not heredocs:
        return arg
    if arg != heredocs[0].word:
        return "\n".join([arg, *(f"{doc.body}{doc.end}" for doc in heredocs), ""])
    content = heredocs[0].content
    if not content.startswith("#!"):
        return content
    return (
        f'f=$(mktemp) && printf %s {shlex.quote(content)} > "$f" && chmod 755 "$f" && "$f"; s=$?; rm -f "$f"; exit $s'
    )


def _file(doc: _Heredoc, name: str) -> list[str]:
    """The name and content of a ``COPY`` heredoc, where quotes mean nothing."""
    if re.search("['\"]", doc.word):
        return [doc.end, doc.content.replace("$", "$$")]
    content = re.sub(r"\\.|['\"]", lambda match: match[0] if match[0][1:] else f"\\{match[0]}", doc.content, flags=re.S)
    return [doc.end, _BACKSLASH.unquote(content, name, expands=True)]


def _cut(text: str) -> tuple[str, str]:
    """Split off the first word."""
    word, *rest = text.split(None, 1)
    return word, rest[0] if rest else ""


def _exec_form(arg: str) -> list[str] | None:
    """The argv of ``["program", "arg"]``, or None for shell form."""
    try:
        argv = json.loads(arg) if arg.startswith("[") else None
    except ValueError:
        return None
    return argv if isinstance(argv, list) and all(isinstance(item, str) for item in argv) else None


def _transfer(name: str, arg: str, lexer: _Lexer) -> Step:
    """Read ``[--flag=value]... <source>... <dest>``, or the words as a JSON array."""
    flags, rest = lexer.flags(arg, name)
    args = _exec_form(rest)
    files = []
    if args is None:
        heredocs = {doc.word: doc for doc in lexer.heredocs(rest, name)}
        words = rest.split()
        if not set(heredocs) <= set(words) - set(words[-1:]):
            raise DockerfileError(f"{name} takes a heredoc with no space in it, then a destination, got: {arg}")
        args = [lexer.unquote(word, name) for word in words if word not in heredocs]
        files = [_file(heredocs[word], name) for word in words if word in heredocs]
    if name == "ADD" and not (files and len(args) == 1):
        if files or len(args) != 2 or not args[0].startswith(("http://", "https://")):
            raise DockerfileError(
                f"ADD {arg} is not supported: only `ADD <url> <dest>` is, with a single URL source. Use COPY "
                "for local files; ADD would extract a local archive, which is not implemented"
            )
        checksum = flags.get("--checksum")
        if checksum is not None and not re.fullmatch(r"sha(256|384|512):[0-9a-fA-F]+", checksum):
            raise DockerfileError(
                f"ADD --checksum must be <algorithm>:<hex> with sha256, sha384 or sha512, got `{checksum}`"
            )
        return Step(name, args, checksum=checksum)
    if "--from" in flags:
        raise DockerfileError(
            f"COPY --from={flags['--from']} is not supported: cross-stage copies need multi-stage builds"
        )
    if len(args) + len(files) < 2:
        raise DockerfileError(f"COPY requires at least one source and a destination, got: {arg}")
    return Step("COPY", args, chown=flags.get("--chown"), chmod=flags.get("--chmod"), files=files)


def _pairs(name: str, arg: str, lexer: _Lexer) -> list[str]:
    words = lexer.word.findall(arg)
    if lexer.word.sub("", arg).strip():
        raise _unparseable(name)
    key, value = _cut(arg)
    if name != "ARG" and value and "=" not in words[0]:
        # In the older form, `ENV NAME a value`, the rest is the value.
        words = [f"{key}={value}"]
    pairs = [lexer.unquote(word, name, expands=name != "LABEL") for word in words]
    for pair in pairs:
        if not _PAIR[name].match(pair):
            # Only the name: the value may be a secret.
            raise DockerfileError(
                f"{name} {pair.partition('=')[0]} is not NAME=value with a valid environment variable name "
                "(letters, digits and underscore, not starting with a digit)"
            )
    return pairs


def parse_dockerfile(text: str) -> ParsedDockerfile:
    """Parse and validate ``text``, or raise :class:`DockerfileError`."""
    text = text.removeprefix("\ufeff")
    lexer = _Lexer(text)
    image = ""
    steps: list[Step] = []
    shell: list[str] | None = None
    for line in lexer.instructions():
        name, arg = _cut(line)
        name = name.upper()
        if name in _REQUIRED and not arg:
            raise DockerfileError(f"{name} requires {_REQUIRED[name]}")
        if name == "FROM":
            if image:
                raise DockerfileError(
                    "multi-stage dockerfiles are not supported (found more than one FROM): flatten to a single "
                    "stage, or fork from an already-built image reference"
                )
            words = lexer.flags(arg, name)[1].split()
            if len(words) != 1 and (len(words) != 3 or words[1].lower() != "as"):
                raise DockerfileError("FROM requires an image reference, with nothing after it but `AS <name>`")
            image = words[0]
            if "$" in image:
                raise DockerfileError(
                    f"FROM referencing a build ARG (`{image}`) is not supported: give a literal base image "
                    "reference, for example `FROM ubuntu:24.04`"
                )
        elif name == "SHELL":
            shell = _exec_form(arg)
            if not shell:
                raise DockerfileError(
                    "SHELL must be given in exec form with at least one element, for example "
                    '`SHELL ["/bin/bash", "-c"]`'
                )
        elif name in ("RUN", "ENTRYPOINT", "CMD"):
            argv = _exec_form(arg)
            if argv is None:
                if name == "RUN":
                    arg = _script(arg, lexer.heredocs(arg, name))
                argv = [*shell, arg] if shell else None
            steps.append(Step(name, [arg if argv is None else shlex.join(argv)]))
        elif name in ("COPY", "ADD"):
            steps.append(_transfer(name, arg, lexer))
        elif name in _PAIR:
            steps.append(Step(name, _pairs(name, arg, lexer)))
        elif name in ("WORKDIR", "USER"):
            steps.append(Step(name, [lexer.unquote(arg, name)]))
        elif name == "EXPOSE":
            steps.append(Step(name, [arg]))
        else:
            raise DockerfileError(
                f"`{name}` is not supported; supported directives are {_SUPPORTED} (single-stage only)"
            )
    if not image:
        raise DockerfileError("dockerfile has no FROM instruction")
    return ParsedDockerfile(image, steps)
