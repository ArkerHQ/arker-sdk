import assert from "node:assert/strict";
import { Agent, request } from "node:http";
import { Socket } from "node:net";
import { afterEach, describe, test } from "node:test";

import type {
  CommandResult,
  FileEntry,
  RunCommandOptions,
  SandboxInfo,
  SandboxInterface,
} from "computesdk";

import {
  PROVIDER_CAPABILITIES,
  createArkerFacadeHandler,
  createFacadeHandler,
  listenArkerFacade,
  listenFacade,
  type FacadeServer,
  type SandboxManager,
} from "../src/facades/index.js";
import { closeIdleSockets, formatFacadeUrl } from "../src/facades/server.js";

class FakeSandbox implements SandboxInterface {
  readonly provider = "arker";
  readonly runCalls: Array<{ command: string; options?: RunCommandOptions }> = [];
  getInfoCalls = 0;
  runError?: Error;

  constructor(readonly sandboxId: string) {}

  async runCommand(command: string, options?: RunCommandOptions): Promise<CommandResult> {
    this.runCalls.push({ command, options });
    if (this.runError) throw this.runError;
    return { stdout: "hello\n", stderr: "warning\n", exitCode: 3, durationMs: 4 };
  }

  async getInfo(): Promise<SandboxInfo> {
    this.getInfoCalls += 1;
    return {
      id: this.sandboxId,
      provider: this.provider,
      status: "running",
      createdAt: new Date("2026-01-02T03:04:05.000Z"),
      timeout: 300_000,
      metadata: { name: "facade-test" },
    };
  }

  async getUrl(): Promise<string> {
    return "https://example.invalid";
  }

  async destroy(): Promise<void> {}

  readonly filesystem = {
    readFile: async (): Promise<string> => "",
    writeFile: async (): Promise<void> => {},
    readdir: async (): Promise<FileEntry[]> => [],
    mkdir: async (): Promise<void> => {},
    exists: async (): Promise<boolean> => false,
    remove: async (): Promise<void> => {},
  };
}

class FakeManager implements SandboxManager {
  readonly createCalls: unknown[] = [];
  readonly getCalls: string[] = [];
  readonly listCalls: number[] = [];
  readonly destroyCalls: string[] = [];
  readonly sandboxes = new Map<string, FakeSandbox>();
  returnedSandbox?: SandboxInterface | null;

  async create(options?: unknown): Promise<SandboxInterface> {
    this.createCalls.push(options);
    return new FakeSandbox("created-vm");
  }

  async getById(id: string): Promise<SandboxInterface | null> {
    this.getCalls.push(id);
    return this.returnedSandbox === undefined ? this.sandboxes.get(id) ?? null : this.returnedSandbox;
  }

  async list(): Promise<SandboxInterface[]> {
    this.listCalls.push(1);
    return [...this.sandboxes.values()];
  }

  async destroy(id: string): Promise<void> {
    this.destroyCalls.push(id);
    this.sandboxes.delete(id);
  }
}

