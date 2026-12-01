import assert from "node:assert/strict";
import { createServer } from "node:http";
import { afterEach, test } from "node:test";

import { Daytona } from "@daytonaio/sdk";
import { Sandbox as E2BSandbox } from "e2b";

import { listenFacade, type FacadeServer, type SandboxManager } from "../src/facades/index.js";

const servers: FacadeServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

test("e2b 2.35.0 sends the supported delete contract", async () => {
  const requests: Array<{ method: string; path: string; body: string }> = [];
  const destroyCalls: string[] = [];
  const sandbox = { sandboxId: "e2b-contract" };
  const manager = {
    async getById(id: string) {
      return id === sandbox.sandboxId ? sandbox : null;
    },
    async destroy(id: string) {
      destroyCalls.push(id);
    },
  } as SandboxManager;
  const server = await listenFacade({
    provider: "e2b",
    manager,
    authorization: {
      authorize: async ({ request }) => {
        requests.push({
          method: request.method,
          path: new URL(request.url).pathname,
          body: await request.text(),
        });
        return true;
      },
    },
  });
  servers.push(server);

  const previousApiUrl = process.env.E2B_API_URL;
  process.env.E2B_API_URL = server.url;
  try {
    const killed = await E2BSandbox.kill(sandbox.sandboxId, {
      apiKey: "contract-test-key",
      validateApiKey: false,
    });

    assert.equal(killed, true);
  } finally {
    if (previousApiUrl === undefined) delete process.env.E2B_API_URL;
    else process.env.E2B_API_URL = previousApiUrl;
  }

  assert.deepEqual(requests, [{
    method: "DELETE",
    path: "/sandboxes/e2b-contract",
    body: "",
  }]);
  assert.deepEqual(destroyCalls, [sandbox.sandboxId]);
});

test("@daytonaio/sdk 0.192.0 sends and consumes the synchronous execute contract", async () => {
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  const runCalls: Array<{ command: string; options: unknown }> = [];
  const sandbox = {
    sandboxId: "daytona-contract",
    async runCommand(command: string, options: unknown) {
      runCalls.push({ command, options });
      return { stdout: "contract output\n", stderr: "", exitCode: 7, durationMs: 1 };
    },
  };
  const manager = {
    async getById(id: string) {
      return id === sandbox.sandboxId ? sandbox : null;
    },
  } as SandboxManager;
  const facade = await listenFacade({
    provider: "daytona",
    manager,
    authorization: {
      authorize: async ({ request }) => {
        requests.push({
          method: request.method,
          path: new URL(request.url).pathname,
          body: await request.json(),
        });
        return true;
      },
    },
  });
  servers.push(facade);

  const discovery = await listenJson({
    id: sandbox.sandboxId,
    name: sandbox.sandboxId,
    state: "started",
    target: "contract",
    toolboxProxyUrl: `${facade.url}/toolbox`,
  });
  try {
    const daytona = new Daytona({
      apiKey: "contract-test-key",
      apiUrl: discovery.url,
      target: "contract",
    });
    const clientSandbox = await daytona.get(sandbox.sandboxId);
    const result = await clientSandbox.process.executeCommand(
      "printf contract",
      "/workspace",
      { MODE: "test" },
      13,
    );

    assert.deepEqual(result, {
      exitCode: 7,
      result: "contract output\n",
      artifacts: { stdout: "contract output\n" },
    });
  } finally {
    await discovery.close();
  }

  assert.deepEqual(requests, [{
    method: "POST",
    path: "/toolbox/daytona-contract/process/execute",
    body: {
      command: "printf contract",
      cwd: "/workspace",
      envs: { MODE: "test" },
      timeout: 13,
    },
  }]);
  assert.deepEqual(runCalls, [{
    command: "printf contract",
    options: { cwd: "/workspace", env: { MODE: "test" }, timeout: 13_000 },
  }]);
});

async function listenJson(body: unknown): Promise<{ url: string; close(): Promise<void> }> {
  const server = createServer((request, response) => {
    assert.equal(request.method, "GET");
    assert.equal(request.url, "/sandbox/daytona-contract");
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Contract listener did not expose a TCP address");
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}
