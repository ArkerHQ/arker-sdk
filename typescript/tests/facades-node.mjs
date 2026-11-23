import assert from "node:assert/strict";
import { once } from "node:events";
import { Agent, request } from "node:http";
import { connect } from "node:net";

import { listenFacade } from "../dist/facades/index.js";

const manager = {
  async create() { throw new Error("unexpected create"); },
  async getById() { return null; },
  async list() { return []; },
  async destroy() { throw new Error("unexpected destroy"); },
};
const options = { provider: "daytona", manager, authorization: { trusted: true } };

await testOversizedContentLengthClosesConnection();
await testOversizedChunkedBodyClosesConnectionAndServerSurvives();
await testIdleSocketShutdown();

async function testOversizedContentLengthClosesConnection() {
  const server = await listenFacade(options);
  const { hostname, port } = new URL(server.url);
  const socket = connect({ host: hostname, port: Number(port) });
  socket.setTimeout(2_000, () => socket.destroy(new Error("oversized request connection remained open")));
  socket.setEncoding("utf8");
  let response = "";
  socket.on("data", (chunk) => { response += chunk; });

  await once(socket, "connect");
  socket.write([
    "POST /toolbox/vm-1/process/execute HTTP/1.1",
    `Host: ${hostname}`,
    "Content-Type: application/json",
    "Content-Length: 1048577",
    "Connection: keep-alive",
    "",
    "",
  ].join("\r\n"));
  await once(socket, "close");

  assert.match(response, /^HTTP\/1\.1 413 Payload Too Large\r\n/);
  assert.match(response, /\r\nconnection: close\r\n/i);
  assert.match(response, /\r\n\r\n\{"error":"request_too_large"/);
  await server.close();
}

async function testOversizedChunkedBodyClosesConnectionAndServerSurvives() {
  const server = await listenFacade(options);
  const { hostname, port } = new URL(server.url);
  const socket = connect({ host: hostname, port: Number(port) });
  socket.setTimeout(2_000, () => socket.destroy(new Error("oversized chunked request connection remained open")));
  socket.setEncoding("utf8");
  let response = "";
  socket.on("data", (chunk) => { response += chunk; });

  await once(socket, "connect");
  socket.write([
    "POST /toolbox/vm-1/process/execute HTTP/1.1",
    `Host: ${hostname}`,
    "Content-Type: application/json",
    "Transfer-Encoding: chunked",
    "Connection: keep-alive",
    "",
    "100001",
    "",
  ].join("\r\n"));
  socket.write(Buffer.alloc(1_048_577, "x"));
  socket.write("\r\n0\r\n\r\n");
  await once(socket, "close");

  assert.match(response, /^HTTP\/1\.1 413 Payload Too Large\r\n/);
  assert.match(response, /\r\nconnection: close\r\n/i);
  assert.match(response, /\r\n\r\n\{"error":"request_too_large"/);
  assert.equal(await requestStatus(server.url), 404);
  await server.close();
}

async function testIdleSocketShutdown() {
  const agent = new Agent({ keepAlive: true });
  let server;
  let serverClosed = false;
  let socket;
  try {
    server = await listenFacade(options);
    await withTimeout(new Promise((resolve, reject) => {
      const outgoing = request(server.url, { agent }, (incoming) => {
        incoming.resume();
        incoming.once("end", resolve);
      });
      outgoing.once("socket", (connectedSocket) => { socket = connectedSocket; });
      outgoing.once("error", reject);
      outgoing.end();
    }), "keep-alive response did not finish");

    assert.ok(socket);
    assert.equal(socket.destroyed, false);
    const socketClosed = once(socket, "close");
    await withTimeout(server.close(), "facade server did not close");
    serverClosed = true;
    await withTimeout(socketClosed, "idle socket remained open");
    assert.equal(socket.destroyed, true);
  } finally {
    agent.destroy();
    if (server && !serverClosed) await server.close();
  }
}

async function withTimeout(promise, message) {
  let timeout;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error(message)), 2_000);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

async function requestStatus(url) {
  return await withTimeout(new Promise((resolve, reject) => {
    const outgoing = request(url, (incoming) => {
      incoming.resume();
      incoming.once("end", () => resolve(incoming.statusCode));
    });
    outgoing.once("error", reject);
    outgoing.end();
  }), "facade server did not accept a request after rejecting a chunked body");
}
