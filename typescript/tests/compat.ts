import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { compute as compute4124, type SandboxInterface as SandboxInterface4124 } from "computesdk-4.1.24";
import {
  compute,
  type CommandResult,
  type FileEntry,
  type RunCommandOptions,
  type SandboxInfo,
  type SandboxInterface,
} from "computesdk";

import { Daytona } from "../src/daytona.js";
import { Sandbox as E2BSandbox } from "../src/e2b.js";
import { ModalClient } from "../src/modal.js";
import { ArkerComputeSandbox, createArkerComputeProvider } from "../src/compat/arker-provider.js";
import { setCompatComputeFactoryForTests } from "../src/compat/runtime.js";

type CapturedComputeConfig = {
  providers: Array<{ name?: string }>;
  providerStrategy: string;
  fallbackOnError: boolean;
};

class FakeSandbox implements SandboxInterface {
  readonly sandboxId: string;
  readonly provider = "arker";
  readonly runCalls: Array<{ command: string; options?: RunCommandOptions }> = [];
  readonly createOptions: unknown[] = [];
  destroyed = false;

  constructor(sandboxId = "fake-arker-vm") {
    this.sandboxId = sandboxId;
  }

  async runCommand(command: string, options?: RunCommandOptions): Promise<CommandResult> {
    this.runCalls.push({ command, options });
    return {
      stdout: `stdout:${command}`,
      stderr: `stderr:${command}`,
      exitCode: 7,
      durationMs: 3,
    };
  }

  async getInfo(): Promise<SandboxInfo> {
    return {
      id: this.sandboxId,
      provider: this.provider,
      status: "running",
      createdAt: new Date(0),
      timeout: 0,
    };
  }

  async getUrl(options: { port: number; protocol?: string }): Promise<string> {
    return `${options.protocol ?? "https"}://p${options.port}.example.invalid`;
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
  }

  readonly filesystem = {
    readFile: async (path: string): Promise<string> => `read:${path}`,
    writeFile: async (path: string, content: string): Promise<void> => {
      this.createOptions.push(["writeFile", path, content]);
    },
    readdir: async (path: string): Promise<FileEntry[]> => [{ name: path, type: "file", size: 1 }],
    mkdir: async (path: string): Promise<void> => {
      this.createOptions.push(["mkdir", path]);
    },
    exists: async (path: string): Promise<boolean> => path.length > 0,
    remove: async (path: string): Promise<void> => {
      this.createOptions.push(["remove", path]);
    },
  };
}

function installFakeCompute(box: FakeSandbox, options: { getByIdResult?: SandboxInterface | null } = {}) {
  let captured: CapturedComputeConfig | undefined;
  const createCalls: unknown[] = [];
  setCompatComputeFactoryForTests((config) => {
    captured = config as CapturedComputeConfig;
    return {
      sandbox: {
        create: async (createOptions?: unknown) => {
          createCalls.push(createOptions);
          return box;
        },
        getById: async () => Object.hasOwn(options, "getByIdResult") ? options.getByIdResult ?? null : box,
        list: async () => [box],
        destroy: async () => {
          await box.destroy();
        },
      },
    } as any;
  });
  return {
    captured: () => {
      assert.ok(captured, "expected compute factory to be called");
      return captured;
    },
    createCalls,
    cleanup: () => setCompatComputeFactoryForTests(),
  };
}

function assertArkerFirst(config: CapturedComputeConfig, fallbackName: string): void {
  assert.equal(config.providerStrategy, "priority");
  assert.equal(config.fallbackOnError, true);
  assert.equal(config.providers[0]!.name, "arker");
  assert.equal(config.providers[1]!.name, fallbackName);
}

// Fails to compile when the sandbox lacks a member that computesdk 4.1.24 requires.
const asSandbox4124 = (sandbox: ArkerComputeSandbox): SandboxInterface4124 => sandbox;