const servers: FacadeServer[] = [];
const trustedAuthorization = { trusted: true as const };

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe("provider capability schema", () => {
  test("declares only truthful provider routes as implemented", () => {
    assert.deepEqual(Object.keys(PROVIDER_CAPABILITIES).sort(), ["blaxel", "daytona", "e2b", "modal"]);
    assert.ok(PROVIDER_CAPABILITIES.modal.routes.every((route) => route.support === "unsupported"));
    for (const capability of Object.values(PROVIDER_CAPABILITIES)) {
      assert.equal(capability.routes.find((route) => route.operation === "list")?.support, "unsupported");
    }
    assert.deepEqual(
      PROVIDER_CAPABILITIES.daytona.routes.filter((route) => route.support === "implemented").map((route) => route.operation),
      ["run"],
    );
    assert.ok(PROVIDER_CAPABILITIES.blaxel.routes.every((route) => route.support === "unsupported"));
    assert.deepEqual(
      PROVIDER_CAPABILITIES.e2b.routes.filter((route) => route.support === "implemented").map((route) => route.operation),
      ["destroy"],
    );
  });

  test("requires a valid authorization boundary at runtime", async () => {
    const manager = new FakeManager();
    const missing = createFacadeHandler({ provider: "daytona", manager });
    const malformed = createFacadeHandler({
      provider: "daytona",
      manager,
      authorization: {} as { trusted: true },
    });

    assert.equal((await missing(new Request("http://facade.test/sandbox/vm", { method: "DELETE" }))).status, 403);
    assert.equal((await malformed(new Request("http://facade.test/sandbox/vm", { method: "DELETE" }))).status, 403);
    assert.equal(manager.getCalls.length, 0);
  });

  test("gives authorization a clone so reading the body does not alter dispatch", async () => {
    const manager = new FakeManager();
    const sandbox = new FakeSandbox("owned-vm");
    manager.sandboxes.set(sandbox.sandboxId, sandbox);
    const bodies: unknown[] = [];
    const handle = createFacadeHandler({
      provider: "daytona",
      manager,
      authorization: {
        authorize: async ({ request }) => {
          bodies.push(await request.json());
          return true;
        },
      },
    });
    const body = { command: "pwd", cwd: "/workspace" };

    const response = await handle(new Request("http://facade.test/toolbox/owned-vm/process/execute", {
      method: "POST",
      body: JSON.stringify(body),
    }));

    assert.equal(response.status, 200);
    assert.deepEqual(bodies, [body]);
    assert.deepEqual(manager.getCalls, ["owned-vm"]);
    assert.equal(sandbox.runCalls[0]?.command, "pwd");
  });

  test("authorizes once before lookup and rejects lookup identity changes", async () => {
    const manager = new FakeManager();
    const other = new FakeSandbox("other-vm");
    manager.returnedSandbox = other;
    const seen: Array<string | undefined> = [];
    const handle = createFacadeHandler({
      provider: "daytona",
      manager,
      authorization: { authorize: ({ sandboxId }) => { seen.push(sandboxId); return true; } },
    });

    const response = await handle(new Request("http://facade.test/toolbox/requested-vm/process/execute", {
      method: "POST",
      body: JSON.stringify({ command: "true" }),
    }));

    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: "provider_error", message: "The provider operation failed" });
    assert.deepEqual(seen, ["requested-vm"]);
    assert.deepEqual(manager.getCalls, ["requested-vm"]);
    assert.equal(other.getInfoCalls, 0);
    assert.equal(other.runCalls.length, 0);
  });

  test("requires an authorization callback to return exactly true", async () => {
    const manager = new FakeManager();
    manager.sandboxes.set("vm-1", new FakeSandbox("vm-1"));
    const handle = createFacadeHandler({
      provider: "daytona",
      manager,
      authorization: { authorize: (() => "truthy") as never },
    });

    const response = await handle(new Request("http://facade.test/toolbox/vm-1/process/execute", {
      method: "POST",
      body: JSON.stringify({ command: "true" }),
    }));

    assert.equal(response.status, 403);
    assert.equal(manager.getCalls.length, 0);
  });
});

