// Runs tests/request-cases.json, the rule every SDK shares for sending a
// request again, against a local server over HTTP/1.1 and HTTP/2.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import type { AddressInfo, Socket } from 'node:net';
import { Arker, ArkerError } from '../src/index';

type Answer = { status?: number; body?: unknown; text?: string; drop?: boolean; cut_short?: boolean };
type Kind = keyof typeof calls;
const { cases, failed_forks, failed_runs, file_errors } = JSON.parse(
  readFileSync(new URL('../../tests/request-cases.json', import.meta.url), 'utf8'),
) as {
  cases: { name: string; answer: Answer; requests: Record<Kind, number> }[];
  failed_forks: { cases: { name: string; answer: Answer }[] };
  failed_runs: { cases: { name: string; answer: { status: number; body: { error: { code: string; recovery: unknown } } } }[] };
  file_errors: { cases: { name: string; error: unknown; requests: number }[] };
};

const calls = {
  read: (client: Arker) => client.getVm('vm_1'),
  fork: (client: Arker) => client.fork({ source_vm_name: 'base' }),
  run: (client: Arker) => client.vm('vm_1').run('true'),
  run_with_key: (client: Arker) => client.vm('vm_1').run('true', { idempotencyKey: 'run-1' }),
  delete: (client: Arker) => client.vm('vm_1').delete(),
};
const SUCCESS = {
  vm_id: 'vm_1', deleted: true, run_id: 'r', state: 'completed', exit_code: 0,
  stdout: '', stdout_encoding: 'utf-8', stderr: '', stderr_encoding: 'utf-8',
  ok: true, op: 'write', results: [{ complete: true, written: true }],
};

function give(answer: Answer, req: http.IncomingMessage | http2.Http2ServerRequest, res: http.ServerResponse): void {
  const drop = () => { if ('stream' in req) req.stream.session!.destroy(); else req.socket.destroy(); };
  if (answer.drop) return drop();
  if (answer.cut_short) {
    res.writeHead(answer.status!, { 'content-length': '100' });
    res.flushHeaders();
    setTimeout(drop, 20);
    return;
  }
  res.writeHead(answer.status!, { 'content-type': 'application/json' });
  res.end(answer.text ?? JSON.stringify(answer.body));
}

/** Gives `answer` to the first `times` requests and then succeeds; `keys` holds each request's key. */
async function answering(
  protocol: 'HTTP/1.1' | 'HTTP/2', answer: Answer, times: number,
  use: (client: Arker, keys: (string | undefined)[]) => Promise<void>,
): Promise<void> {
  const keys: (string | undefined)[] = [];
  const handle = (req: http.IncomingMessage | http2.Http2ServerRequest, res: unknown) => {
    req.resume();
    keys.push(req.headers['idempotency-key'] as string | undefined);
    give(keys.length <= times ? answer : { status: 200, body: SUCCESS }, req, res as http.ServerResponse);
  };
  const server = protocol === 'HTTP/2' ? http2.createServer(handle) : http.createServer(handle);
  const sockets: Socket[] = [];
  server.on('connection', (socket: Socket) => sockets.push(socket));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await use(new Arker({
      apiKey: 'k', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`,
      retry: { baseDelayMs: 1, jitterMs: 0 },
      // A given fetch is used as it is. Without one, Bun 1.3 throws while it
      // tries HTTP/2 on a server that has only HTTP/1.1.
      ...(protocol === 'HTTP/1.1' && { fetch: (url: Parameters<typeof fetch>[0], init?: RequestInit) => fetch(url, init) }),
    }), keys);
  } finally {
    for (const socket of sockets) socket.destroy();
    server.close();
  }
}

for (const protocol of ['HTTP/1.1', 'HTTP/2'] as const) {
  for (const { name, answer, requests } of cases) {
    test(`${protocol}: ${name}`, async () => {
      assert.deepEqual(Object.keys(requests).sort(), Object.keys(calls).sort());
      for (const [kind, call] of Object.entries(calls)) {
        await answering(protocol, answer, 1, async (client, keys) => {
          const want = requests[kind as Kind];
          const failure = await call(client).then(() => undefined, (error: unknown) => error);
          assert.equal(keys.length, want, `${kind} made ${keys.length} requests: ${failure}`);
          assert.equal(failure === undefined, want === 2, `${kind}: ${failure}`);
          assert.equal(new Set(keys).size, 1, `${kind} changed its key between attempts`);
          if (failure) {
            assert.ok(failure instanceof ArkerError, `${kind}: ${failure}`);
            assert.equal(failure.idempotencyKey, keys[0], `${kind} reports the key it sent`);
          }
        });
      }
    });
  }

  for (const { name, answer } of failed_forks.cases) {
    test(`${protocol}: a failed fork reports its key: ${name}`, async () => {
      await answering(protocol, answer, Infinity, async (client, keys) => {
        await assert.rejects(client.fork({ source_vm_name: 'base' }), (error: unknown) =>
          error instanceof ArkerError && Boolean(keys[0]) && error.idempotencyKey === keys[0]);
      });
    });
  }
}

for (const { name, answer } of failed_runs.cases) {
  test(`a run the API ends says why: ${name}`, async () => {
    await answering('HTTP/1.1', answer, Infinity, async (client, keys) => {
      const error: unknown = await client.vm('vm_1').run('true', { idempotencyKey: 'run-1' }).catch((reason: unknown) => reason);
      assert.ok(error instanceof ArkerError);
      assert.deepEqual(keys, ['run-1']);
      const want = answer.body.error;
      assert.deepEqual([error.code, error.raw, error.recovery], [want.code, want, want.recovery]);
      if (error.body) assert.deepEqual(error.body, want);
    });
  });
}

for (const { name, error, requests } of file_errors.cases) {
  test(`a file write: ${name}`, async () => {
    const answer = { status: 200, body: { ...SUCCESS, results: [{ complete: false, written: false, error }] } };
    await answering('HTTP/1.1', answer, 1, async (client, keys) => {
      const failure = await client.vm('vm_1').sync('/f', 'x').then(() => undefined, (reason: unknown) => reason);
      assert.equal(keys.length, requests, `made ${keys.length} requests: ${failure}`);
      assert.equal(failure === undefined, requests === 2, String(failure));
    });
  });
}
