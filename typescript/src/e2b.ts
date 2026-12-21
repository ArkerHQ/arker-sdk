import { e2b as createE2BProvider } from "@computesdk/e2b";

import {
  assertSupportedObjectKeys,
  guardUnsupported,
  type CreateOptions,
  type UniversalSandbox,
} from "./compat/common.js";
import { createCompatSdk } from "./compat/runtime.js";

export interface CommandExitResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

const E2B_CREATE_OPTION_KEYS = ["timeoutMs"] as const;

function sdk() {
  return createCompatSdk({
    fallbackProvider: createE2BProvider({}),
  });
}

export class Sandbox {
  readonly sandboxId: string;
  #box: UniversalSandbox;

  readonly commands: {
    run: (command: string) => Promise<CommandExitResult>;
  };

  readonly files: {
    read: (path: string) => Promise<string>;
    write: (path: string, content: string) => Promise<void>;
    makeDir: (path: string) => Promise<void>;
    list: (path: string) => Promise<unknown[]>;
    exists: (path: string) => Promise<boolean>;
    remove: (path: string) => Promise<void>;
  };

  private constructor(box: UniversalSandbox) {
    this.#box = box;
    this.sandboxId = box.sandboxId;
    this.commands = {
      run: async (command) => {
        const result = await this.#box.runCommand(command);
        return {
          stdout: result.stdout,
          stderr: result.stderr,
          exitCode: result.exitCode,
        };
      },
    };
    this.files = {
      read: (path) => this.#box.filesystem.readFile(path),
      write: async (path, content) => {
        await this.#box.filesystem.writeFile(path, content);
      },
      makeDir: async (path) => {
        await this.#box.filesystem.mkdir(path);
      },
      list: (path) => this.#box.filesystem.readdir(path),
      exists: (path) => this.#box.filesystem.exists(path),
      remove: async (path) => {
        await this.#box.filesystem.remove(path);
      },
    };
  }

  static async create(templateId?: string, opts?: CreateOptions): Promise<Sandbox> {
    if (templateId !== undefined && typeof templateId !== "string") {
      throw new Error(
        `Sandbox.create only supports create() or create(templateId, { timeoutMs }) in the Arker compatibility layer for e2b. ` +
          `Use the native e2b SDK for unsupported create signatures.`,
      );
    }
    assertSupportedObjectKeys(opts, E2B_CREATE_OPTION_KEYS, "e2b", "Sandbox.create");
    const box = await sdk().sandbox.create({
      ...(templateId ? { templateId } : {}),
      // Like E2B, a sandbox created without a timeout is deleted after 300 seconds.
      timeout: opts?.timeoutMs ?? 300_000,
    });
    return guardUnsupported(new Sandbox(box), "e2b");
  }

  static async connect(sandboxId: string): Promise<Sandbox> {
    const box = await sdk().sandbox.getById(sandboxId);
    if (!box) throw new Error(`Sandbox ${sandboxId} not found`);
    return guardUnsupported(new Sandbox(box), "e2b");
  }

  async kill(): Promise<void> {
    await this.#box.destroy();
  }
}
