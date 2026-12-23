/**
 * Read a Dockerfile into the steps `build.ts` applies to a VM.
 *
 * `tests/dockerfile-cases.json` is the definition every SDK shares, and what
 * `docker build` does is what it follows. Multi-stage builds, heredocs, a local
 * `ADD`, an `ARG` in `FROM` and every directive with no equivalent on a VM are
 * refused by name. `$NAME` is left as written: the shell expands it in `RUN`,
 * `ENV` and `ARG`, and nothing does elsewhere.
 */

/** A Dockerfile this SDK will not build, with the reason named. */
export class DockerfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DockerfileError";
  }
}

/**
 * One instruction after `FROM`.
 *
 * `args` are its words. `RUN`, `ENTRYPOINT` and `CMD` have one, a shell command
 * line. `ENV`, `ARG` and `LABEL` have `NAME=value` pairs, and an `ARG` with no
 * default is a bare `NAME`. In the value of an `ENV` or `ARG`, `${NAME...}`
 * expands and `$$` is a literal dollar.
 */
export type Step = { instruction: string; args: string[]; chown?: string; checksum?: string };

export type ParsedDockerfile = { baseImage: string; steps: Step[] };

const SUPPORTED = "ADD, ARG, CMD, COPY, ENTRYPOINT, ENV, EXPOSE, FROM, LABEL, RUN, SHELL, USER, WORKDIR";

/** What an instruction cannot be written without. */
const REQUIRED: Record<string, string> = {
  FROM: "an image reference",
  RUN: "a command",
  WORKDIR: "a directory",
  USER: "a username",
  EXPOSE: "a port",
  ARG: "a name",
  ENV: "at least one key",
  LABEL: "at least one key",
};

/**
 * `ENV` and `ARG` become `export NAME=value`, which cannot quote the name: one
 * like `a;id;b` would run.
 */
const PAIR: Record<string, RegExp> = {
  ENV: /^[A-Za-z_]\w*=/,
  ARG: /^[A-Za-z_]\w*(=|$)/,
  LABEL: /^[^=]+=/,
};

