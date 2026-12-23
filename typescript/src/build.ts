/** Apply parsed Dockerfile steps to a VM.
 * ENV, ARG and WORKDIR act on the build session, and USER on the RUN steps
 * after it. COPY reads the local build context. */

import crypto from "node:crypto";
import fs from "node:fs";
import nodePath from "node:path";

import { shellQuote, type Step } from "./buildSpec.js";
import { loadDockerignore, patternSource } from "./dockerignore.js";

/** A Dockerfile that parsed but cannot be built, with the reason named. */
export class BuildError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BuildError";
  }
}

export type BuildOptions = {
  queueingTimeout?: number;
  /** Stops a download; the VM's own calls have their own limits. */
  signal?: AbortSignal;
};

/** The slice of `VM` this module uses. */
export type BuildTarget = {
  run(command: string, options?: Record<string, unknown>): Promise<unknown>;
  sync(path: string, data: Uint8Array | string): Promise<void>;
  syncDir(localDir: string, remoteDir: string, options?: Record<string, unknown>): Promise<unknown>;
};

/** The shell word for an `ENV` or `ARG` value or a heredoc's content, where `$$` is a literal dollar. */
function envValue(value: string): string {
  if (!value.includes("$")) return shellQuote(value);
  return `"${value.replace(/\$\$|[\\"`]/g, (text) => `\\${text.charAt(0)}`)}"`; // `$$` becomes `\$`
}

/** What a COPY source names, relative to the context root, and the file or directory each one leads to. */
function find(source: string, root: string): { name: string; real: string }[] {
  const inside = (path: string): string => {
    if (nodePath.isAbsolute(path) || nodePath.normalize(path).split(nodePath.sep)[0] === "..") {
      throw new BuildError(`COPY ${source} names a path outside the build context ${root}`);
    }
    return path;
  };
  let matches = ["."];
  for (const segment of inside(source).split("/")) {
    // `[12]` and `[^1-9]` mean the same in a regular expression.
    const parts = segment.split(/(\[[^\]]+\])/).map((part, i) => (i % 2 ? part : patternSource(part)));
    const pattern = new RegExp(`^${parts.join("")}$`);
    matches = matches.flatMap((dir) => {
      if (!/[*?[]/.test(segment)) return [nodePath.join(dir, segment)];
      const path = nodePath.join(root, dir);
      if (!fs.existsSync(path) || !fs.statSync(path).isDirectory()) return [];
      // As in a shell, a wildcard does not match a leading dot: `COPY * /app`
      // must not send .env.
      return fs.readdirSync(path).sort()
        .filter((name) => pattern.test(name) && (segment.startsWith(".") || !name.startsWith(".")))
        .map((name) => nodePath.join(dir, name));
    });
  }
  matches = matches.filter((match) => fs.existsSync(nodePath.join(root, match)));
  if (matches.length === 0) {
    throw new BuildError(`COPY ${source}: no such file or directory in the build context`);
  }
  // A symlink can also lead out of the context.
  return matches.map((match) => {
    const real = inside(nodePath.relative(root, fs.realpathSync(nodePath.join(root, match))) || ".");
    return { name: match.split(nodePath.sep).join("/"), real: real.split(nodePath.sep).join("/") };
  });
}

/** Fetch an ADD source here, not in the VM, so the image needs no curl. */
async function download(url: string, checksum?: string, signal?: AbortSignal): Promise<Uint8Array> {
  let payload: Uint8Array;
  try {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
    payload = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    throw new BuildError(`ADD ${url}: ${String(error)}`);
  }
  if (checksum) {
    const [algorithm, expected] = checksum.split(":") as [string, string];
    const digest = crypto.createHash(algorithm).update(payload).digest("hex");
    if (digest !== expected!.toLowerCase()) {
      throw new BuildError(
        `ADD ${url}: checksum mismatch, expected ${checksum} but the downloaded bytes are ${algorithm}:${digest}`,
      );
    }
  }
  return payload;
}

/**
 * Go where Docker starts a build, and print it: the image's own WORKDIR, where a
 * VM starts too, or `/` for an image without one, where a VM starts at home.
 */
export const START = '[ "$PWD" != "$HOME" ] || cd /; pwd';