async function testProviderRunsInEachComputesdk(): Promise<void> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    request.resume();
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(
      request.url!.endsWith("/fork") ? { vm_id: "vm_1" }
        : request.url!.endsWith("/runs")
          ? { stdout: "hi", stdout_encoding: "utf-8", stderr: "", stderr_encoding: "utf-8", exit_code: 0 }
          : {},
    ));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  try {
    for (const factory of [compute, compute4124 as unknown as typeof compute]) {
      requests.length = 0;
      const sdk = factory({ providers: [createArkerComputeProvider({ apiKey: "ark_live_test", baseUrl }) as any] });
      const created = await sdk.sandbox.create({});
      assert.ok(created instanceof ArkerComputeSandbox);
      const sandbox = asSandbox4124(created);
      assert.equal(sandbox.instanceId, "vm_1");
      assert.equal((await sandbox.runCommand("printf hi")).stdout, "hi");
      await assert.rejects(() => sandbox.startProcess("sleep 1"), { code: "unsupported_operation" });
      await sdk.sandbox.destroy(sandbox.instanceId);
      assert.deepEqual(requests, ["POST /api/v1/fork", "POST /api/v1/vms/vm_1/runs", "DELETE /api/v1/vms/vm_1"]);
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

async function testDaytonaSurface(): Promise<void> {
  const box = new FakeSandbox("daytona-box");
  const fake = installFakeCompute(box);
  try {
    const daytona = new Daytona({ apiKey: "daytona-key", arker: { apiKey: "ark-key", baseUrl: "https://arker.invalid/api" } });
    const sandbox = await daytona.create();
    assertArkerFirst(fake.captured(), "daytona");
    assert.equal(sandbox.id, "daytona-box");

    const result = await sandbox.process.exec("echo hi");
    assert.equal(result.exitCode, 7);
    assert.equal(result.result, "stdout:echo hi");
    assert.equal(result.stdout, "stdout:echo hi");
    assert.equal(result.stderr, "stderr:echo hi");
    const executeCommandResult = await sandbox.process.executeCommand("echo compat");
    assert.equal(executeCommandResult.result, "stdout:echo compat");

    await daytona.delete(sandbox);
    assert.equal(box.destroyed, true);

    await assert.rejects(
      () => daytona.create({ image: "unsupported" } as any),
      /unsupported option\(s\) 'image'/,
    );
    assert.throws(
      () => (sandbox.process as any).spawn,
      /not supported by the Arker compatibility layer for daytona/,
    );
    assert.throws(
      () => new Daytona({ apiKey: "daytona-key", serverUrl: "unsupported" } as any),
      /unsupported option\(s\) 'serverUrl'/,
    );
  } finally {
    fake.cleanup();
  }
}

async function testDaytonaGetNotFound(): Promise<void> {
  const fake = installFakeCompute(new FakeSandbox("unused"), { getByIdResult: null });
  try {
    const daytona = new Daytona({ apiKey: "daytona-key" });
    await assert.rejects(() => daytona.get("missing"), /Sandbox missing not found/);
  } finally {
    fake.cleanup();
  }
}

async function testE2BSurface(): Promise<void> {
  const box = new FakeSandbox("e2b-box");
  const fake = installFakeCompute(box);
  try {
    const sandbox = await E2BSandbox.create("catalog-template", { timeoutMs: 123 });
    assertArkerFirst(fake.captured(), "e2b");
    assert.deepEqual(fake.createCalls[0], { templateId: "catalog-template", timeout: 123 });
    assert.equal(sandbox.sandboxId, "e2b-box");
    // Like E2B, no timeout means 300 seconds.
    await E2BSandbox.create();
    assert.deepEqual(fake.createCalls[1], { timeout: 300_000 });

    const command = await sandbox.commands.run("printf e2b");
    assert.deepEqual(command, {
      stdout: "stdout:printf e2b",
      stderr: "stderr:printf e2b",
      exitCode: 7,
    });

    assert.equal(await sandbox.files.read("/tmp/a"), "read:/tmp/a");
    await sandbox.files.write("/tmp/a", "content");
    await sandbox.files.makeDir("/tmp/dir");
    assert.deepEqual(await sandbox.files.list("/tmp"), [{ name: "/tmp", type: "file", size: 1 }]);
    assert.equal(await sandbox.files.exists("/tmp/a"), true);
    await sandbox.files.remove("/tmp/a");
    await sandbox.kill();
    assert.equal(box.destroyed, true);

    assert.throws(
      () => (sandbox.files as any).rename,
      /not supported by the Arker compatibility layer for e2b/,
    );
    await assert.rejects(
      () => E2BSandbox.create({ template: "bad" } as any),
      /only supports create\(\) or create\(templateId/,
    );
    await assert.rejects(
      () => E2BSandbox.create("template", { envVars: { A: "B" } } as any),
      /unsupported option\(s\) 'envVars'/,
    );
  } finally {
    fake.cleanup();
  }
}

async function testModalSurface(): Promise<void> {
  const box = new FakeSandbox("modal-box");
  const fake = installFakeCompute(box);
  try {
    const client = new ModalClient({ tokenId: "modal-token-id", tokenSecret: "modal-token-secret" });
    const sandbox = await client.sandboxes.create();
    assertArkerFirst(fake.captured(), "modal");
    assert.equal(sandbox.sandboxId, "modal-box");

    const proc = await sandbox.exec(["sh", "-c", "echo modal"], {
      workdir: "/workspace",
      env: { FOO: "bar" },
      timeoutMs: 456,
    });
    assert.equal(await proc.stdout.readText(), "stdout:echo modal");
    assert.equal(await proc.stderr.readText(), "stderr:echo modal");
    assert.equal(await proc.wait(), 7);
    assert.deepEqual(box.runCalls[0], {
      command: "echo modal",
      options: { cwd: "/workspace", env: { FOO: "bar" }, timeout: 456 },
    });

    await sandbox.exec(["node", "script with space.js", "arg"]);
    assert.equal(box.runCalls[1]!.command, "node 'script with space.js' arg");

    await sandbox.terminate();
    assert.equal(box.destroyed, true);

    await assert.rejects(
      () => client.sandboxes.create("app", "image"),
      /unsupported positional argument\(s\)/,
    );
    await assert.rejects(
      () => sandbox.exec("pwd", { pty: true } as any),
      /unsupported option\(s\) 'pty'/,
    );
    assert.throws(
      () => (client.sandboxes as any).list,
      /not supported by the Arker compatibility layer for modal/,
    );
  } finally {
    fake.cleanup();
  }
}

type FetchCall = {
  url: string;
  method: string;
  body?: string;
};

class FakeFetch {
  readonly calls: FetchCall[] = [];
  private readonly script: Array<{ predicate: (method: string, url: string) => boolean; response: Response }> = [];

  addJson(predicate: (method: string, url: string) => boolean, status: number, body: unknown): void {
    this.script.push({
      predicate,
      response: new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
    });
  }

  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? init.body : undefined;
    this.calls.push({ url, method, body });

    const index = this.script.findIndex((entry) => entry.predicate(method, url));
    assert.notEqual(index, -1, `no scripted response for ${method} ${url}`);
    return this.script.splice(index, 1)[0]!.response;
  };
}

async function testInternalArkerProvider(): Promise<void> {
  const fetch = new FakeFetch();
  fetch.addJson(
    (method, url) => method === "POST" && url === "https://arker.invalid/api/v1/fork",
    200,
    {
      vm_id: "vm_created",
      owner_org_id: "owner",
      created_at: "2026-01-01T00:00:00Z",
      public: false,
      state: "idle",
      sessions: [],
      tunnels: [],
    },
  );
  fetch.addJson(
    (method, url) => method === "GET" && url === "https://arker.invalid/api/v1/vms/missing",
    404,
    { code: "not_found", message: "missing" },
  );
  fetch.addJson(
    (method, url) => method === "POST" && url === "https://arker.invalid/api/v1/vms/vm_created/runs",
    200,
    {
      state: "completed",
      stdout: "",
      stdout_encoding: "utf-8",
      stderr: "",
      stderr_encoding: "utf-8",
      exit_code: 0,
    },
  );

  const provider = createArkerComputeProvider({
    apiKey: "ark-key",
    baseUrl: "https://arker.invalid/api",
    fetch: fetch.fetch,
    retry: false,
  });

  await assert.rejects(
    () => provider.sandbox.create({ templateId: "catalog-template", envs: { A: "B" } }),
    /cannot apply create option\(s\): envs/,
  );
  assert.equal(fetch.calls.length, 0);

  const sandbox = await provider.sandbox.create({ templateId: "catalog-template", name: "created", timeout: 60_500 });
  assert.equal(provider.name, "arker");
  assert.equal(sandbox.sandboxId, "vm_created");
  assert.deepEqual(JSON.parse(fetch.calls[0]!.body!), {
    source_vm_name: "catalog-template",
    name: "created",
    policies: { rules: { "sandbox-timeout": { type: "schedule", after_created: 61, action: "delete" } } },
  });

  const missing = await provider.sandbox.getById("missing");
  assert.equal(missing, null);

  await sandbox.runCommand("sleep 1", { timeout: 1_500 });
  const runBody = JSON.parse(fetch.calls[2]!.body!) as Record<string, unknown>;
  assert.equal(runBody.timeout, 2);

  fetch.addJson((method, url) => method === "POST" && url.endsWith("/vm_created/runs"), 200, {
    state: "completed", stdout: ">>> ", stdout_encoding: "utf-8", stderr: "", stderr_encoding: "utf-8", exit_code: null,
  });
  const atPrompt = await sandbox.runCommand("python3");
  assert.deepEqual([atPrompt.stdout, atPrompt.exitCode], [">>> ", -1]);
}

async function testInternalArkerProviderDefaultsToAwsUsEast1(): Promise<void> {
  const names = ["ARKER_BASE_URL", "ARKER_PROVIDER", "ARKER_REGION"] as const;
  const previous = names.map((name) => process.env[name]);
  for (const name of names) delete process.env[name];
  const fetch = new FakeFetch();
  fetch.addJson((method, url) => method === "POST" && url === "https://aws-us-east-1.arker.ai/api/v1/fork", 200, {
    vm_id: "vm_placed",
    owner_org_id: "owner",
    created_at: "2026-01-01T00:00:00Z",
    public: false,
    state: "idle",
    sessions: [],
    tunnels: [],
  });
  const provider = createArkerComputeProvider({ apiKey: "ark-key", retry: false, fetch: fetch.fetch });

  try {
    await provider.sandbox.create({ templateId: "ubuntu-small" });
    assert.equal(fetch.calls[0]!.url, "https://aws-us-east-1.arker.ai/api/v1/fork");
  } finally {
    names.forEach((name, index) => {
      if (previous[index] === undefined) delete process.env[name];
      else process.env[name] = previous[index];
    });
  }
}

async function testInternalArkerProviderDefaultsToUbuntuSmall(): Promise<void> {
  const previousSource = process.env.ARKER_SOURCE;
  const previousSourceVm = process.env.ARKER_SOURCE_VM;
  delete process.env.ARKER_SOURCE;
  delete process.env.ARKER_SOURCE_VM;
  const fetch = new FakeFetch();
  fetch.addJson((method, url) => method === "POST" && url === "https://arker.invalid/api/v1/fork", 200, {
    vm_id: "vm_default",
    owner_org_id: "owner",
    created_at: "2026-01-01T00:00:00Z",
    public: false,
    state: "idle",
    sessions: [],
    tunnels: [],
  });
  const provider = createArkerComputeProvider({
    apiKey: "ark-key",
    baseUrl: "https://arker.invalid/api",
    retry: false,
    fetch: fetch.fetch,
  });

  try {
    await provider.sandbox.create();
    assert.equal(JSON.parse(fetch.calls[0]!.body!).source_vm_name, "ubuntu-small");
  } finally {
    if (previousSource === undefined) delete process.env.ARKER_SOURCE;
    else process.env.ARKER_SOURCE = previousSource;
    if (previousSourceVm === undefined) delete process.env.ARKER_SOURCE_VM;
    else process.env.ARKER_SOURCE_VM = previousSourceVm;
  }
}

await testDaytonaSurface();
await testDaytonaGetNotFound();
await testE2BSurface();
await testModalSurface();
await testInternalArkerProvider();
await testProviderRunsInEachComputesdk();
await testInternalArkerProviderDefaultsToUbuntuSmall();
await testInternalArkerProviderDefaultsToAwsUsEast1();

console.log("PASS compat");