const ESCAPE_DIRECTIVE =
  /^(?:[ \t]*#[ \t]*(?:syntax|check)[ \t]*=.*\n)*[ \t]*#[ \t]*escape[ \t]*=[ \t]*([\\`])[ \t\r]*\n/i;
const HEREDOC = /(^|\s)\d*<<-?\s*[^<\s]/;

/**
 * What a `$` can start; any other, as in `$(id)`, is literal. A shell sets the
 * `unset` ones, such as `$$` and `$1`, and Docker leaves them empty.
 */
const DOLLAR =
  "(?<name>\\$(?:[A-Za-z_]\\w*|\\{[A-Za-z_]\\w*\\}))" +
  "|(?<open>\\$\\{[A-Za-z_]\\w*(?::?[-+?]|[#%/]))" +
  "|(?<unset>\\$(?:\\d+|[@*#?$!-]))";

function unparseable(name: string): DockerfileError {
  return new DockerfileError(
    `${name} is not parseable: a quote or \`\${\` is not closed, \`\${...}\` holds a quoted \`}\` or is not a ` +
      "substitution Docker supports, or nothing follows an escape character",
  );
}

/** Quote words for a shell command line, only where they need it. */
export function shellQuote(...words: string[]): string {
  return words
    .map((word) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'"'"'`)}'`))
    .join(" ");
}

/** Reads quotes and continued lines with the file's escape character. */
class Lexer {
  private readonly escape: string;
  private readonly quoted: RegExp;
  private readonly part: RegExp;
  readonly word: RegExp;
  private readonly continuation: RegExp;

  constructor(text: string) {
    this.escape = ESCAPE_DIRECTIVE.exec(text)?.[1] ?? "\\";
    const esc = this.escape === "\\" ? "\\\\" : this.escape;
    const quoted = `'[^']*'|"(?:[^"${esc}]|${esc}.)*"|${esc}.`;
    this.quoted = new RegExp(quoted, "g");
    this.part = new RegExp(`${DOLLAR}|\\$\\{|${esc}.|[^$'"}${esc}]+|.`, "sy");
    this.word = new RegExp(`(?:[^'"\\s${esc}]|${quoted})+`, "g");
    // A doubled escape character does not continue the line.
    this.continuation = new RegExp(`(^|[^${esc}])${esc}[ \\t\\r]*\\n`, "gm");
  }

  /** Continued lines joined, without the blank and comment lines between them. */
  instructions(text: string): string[] {
    const lines = text.split("\n").filter((line) => /^\s*[^\s#]/.test(line));
    const joined = `${lines.join("\n")}\n`.replace(this.continuation, "$1");
    return joined.split("\n").map((line) => line.trim()).filter(Boolean);
  }

  /** Peel leading `--name=value` words off. */
  flags(arg: string, instruction: string): { flags: Map<string, string>; rest: string } {
    const flags = new Map<string, string>();
    while (arg.startsWith("--")) {
      const [flag, rest] = cut(arg);
      const [name, ...value] = this.unquote(flag, instruction).split("=");
      flags.set(name!, value.join("="));
      arg = rest;
    }
    return { flags, rest: arg };
  }

  checkHeredoc(arg: string, name: string): void {
    if (HEREDOC.test(arg.replace(this.quoted, "x"))) {
      throw new DockerfileError(
        `${name} with a heredoc (\`<<EOF\`) is not supported: join the lines with \`&&\`, or COPY a file`,
      );
    }
  }

  /** The value Docker's shell lexer reads, in the form {@link Step} gives. */
  unquote(text: string, name: string): string {
    const expands = name === "ENV" || name === "ARG";
    let value = "";
    const inside: string[] = []; // the open `"` and `${`
    this.part.lastIndex = 0;
    while (this.part.lastIndex < text.length) {
      const match = this.part.exec(text)!;
      let part = match[0];
      const quoted = inside.at(-1) === '"';
      if (part === '"') {
        if (quoted) inside.pop();
        else inside.push(part);
      } else if (part === "}" && inside.at(-1) === "${") {
        inside.pop();
        value += part;
      } else if (match.groups!.name) {
        value += expands ? `\${${part.replace(/[${}]/g, "")}}` : part;
      } else if (match.groups!.open) {
        inside.push("${");
        value += part;
      } else if (!match.groups!.unset) {
        let bad = part === "${";
        if (part === "'" && !quoted) {
          const start = this.part.lastIndex;
          const end = text.indexOf("'", start);
          bad = end < 0;
          part = text.slice(start, end);
          this.part.lastIndex = end + 1;
        } else if (part[0] === this.escape && (!quoted || ['"', "$", this.escape].includes(part.slice(1)))) {
          part = part.slice(1);
          bad = !part;
        }
        if (bad || (part.includes("}") && inside.includes("${"))) throw unparseable(name);
        value += expands ? part.replace(/\$/g, "$$$$") : part;
      }
    }
    if (inside.length) throw unparseable(name);
    return value;
  }
}

/** Split off the first word. */
function cut(text: string): [string, string] {
  const [, word, rest] = /^(\S*)\s*([^]*)$/.exec(text)!;
  return [word!, rest!];
}

/** The argv of `["program", "arg"]`, or undefined for shell form. */
function execForm(arg: string): string[] | undefined {
  if (!arg.startsWith("[")) return undefined;
  try {
    const argv: unknown = JSON.parse(arg);
    if (Array.isArray(argv) && argv.every((item) => typeof item === "string")) return argv;
  } catch {
    // Shell form may start with `[`, the `test` command.
  }
  return undefined;
}

/** Read `[--flag=value]... <source>... <dest>`, or the words as a JSON array. */
function transfer(name: string, arg: string, lexer: Lexer): Step {
  const { flags, rest } = lexer.flags(arg, name);
  lexer.checkHeredoc(rest, name);
  const args =
    execForm(rest) ??
    (rest.match(/\S+/g) ?? []).map((word) => lexer.unquote(word, name));
  if (name === "ADD") {
    if (args.length !== 2 || !/^https?:\/\//.test(args[0]!)) {
      throw new DockerfileError(
        `ADD ${arg} is not supported: only \`ADD <url> <dest>\` is, with a single URL source. Use COPY ` +
          "for local files; ADD would extract a local archive, which is not implemented",
      );
    }
    const checksum = flags.get("--checksum");
    if (checksum !== undefined && !/^sha(256|384|512):[0-9a-fA-F]+$/.test(checksum)) {
      throw new DockerfileError(
        `ADD --checksum must be <algorithm>:<hex> with sha256, sha384 or sha512, got \`${checksum}\``,
      );
    }
    return { instruction: name, args, ...(checksum ? { checksum } : {}) };
  }
  if (flags.has("--from")) {
    throw new DockerfileError(
      `COPY --from=${flags.get("--from")} is not supported: cross-stage copies need multi-stage builds`,
    );
  }
  if (args.length < 2) {
    throw new DockerfileError(`COPY requires at least one source and a destination, got: ${arg}`);
  }
  const chown = flags.get("--chown");
  return { instruction: name, args, ...(chown ? { chown } : {}) };
}

function pairs(name: string, arg: string, lexer: Lexer): string[] {
  let words = arg.match(lexer.word) ?? [];
  if (arg.replace(lexer.word, "").trim()) throw unparseable(name);
  const [key, value] = cut(arg);
  // In the older form, `ENV NAME a value`, the rest is the value.
  if (name !== "ARG" && value && !words[0]!.includes("=")) words = [`${key}=${value}`];
  return words.map((word) => {
    const pair = lexer.unquote(word, name);
    if (PAIR[name]!.test(pair)) return pair;
    // Only the name: the value may be a secret.
    throw new DockerfileError(
      `${name} ${pair.split("=")[0]} is not NAME=value with a valid environment variable name ` +
        "(letters, digits and underscore, not starting with a digit)",
    );
  });
}

/** Parse and validate `text`, or throw {@link DockerfileError}. */
export function parseDockerfile(text: string): ParsedDockerfile {
  text = text.replace(/^\uFEFF/, "");
  const lexer = new Lexer(text);
  let baseImage = "";
  let shell: string[] | undefined;
  const steps: Step[] = [];

  for (const line of lexer.instructions(text)) {
    const [word, arg] = cut(line);
    const name = word.toUpperCase();
    if (REQUIRED[name] && !arg) throw new DockerfileError(`${name} requires ${REQUIRED[name]}`);

    switch (name) {
      case "FROM": {
        if (baseImage) {
          throw new DockerfileError(
            "multi-stage dockerfiles are not supported (found more than one FROM): " +
              "flatten to a single stage, or fork from an already-built image reference",
          );
        }
        const image = /^(\S+)(\s+as\s+\S+)?$/i.exec(lexer.flags(arg, name).rest)?.[1];
        if (!image) {
          throw new DockerfileError("FROM requires an image reference, with nothing after it but `AS <name>`");
        }
        if (image.includes("$")) {
          throw new DockerfileError(
            `FROM referencing a build ARG (\`${image}\`) is not supported: give a ` +
              "literal base image reference, for example `FROM ubuntu:24.04`",
          );
        }
        baseImage = image;
        break;
      }
      case "SHELL":
        shell = execForm(arg);
        if (!shell?.length) {
          throw new DockerfileError(
            'SHELL must be given in exec form with at least one element, for example `SHELL ["/bin/bash", "-c"]`',
          );
        }
        break;
      case "RUN":
      case "ENTRYPOINT":
      case "CMD": {
        const argv = execForm(arg);
        if (!argv && name === "RUN") lexer.checkHeredoc(arg, name);
        const command = argv ?? (shell && [...shell, arg]);
        steps.push({ instruction: name, args: [command ? shellQuote(...command) : arg] });
        break;
      }
      case "COPY":
      case "ADD":
        steps.push(transfer(name, arg, lexer));
        break;
      case "ENV":
      case "ARG":
      case "LABEL":
        steps.push({ instruction: name, args: pairs(name, arg, lexer) });
        break;
      case "WORKDIR":
      case "USER":
        steps.push({ instruction: name, args: [lexer.unquote(arg, name)] });
        break;
      case "EXPOSE":
        steps.push({ instruction: name, args: [arg] });
        break;
      default:
        throw new DockerfileError(
          `\`${name}\` is not supported; supported directives are ${SUPPORTED} (single-stage only)`,
        );
    }
  }

  if (!baseImage) throw new DockerfileError("dockerfile has no FROM instruction");
  return { baseImage, steps };
}