describe("fail-closed provider surfaces", () => {
  test("returns 501 for every list route without reading organization inventory", async () => {
    for (const provider of ["e2b", "daytona", "blaxel"] as const) {
      const manager = new FakeManager();
      const path = provider === "e2b" ? "/v2/sandboxes" : provider === "daytona" ? "/sandbox" : "/sandboxes";
      const handle = createFacadeHandler({ provider, manager, authorization: trustedAuthorization });
      const response = await handle(new Request(`http://facade.test${path}?cursor=attacker-controlled`));
      assert.equal(response.status, 501, provider);
      assert.equal(manager.listCalls.length, 0, provider);
    }
  });

  test("refuses unrepresentable create, inspect, and delete DTOs before manager side effects", async () => {
    for (const provider of ["daytona", "blaxel"] as const) {
      const manager = new FakeManager();
      const root = provider === "daytona" ? "/sandbox" : "/sandboxes";
      const handle = createFacadeHandler({ provider, manager, authorization: trustedAuthorization });
      const create = await handle(new Request(`http://facade.test${root}`, {
        method: "POST",
        body: JSON.stringify(provider === "daytona" ? { buildInfo: { dockerfileContent: "FROM ubuntu" } } : {}),
      }));
      const inspect = await handle(new Request(`http://facade.test${root}/vm-1`));
      const destroy = await handle(new Request(`http://facade.test${root}/vm-1`, { method: "DELETE" }));
      assert.equal(create.status, 501, provider);
      assert.equal(inspect.status, 501, provider);
      assert.equal(destroy.status, 501, provider);
      assert.equal(manager.createCalls.length, 0, provider);
      assert.equal(manager.getCalls.length, 0, provider);
      assert.equal(manager.destroyCalls.length, 0, provider);
    }
  });

  test("uses a canonical authorization URL instead of the Host header", async () => {
    const manager = new FakeManager();
    manager.sandboxes.set("vm-1", new FakeSandbox("vm-1"));
    const authorizationUrls: string[] = [];
    const server = await listenFacade({
      provider: "daytona",
      manager,
      authorization: { authorize: ({ request }) => { authorizationUrls.push(request.url); return true; } },
    });
    servers.push(server);

    const response = await fetch(`${server.url}/toolbox/vm-1/process/execute`, {
      method: "POST",
      headers: { host: "hostile.example" },
      body: JSON.stringify({ command: "true" }),
    });

    assert.equal(response.status, 200);
    assert.deepEqual(authorizationUrls, ["http://localhost/toolbox/vm-1/process/execute"]);
  });

  test("sanitizes backend errors while preserving a valid status", async () => {
    const manager = new FakeManager();
    const sandbox = new FakeSandbox("vm-1");
    sandbox.runError = Object.assign(new Error("secret backend detail"), { status: 503 });
    manager.sandboxes.set(sandbox.sandboxId, sandbox);
    const handle = createFacadeHandler({ provider: "daytona", manager, authorization: trustedAuthorization });

    const response = await handle(new Request("http://facade.test/toolbox/vm-1/process/execute", {
      method: "POST",
      body: JSON.stringify({ command: "true" }),
    }));

    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "provider_error", message: "The provider operation failed" });
  });

  test("sanitizes backend syntax errors as provider failures", async () => {
    const manager = new FakeManager();
    const sandbox = new FakeSandbox("vm-1");
    sandbox.runError = new SyntaxError("secret backend detail");
    manager.sandboxes.set(sandbox.sandboxId, sandbox);
    const handle = createFacadeHandler({ provider: "daytona", manager, authorization: trustedAuthorization });

    const response = await handle(new Request("http://facade.test/toolbox/vm-1/process/execute", {
      method: "POST",
      body: JSON.stringify({ command: "true" }),
    }));
    const body = await response.text();

    assert.equal(response.status, 502);
    assert.deepEqual(JSON.parse(body), { error: "provider_error", message: "The provider operation failed" });
    assert.doesNotMatch(body, /secret backend detail/);
  });

  test("maps malformed JSON to a stable 400 before manager access", async () => {
    const manager = new FakeManager();
    const handle = createFacadeHandler({ provider: "daytona", manager, authorization: trustedAuthorization });

    const response = await handle(new Request("http://facade.test/toolbox/vm-1/process/execute", {
      method: "POST",
      body: "{not-json",
    }));

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: "invalid_request",
      message: "Request body must contain valid JSON",
    });
    assert.equal(manager.getCalls.length, 0);
  });

  test("maps malformed percent encoding to 400 before manager access", async () => {
    const manager = new FakeManager();
    const handle = createFacadeHandler({ provider: "daytona", manager, authorization: trustedAuthorization });

    const response = await handle(new Request("http://facade.test/toolbox/%ZZ/process/execute", {
      method: "POST",
      body: JSON.stringify({ command: "true" }),
    }));

    assert.equal(response.status, 400);
    assert.match(await response.text(), /Malformed path encoding/);
    assert.equal(manager.getCalls.length, 0);
  });
});