/** Execute every step after `FROM` against `vm`, in file order. */
export async function applySteps(
  vm: BuildTarget,
  steps: Step[],
  contextRoot: string,
  options: BuildOptions = {},
): Promise<void> {
  // Resolved, so that every file COPY finds compares with the root.
  const root = fs.realpathSync(contextRoot);
  const ignored = loadDockerignore(root);
  let user: string | undefined;
  let workdir = "/";

  const resolve = (dest: string): string => nodePath.posix.resolve(workdir, dest);
  /** Inside a destination known to be a directory, otherwise the destination itself. */
  const target = (dest: string, name: string, several = false): string => {
    const path = resolve(dest);
    return several || dest.endsWith("/") || path === workdir ? nodePath.posix.join(path, name) : path;
  };

  const start: Step = { instruction: "FROM", args: [] };
  for (const { instruction, args, chown, chmod, checksum, files = [] } of [start, ...steps]) {
    const run = async (command: string): Promise<string | undefined> => {
      const result = (await vm.run(command, { queueing_timeout: options.queueingTimeout })) as {
        exitCode?: number | null;
        failReason?: string | null;
        stdout?: string;
        stderr?: string;
      };
      if (result.exitCode === 0) return result.stdout;
      const problem = result.exitCode == null
        ? `ended with no exit status${
          result.failReason ? "" : ": a program an earlier step started may be holding the session"}`
        : `failed with exit code ${result.exitCode}`;
      const detail = (result.failReason || result.stderr || result.stdout || "").trim().slice(0, 400);
      throw new BuildError(`${instruction} step ${problem}${detail && ": "}${detail}`);
    };

    switch (instruction) {
      case "FROM":
        workdir = (await run(START))?.trim() || "/";
        break;
      case "RUN":
        // In a shell of its own, so that a `cd` ends with the step.
        await run(user ? `su -p ${shellQuote(user)} -c ${shellQuote(args[0]!)}` : `(\n${args[0]!}\n)`);
        break;
      case "ENV":
      case "ARG": {
        // USER does not wrap these: `su` is a new process, so the session would
        // not keep them. An ARG with no default stays unset.
        const pairs = args.filter((arg) => arg.includes("=")).map((pair) => {
          const value = pair.indexOf("=") + 1;
          return pair.slice(0, value) + envValue(pair.slice(value));
        });
        if (pairs.length > 0) await run(`export ${pairs.join(" ")}`);
        break;
      }
      case "WORKDIR":
        workdir = resolve(args[0]!);
        await run(`mkdir -p ${shellQuote(workdir)} && cd ${shellQuote(workdir)}`);
        break;
      case "USER":
        user = args[0];
        break;
      case "ADD": {
        const [url, dest] = args as [string, string];
        const payload = await download(url, checksum, options.signal);
        await vm.sync(target(dest, nodePath.posix.basename(decodeURIComponent(new URL(url).pathname))), payload);
        break;
      }
      case "COPY": {
        const dest = args.at(-1)!;
        // As in Docker, .dockerignore can leave a symlink out by its own name or by what it leads to.
        const found = args.slice(0, -1).flatMap((source) => find(source, root))
          .filter(({ name, real }) => !ignored(name) && !ignored(real));
        const several = found.length + files.length > 1;
        for (const { name, real } of found) {
          const local = nodePath.join(root, real);
          const stat = fs.statSync(local);
          if (stat.isDirectory()) {
            const copied = new Set<string>(); // with the directories they are in
            await vm.syncDir(local, resolve(dest), {
              ignore: (rel: string) => {
                if (ignored(nodePath.posix.join(real, rel))) return true;
                for (let path = rel; path !== "."; path = nodePath.posix.dirname(path)) {
                  copied.add(nodePath.posix.join(resolve(dest), path));
                }
                return false;
              },
            });
            if (chmod && copied.size) await run(`chmod ${shellQuote(chmod, ...[...copied].sort())}`);
            continue;
          }
          const path = target(dest, nodePath.posix.basename(name), several);
          await vm.sync(path, fs.readFileSync(local));
          if (chmod || stat.mode & 0o111) await run(`chmod ${shellQuote(chmod ?? "+x", path)}`);
        }
        for (const [name, content] of files) {
          const path = target(dest, name, several);
          await run(
            `mkdir -p ${shellQuote(nodePath.posix.dirname(path))} && printf %s ${envValue(content)} > ` +
              `${shellQuote(path)} && chmod ${shellQuote(chmod ?? "644", path)}`,
          );
        }
        if (chown) await run(`chown -R ${shellQuote(chown, resolve(dest))}`);
        break;
      }
    }
  }
}
