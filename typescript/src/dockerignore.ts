/** `.dockerignore` matching for the build context.
 * - One pattern per line; blank lines and `#` comments ignored.
 * - Paths are matched relative to the context root, with `/` separators.
 * - `*` and `?` match within one path segment; `**` matches across segments.
 * - `!` negates, and the last matching pattern wins. */

import fs from "node:fs";
import nodePath from "node:path";
import { trimSlashes } from "./internal/slashes.js";

const WILDCARDS: Record<string, string> = { "**/": "(?:.*/)?", "**": ".*", "*": "[^/]*", "?": "[^/]" };

/** The regular expression source for a path pattern. */
export function patternSource(pattern: string): string {
  return pattern.replace(/\*\*\/|\*\*|[*?]|[.+^${}()|[\]\\]/g, (part) => WILDCARDS[part] ?? `\\${part}`);
}

/** Read `<contextRoot>/.dockerignore` into a test of a context-relative path. */
export function loadDockerignore(contextRoot: string): (path: string) => boolean {
  let text = "";
  try {
    text = fs.readFileSync(nodePath.join(contextRoot, ".dockerignore"), "utf8");
  } catch (error) {
    // Absent means nothing is excluded.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const rules: { regex: RegExp; ignored: boolean }[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const pattern = trimSlashes(line.replace(/^!/, "").trim());
    if (!pattern || line.startsWith("#")) continue;
    // Naming a directory covers everything under it.
    rules.push({ regex: new RegExp(`^${patternSource(pattern)}(?:/.*)?$`), ignored: !line.startsWith("!") });
  }
  rules.reverse();

  // `*` means everything in the context, not the context itself.
  return (path) => path !== "." && (rules.find((rule) => rule.regex.test(path))?.ignored ?? false);
}
