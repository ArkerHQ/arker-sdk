import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";

import { createFacadeHandler } from "./handler.js";
import type { FacadeServer, ListenFacadeOptions } from "./types.js";

const MAX_REQUEST_BODY_BYTES = 1_048_576;
const REQUEST_ORIGIN = "http://localhost";

class RequestBodyTooLargeError extends Error {}

export async function listenFacade(options: ListenFacadeOptions): Promise<FacadeServer> {
  const hostname = options.hostname ?? "127.0.0.1";
  const handle = createFacadeHandler(options);
  const activeRequests = new Map<Socket, number>();
  let destroyIdleSockets = false;
  const server = createServer(async (incoming, outgoing) => {
    const socket = incoming.socket;
    trackRequest(socket, outgoing, activeRequests, () => destroyIdleSockets);
    try {
      const response = await handle(await toRequest(incoming));
      await writeResponse(outgoing, response);
    } catch (error) {
      if (outgoing.headersSent) {
        outgoing.destroy(error instanceof Error ? error : undefined);
        return;
      }
      const tooLarge = error instanceof RequestBodyTooLargeError;
      outgoing.statusCode = tooLarge ? 413 : 500;
      outgoing.setHeader("content-type", "application/json");
      if (tooLarge) outgoing.setHeader("connection", "close");
      outgoing.end(JSON.stringify({
        error: tooLarge ? "request_too_large" : "internal_error",
        message: tooLarge ? error.message : "Facade request failed",
      }), () => {
        if (tooLarge && !socket.destroyed) socket.destroy();
      });
    }
  });
  server.on("connection", (socket) => {
    activeRequests.set(socket, 0);
    socket.once("close", () => activeRequests.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, hostname, resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Facade listener did not expose a TCP address");

  return {
    url: formatFacadeUrl(hostname, address.port),
    close: () => new Promise<void>((resolve, reject) => {
      const nativeCloseIdleConnections = typeof server.closeIdleConnections === "function"
        ? server.closeIdleConnections.bind(server)
        : undefined;
      destroyIdleSockets = nativeCloseIdleConnections === undefined;
      server.close((error) => error ? reject(error) : resolve());
      closeIdleSockets(nativeCloseIdleConnections, activeRequests);
    }),
  };
}

export function formatFacadeUrl(hostname: string, port: number): string {
  const urlHostname = hostname.includes(":") ? `[${hostname}]` : hostname;
  return `http://${urlHostname}:${port}`;
}

function trackRequest(
  socket: Socket,
  outgoing: ServerResponse,
  activeRequests: Map<Socket, number>,
  shouldDestroyWhenIdle: () => boolean,
): void {
  activeRequests.set(socket, (activeRequests.get(socket) ?? 0) + 1);
  let completed = false;
  const complete = () => {
    if (completed) return;
    completed = true;
    const remaining = Math.max(0, (activeRequests.get(socket) ?? 1) - 1);
    activeRequests.set(socket, remaining);
    if (remaining === 0 && shouldDestroyWhenIdle()) socket.destroy();
  };
  outgoing.once("finish", complete);
  outgoing.once("close", complete);
}

export function closeIdleSockets(
  nativeCloseIdleConnections: (() => void) | undefined,
  activeRequests: Map<Socket, number>,
): void {
  if (nativeCloseIdleConnections) {
    nativeCloseIdleConnections();
    return;
  }
  for (const [socket, requests] of activeRequests) {
    if (requests === 0) socket.destroy();
  }
}

async function toRequest(incoming: IncomingMessage): Promise<Request> {
  const declaredSize = Number(incoming.headers["content-length"]);
  if (Number.isFinite(declaredSize) && declaredSize > MAX_REQUEST_BODY_BYTES) {
    incoming.pause();
    throw new RequestBodyTooLargeError(`Request bodies are limited to ${MAX_REQUEST_BODY_BYTES} bytes`);
  }
  const bodyBytes = await readRequestBody(incoming);
  const method = incoming.method ?? "GET";
  const body = method === "GET" || method === "HEAD" ? undefined : bodyBytes;
  const requestTarget = incoming.url?.startsWith("/") ? incoming.url : "/";
  return new Request(`${REQUEST_ORIGIN}${requestTarget}`, {
    method,
    headers: incoming.headers as HeadersInit,
    body,
  });
}

function readRequestBody(incoming: IncomingMessage): Promise<Buffer<ArrayBuffer>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;

    const cleanup = () => {
      incoming.off("data", onData);
      incoming.off("end", onEnd);
      incoming.off("error", onError);
      incoming.off("aborted", onAborted);
    };
    const onData = (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.byteLength;
      if (size > MAX_REQUEST_BODY_BYTES) {
        incoming.pause();
        incoming.off("data", onData);
        incoming.off("end", onEnd);
        reject(new RequestBodyTooLargeError(`Request bodies are limited to ${MAX_REQUEST_BODY_BYTES} bytes`));
        return;
      }
      chunks.push(bytes);
    };
    const onEnd = () => {
      cleanup();
      resolve(Buffer.concat(chunks, size));
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onAborted = () => {
      cleanup();
      reject(new Error("Request body was aborted"));
    };

    incoming.on("data", onData);
    incoming.once("end", onEnd);
    incoming.once("error", onError);
    incoming.once("aborted", onAborted);
  });
}

async function writeResponse(outgoing: ServerResponse, response: Response): Promise<void> {
  outgoing.statusCode = response.status;
  response.headers.forEach((value, key) => outgoing.setHeader(key, value));
  if (!response.body) {
    outgoing.end();
    return;
  }

  const reader = response.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!outgoing.write(Buffer.from(value))) {
      await new Promise<void>((resolve) => outgoing.once("drain", resolve));
    }
  }
  outgoing.end();
}
