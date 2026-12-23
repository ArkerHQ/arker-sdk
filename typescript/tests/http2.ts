// Exercises the real node:http2 transport (skipped by every other suite, which injects
// a custom fetch and so disables HTTP/2). Drives the SDK against a local h2 server to
// cover the happy path, connection multiplexing, and what happens to a connection once a
// request on it fails.

import assert from "node:assert/strict";
import http2 from "node:http2";
import http from "node:http";
import { type AddressInfo } from "node:net";

import { Arker, ArkerError, type CompletedRunResult } from "../src/index.js";

// A completed-run body shaped like the real API response.
const RUN_BODY = JSON.stringify({
  stdout: "hi\n",
  stdout_encoding: "utf-8",
  stderr: "",
  stderr_encoding: "utf-8",
  exit_code: 0,
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function listen(server: http2.Http2Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
}

// An Arker pointed at a local server with HTTP/2 ENABLED - i.e. no custom fetch, so
// `this.http2` is true and requests go through the node:http2 path under test.
function h2client(port: number): Arker {
  return new Arker({
    apiKey: "ark_live_test",
    baseUrl: `http://127.0.0.1:${port}/api`,
    retry: false,
  });
}

// Track server-side sessions so cleanup can tear them down; otherwise the kept-alive
// client connection keeps server.close() (and the process) from ever finishing.
function trackSessions(server: http2.Http2Server): Set<http2.ServerHttp2Session> {
  const sessions = new Set<http2.ServerHttp2Session>();
  server.on("session", (session) => {
    sessions.add(session);
    session.on("close", () => sessions.delete(session));
  });
  return sessions;
}

async function shutdown(server: http2.Http2Server, sessions: Set<http2.ServerHttp2Session>): Promise<void> {
  for (const session of sessions) session.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

// The server can only report a refused body's size if the client declares it.
// A non-ASCII command makes the byte length differ from the character count.
async function testHttp2DeclaresContentLength(): Promise<void> {
  let declared: string | undefined;
  let received = 0;
  const server = http2.createServer();
  const sessions = trackSessions(server);
  server.on("stream", (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
    declared = headers["content-length"] as string | undefined;
    stream.on("data", (chunk: Buffer) => {
      received += chunk.length;
    });
    stream.on("end", () => {
      stream.respond({ ":status": 200, "content-type": "application/json" });
      stream.end(RUN_BODY);
    });
  });
  const port = await listen(server);
  try {
    await h2client(port).vm("vm_1").run("printf é");
    assert.equal(Number(declared), received);
  } finally {
    await shutdown(server, sessions);
  }
}

async function testHttp2HappyPath(): Promise<void> {
  const received: http2.IncomingHttpHeaders[] = [];
  const server = http2.createServer();
  const sessions = trackSessions(server);
  server.on("stream", (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
    received.push(headers);
    stream.respond({ ":status": 200, "content-type": "application/json" });
    stream.end(RUN_BODY);
  });
  const port = await listen(server);

  const result = await h2client(port).vm("vm_1").run("printf hi", { idempotencyKey: "key-abc" });

  assert.equal((result as CompletedRunResult).exitCode, 0);
  const headers = received[0]!;
  assert.equal(headers[":method"], "POST");
  assert.ok(String(headers[":path"]).endsWith("/v1/vms/vm_1/runs"));
  assert.equal(headers["authorization"], "Bearer ark_live_test");
  // The idempotency key set by run() round-trips over HTTP/2 (field names are
  // lowercase on the wire, so it arrives as "idempotency-key").
  assert.equal(headers["idempotency-key"], "key-abc");

  await shutdown(server, sessions);
}

async function testHttp2MultiplexesConcurrentRequests(): Promise<void> {
  const server = http2.createServer();
  const sessions = trackSessions(server);
  server.on("stream", (stream: http2.ServerHttp2Stream) => {
    stream.respond({ ":status": 200, "content-type": "application/json" });
    stream.end(RUN_BODY);
  });
  const port = await listen(server);

  const arker = h2client(port);
  const warnings: Error[] = [];
  const onWarning = (warning: Error) => {
    if (warning.name === "MaxListenersExceededWarning") warnings.push(warning);
  };
  process.on("warning", onWarning);
  await Promise.all(Array.from({ length: 5 }, () => arker.vm("vm_1").run("printf hi")));
  for (let i = 0; i < 20; i++) await arker.vm("vm_1").run("printf hi");
  await sleep(0);

  process.off("warning", onWarning);
  assert.deepEqual(warnings, [], "reused requests must not leak timeout listeners");
  assert.equal(sessions.size, 1, `expected one multiplexed session, got ${sessions.size}`);

  await shutdown(server, sessions);
}

// Node's default 64 KiB receive window makes a large body arrive one window per round
// trip. The client must grant a large window both per stream and for the session.
async function testHttp2GrantsALargeReceiveWindow(): Promise<void> {
  const granted: { stream?: number; session?: number }[] = [];
  const server = http2.createServer();
  const sessions = trackSessions(server);
  server.on("stream", (stream: http2.ServerHttp2Stream) => {
    granted.push({
      stream: stream.session?.remoteSettings.initialWindowSize,
      session: stream.session?.state.remoteWindowSize,
    });
    stream.respond({ ":status": 200, "content-type": "application/json" });
    stream.end(RUN_BODY);
  });
  const port = await listen(server);

  await h2client(port).vm("vm_1").run("printf hi");

  const window = 16 * 1024 * 1024;
  // Bun keeps its default session window (see the transport).
  const session = process.versions.bun ? granted[0]?.session : window;
  assert.deepEqual(granted, [{ stream: window, session }]);

  await shutdown(server, sessions);
}

// A body larger than the default 64 KiB window must arrive in full on every runtime.
async function testHttp2ReceivesABodyLargerThanTheDefaultWindow(): Promise<void> {
  const stdout = "x".repeat(1024 * 1024);
  const server = http2.createServer();
  const sessions = trackSessions(server);
  server.on("stream", (stream: http2.ServerHttp2Stream) => {
    stream.respond({ ":status": 200, "content-type": "application/json" });
    stream.end(JSON.stringify({ ...JSON.parse(RUN_BODY), stdout }));
  });
  const port = await listen(server);
  try {
    const result = await Promise.race([
      h2client(port).vm("vm_1").run("cat big"),
      sleep(10_000).then(() => assert.fail("a 1 MiB response did not arrive within 10 s")),
    ]);
    assert.equal((result as CompletedRunResult).stdout.length, stdout.length);
  } finally {
    await shutdown(server, sessions);
  }
}

// Parallel uploads share one session. Every one must get its answer, however much
// is waiting to be sent.
async function testHttp2AnswersParallelLargeRequests(): Promise<void> {
  const server = http2.createServer({ maxSessionMemory: 1000 });
  const sessions = trackSessions(server);
  server.on("stream", (stream: http2.ServerHttp2Stream) => {
    stream.resume();
    stream.on("end", () => {
      stream.respond({ ":status": 200, "content-type": "application/json" });
      stream.end(RUN_BODY);
    });
  });
  const port = await listen(server);
  try {
    const vm = h2client(port).vm("vm_1");
    const command = "x".repeat(128 * 1024);
    const results = await Promise.allSettled(Array.from({ length: 200 }, () => vm.run(command)));
    assert.deepEqual(results.map((result) => result.status), Array(200).fill("fulfilled"));
  } finally {
    await shutdown(server, sessions);
  }
}

// A connection can go silent without closing. A retry on it would wait just as long.
async function testAReadRetriesASilentConnectionOverANewOne(): Promise<void> {
  const server = http2.createServer();
  const sessions = trackSessions(server);
  const connections: (http2.Http2Session | undefined)[] = [];
  server.on("stream", (stream: http2.ServerHttp2Stream) => {
    if (!connections.includes(stream.session)) connections.push(stream.session);
    if (stream.session === connections[0]) return;
    stream.respond({ ":status": 200, "content-type": "application/json" });
    stream.end(JSON.stringify({ vm_id: "vm_1" }));
  });
  const port = await listen(server);
  // Shrinks the minutes-long time limit of a request.
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((callback: () => void, ms?: number) =>
    realSetTimeout(callback, ms && ms >= 300_000 ? 50 : ms)) as typeof setTimeout;
  try {
    const arker = new Arker({
      apiKey: "ark_live_test", baseUrl: `http://127.0.0.1:${port}/api`,
      retry: { attempts: 2, baseDelayMs: 1, jitterMs: 0 },
    });
    assert.equal((await arker.getVm("vm_1")).id, "vm_1");
    assert.equal(connections.length, 2);
    for (let i = 0; i < 100 && sessions.size > 1; i++) await sleep(20);
    assert.equal(sessions.size, 1, "the silent connection is closed once nothing runs on it");
  } finally {
    globalThis.setTimeout = realSetTimeout;
    await shutdown(server, sessions);
  }
}

async function testAFailedStreamLeavesTheOthersOnItsConnectionRunning(): Promise<void> {
  const streams: http2.ServerHttp2Stream[] = [];
  const server = http2.createServer();
  const sessions = trackSessions(server);
  const answer = (stream: http2.ServerHttp2Stream) => {
    stream.respond({ ":status": 200, "content-type": "application/json" });
    stream.end(RUN_BODY);
  };
  server.on("stream", (stream: http2.ServerHttp2Stream) => {
    streams.push(stream);
    if (streams.length === 2) stream.close(); // resets this stream only
    if (streams.length === 3) answer(stream);
  });
  const port = await listen(server);
  try {
    const vm = h2client(port).vm("vm_1");
    const running = vm.run("first");
    while (streams.length < 1) await sleep(1);
    await assert.rejects(vm.run("reset"), (error: unknown) => error instanceof ArkerError);
    await vm.run("after the reset");
    assert.equal(sessions.size, 2, "a new request must not reuse the connection");
    answer(streams[0]!);
    assert.equal((await running as CompletedRunResult).exitCode, 0);
  } finally {
    await shutdown(server, sessions);
  }
}

async function testATimeLimitAndACancelStopTheStream(): Promise<void> {
  const resets: Promise<void>[] = [];
  const controller = new AbortController();
  const server = http2.createServer();
  const sessions = trackSessions(server);
  server.on("stream", (stream: http2.ServerHttp2Stream) => {
    stream.on("error", () => {});
    resets.push(new Promise((resolve) => stream.on("close", resolve)));
    if (resets.length === 2) controller.abort();
  });
  const port = await listen(server);
  try {
    const arker = h2client(port);
    for (const [code, options] of [
      ["timeout", { callTimeoutMs: 50 }],
      ["cancelled", { signal: controller.signal }],
    ] as const) {
      await assert.rejects(
        arker.withOptions(options).vm("vm_1").run("sleep 999"),
        (error: unknown) => error instanceof ArkerError && error.code === code && error.status === 0,
      );
    }
    assert.equal(resets.length, 2);
    await Promise.race([Promise.all(resets), sleep(3000).then(() => assert.fail("the server still holds a stream"))]);
  } finally {
    await shutdown(server, sessions);
  }
}

async function testHttp1MutationWorksWithoutAnEarlierRead(): Promise<void> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ deleted: true }));
  });
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
  try {
    assert.deepEqual(await h2client(port).vm("vm_1").delete(), { deleted: true });
    assert.deepEqual(requests, ["DELETE /api/v1/vms/vm_1"]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

await testHttp2HappyPath();
await testHttp2DeclaresContentLength();
await testHttp2MultiplexesConcurrentRequests();
await testHttp2GrantsALargeReceiveWindow();
await testHttp2ReceivesABodyLargerThanTheDefaultWindow();
await testHttp2AnswersParallelLargeRequests();
await testAReadRetriesASilentConnectionOverANewOne();
await testAFailedStreamLeavesTheOthersOnItsConnectionRunning();
await testATimeLimitAndACancelStopTheStream();
await testHttp1MutationWorksWithoutAnEarlierRead();

console.log("PASS http2");
// Real sockets (server sessions) can keep the event loop alive; everything is
// asserted, so exit deterministically.
process.exit(0);