describe("implemented lifecycle and command routes", () => {
  test("formats IPv6 literals as valid URL authorities", () => {
    assert.equal(formatFacadeUrl("::1", 4321), "http://[::1]:4321");
  });

  test("uses tracked sockets when the native idle closer is unavailable", () => {
    const idle = new Socket();
    const active = new Socket();
    try {
      closeIdleSockets(undefined, new Map([[idle, 0], [active, 1]]));
      assert.equal(idle.destroyed, true);
      assert.equal(active.destroyed, false);
    } finally {
      active.destroy();
    }
  });

  test("closes idle keep-alive connections", { timeout: 2_000 }, async () => {
    const manager = new FakeManager();
    const server = await listenFacade({ provider: "daytona", manager, authorization: trustedAuthorization });
    const agent = new Agent({ keepAlive: true });
    let socket: Socket | undefined;

    try {
      await new Promise<void>((resolve, reject) => {
        const outgoing = request(server.url, { agent }, (incoming) => {
          incoming.resume();
          incoming.once("end", resolve);
        });
        outgoing.once("socket", (connectedSocket) => { socket = connectedSocket; });
        outgoing.once("error", reject);
        outgoing.end();
      });

      assert.ok(socket);
      assert.equal(socket.destroyed, false);
      await server.close();
    } finally {
      agent.destroy();
    }
  });

  test("serves a bracketed IPv6 URL when IPv6 loopback is available", async (context) => {
    const manager = new FakeManager();
    let server: FacadeServer;
    try {
      server = await listenFacade({
        provider: "daytona",
        manager,
        authorization: trustedAuthorization,
        hostname: "::1",
      });
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      if (code === "EAFNOSUPPORT" || code === "EADDRNOTAVAIL") {
        if (!("bun" in process.versions)) context.skip("IPv6 loopback is unavailable");
        return;
      }
      throw error;
    }

    try {
      assert.match(server.url, /^http:\/\/\[::1\]:\d+$/);
      assert.equal((await fetch(server.url)).status, 404);
    } finally {
      await server.close();
    }
  });

  test("translates the E2B delete response", async () => {
    const manager = new FakeManager();
    manager.sandboxes.set("vm-1", new FakeSandbox("vm-1"));
    const handle = createFacadeHandler({ provider: "e2b", manager, authorization: trustedAuthorization });
    const response = await handle(new Request("http://facade.test/sandboxes/vm-1", { method: "DELETE" }));
    assert.equal(response.status, 204);
    assert.equal(await response.text(), "");
    assert.deepEqual(manager.destroyCalls, ["vm-1"]);
  });

  test("translates the bounded Daytona command payload and response", async () => {
    const manager = new FakeManager();
    const sandbox = new FakeSandbox("vm-1");
    manager.sandboxes.set(sandbox.sandboxId, sandbox);
    const handle = createFacadeHandler({ provider: "daytona", manager, authorization: trustedAuthorization });

    const response = await handle(new Request("http://facade.test/toolbox/vm-1/process/execute", {
      method: "POST",
      body: JSON.stringify({ command: "pwd", cwd: "/workspace", envs: { MODE: "test" }, timeout: 7 }),
    }));

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      exitCode: 3,
      result: "hello\n",
    });
    assert.deepEqual(sandbox.runCalls, [{
      command: "pwd",
      options: { cwd: "/workspace", env: { MODE: "test" }, timeout: 7_000 },
    }]);
  });

  test("defaults Daytona commands to ten seconds and validates millisecond boundaries", async () => {
    const manager = new FakeManager();
    const sandbox = new FakeSandbox("vm-1");
    manager.sandboxes.set(sandbox.sandboxId, sandbox);
    const handle = createFacadeHandler({ provider: "daytona", manager, authorization: trustedAuthorization });
    const path = "http://facade.test/toolbox/vm-1/process/execute";

    assert.equal((await handle(new Request(path, {
      method: "POST",
      body: JSON.stringify({ command: "true" }),
    }))).status, 200);
    assert.equal(sandbox.runCalls[0]?.options?.timeout, 10_000);

    const largestSafeSeconds = Math.floor(Number.MAX_SAFE_INTEGER / 1_000);
    assert.equal((await handle(new Request(path, {
      method: "POST",
      body: JSON.stringify({ command: "true", timeout: largestSafeSeconds }),
    }))).status, 200);
    assert.equal(sandbox.runCalls[1]?.options?.timeout, largestSafeSeconds * 1_000);

    const getCallsBeforeInvalidTimeout = manager.getCalls.length;
    const response = await handle(new Request(path, {
      method: "POST",
      body: JSON.stringify({ command: "true", timeout: largestSafeSeconds + 1 }),
    }));
    assert.equal(response.status, 400);
    assert.match(await response.text(), /represented safely/);
    assert.equal(manager.getCalls.length, getCallsBeforeInvalidTimeout);

    const overflowResponse = await handle(new Request(path, {
      method: "POST",
      body: JSON.stringify({ command: "true", timeout: Number.MAX_VALUE }),
    }));
    assert.equal(overflowResponse.status, 400);
    assert.match(await overflowResponse.text(), /represented safely/);
    assert.equal(manager.getCalls.length, getCallsBeforeInvalidTimeout);
  });

  test("rejects unsafe environment names before manager access", async () => {
    const manager = new FakeManager();
    manager.sandboxes.set("vm-1", new FakeSandbox("vm-1"));
    const handle = createFacadeHandler({ provider: "daytona", manager, authorization: trustedAuthorization });

    const response = await handle(new Request("http://facade.test/toolbox/vm-1/process/execute", {
      method: "POST",
      body: JSON.stringify({ command: "true", envs: { "SAFE; touch /tmp/injected": "value" } }),
    }));

    assert.equal(response.status, 400);
    assert.match(await response.text(), /Invalid environment variable name/);
    assert.equal(manager.getCalls.length, 0);
  });

  test("runs a Daytona command through a real listener, ComputeSDK, and the Arker provider", async () => {
    const calls: Array<{ method: string; url: string; body: unknown }> = [];
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const payload = method === "GET"
        ? { vm_id: "vm-real", owner_org_id: "org-test", created_at: "2026-01-02T03:04:05.000Z", state: "idle", sessions: [] }
        : {
            run_id: "run-real",
            state: "completed",
            stdout: "real output\n",
            stdout_encoding: "utf8",
            stderr: "",
            stderr_encoding: "utf8",
            exit_code: 0,
          };
      return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
    };
    const server = await listenArkerFacade({
      provider: "daytona",
      authorization: trustedAuthorization,
      arker: { apiKey: "test-key", baseUrl: "https://backend.invalid/api/", fetch: fetchImpl, retry: false },
    });
    servers.push(server);

    const response = await fetch(`${server.url}/toolbox/vm-real/process/execute`, {
      method: "POST",
      body: JSON.stringify({ command: "printf real" }),
    });

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { exitCode: 0, result: "real output\n" });
    assert.deepEqual(calls.map(({ method, url }) => ({ method, url })), [
      { method: "GET", url: "https://backend.invalid/api/v1/vms/vm-real" },
      { method: "POST", url: "https://backend.invalid/api/v1/vms/vm-real/runs" },
    ]);
  });

  test("rejects oversized request bodies before command dispatch", async () => {
    const manager = new FakeManager();
    const sandbox = new FakeSandbox("vm-1");
    manager.sandboxes.set(sandbox.sandboxId, sandbox);
    const server = await listenFacade({ provider: "daytona", manager, authorization: trustedAuthorization });
    servers.push(server);

    const response = await fetch(`${server.url}/toolbox/vm-1/process/execute`, {
      method: "POST",
      body: "x".repeat(1_048_577),
    });

    assert.equal(response.status, 413);
    assert.equal(sandbox.runCalls.length, 0);
  });
});

describe("unsupported protocols", () => {
  test("returns 501 without dispatching RPC, PTY, or Blaxel process requests", async () => {
    const manager = new FakeManager();
    manager.sandboxes.set("vm-1", new FakeSandbox("vm-1"));
    const e2b = createFacadeHandler({ provider: "e2b", manager, authorization: trustedAuthorization });
    const modal = createFacadeHandler({ provider: "modal", manager, authorization: trustedAuthorization });
    const blaxel = createFacadeHandler({ provider: "blaxel", manager, authorization: trustedAuthorization });

    assert.equal((await e2b(new Request("http://facade.test/process.Process/Start", { method: "POST" }))).status, 501);
    assert.equal((await e2b(new Request("http://facade.test/pty"))).status, 501);
    assert.equal((await modal(new Request("http://facade.test/modal.client.ModalClient/SandboxCreate", { method: "POST" }))).status, 501);
    assert.equal((await blaxel(new Request("http://facade.test/blaxel/vm-1/process", {
      method: "POST",
      headers: { accept: "text/event-stream" },
      body: JSON.stringify({ command: "true" }),
    }))).status, 501);
    assert.equal(manager.getCalls.length, 0);
  });
});
