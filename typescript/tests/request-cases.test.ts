// Runs tests/request-cases.json, the rule every SDK shares for sending a
// request again, against a local server over HTTP/1.1 and HTTP/2.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import type { AddressInfo, Socket } from 'node:net';
import { Arker, ArkerError, type ArkerOptions } from '../src/index';
import { withFakeClock } from './fake-clock';

type Answer = { status?: number; body?: unknown; text?: string; drop?: boolean; cut_short?: boolean };
type Kind = keyof typeof calls;
const { cases, failed_forks, failed_runs, file_errors, waits } = JSON.parse(
  readFileSync(new URL('../../tests/request-cases.json', import.meta.url), 'utf8'),
) as {
  cases: { name: string; answer: Answer; requests: Record<Kind, number> }[];
  failed_forks: { cases: { name: string; answer: Answer }[] };
  failed_runs: { cases: { name: string; answer: { status: number; body: { error: { code: string; recovery: unknown } } } }[] };
  file_errors: { cases: { name: string; error: unknown; requests: number }[] };
  waits: { jitter_ms: number; answers: Record<string, Answer & { silent?: boolean }>; cases: WaitCase[] };
};

type WaitCase = {
  name: string; call: 'read' | 'run' | 'write' | 'build'; answers: [string, number][];
  retry?: { attempts?: number; max_delay_ms?: number }; queueing_timeout?: number; timeout?: number;
  sent_at: number[]; queueing_sent?: number[]; ends_at: number; error: string | null;
  recovery?: ArkerError['recovery'];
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

/** Makes the call of a case on a clock that only the call's own waits move.
 * Gives the time of each request and of the end, in milliseconds. */
async function timesOf(wanted: WaitCase): Promise<{ at: number[]; queueing: number[] }> {
  const { call, retry, queueing_timeout, timeout, error } = wanted;
  const answers = wanted.answers.flatMap(([name, times]) => Array<Answer & { silent?: boolean }>(times).fill(waits.answers[name]!));
  const at: number[] = [];
  const queueing: number[] = [];
  await withFakeClock(async () => {
    const started = Date.now();
    const options: ArkerOptions = {
      apiKey: 'k', baseUrl: 'http://region.invalid',
      fetch: (async (_url: unknown, init?: RequestInit) => {
        at.push(Date.now() - started);
        const sent = JSON.parse(String(init?.body ?? '{}'));
        if ('queueing_timeout' in sent) queueing.push(sent.queueing_timeout);
        const { silent, status, body } = answers.length > 1 ? answers.shift()! : answers[0]!;
        return silent ? new Promise<never>(() => {}) : Response.json(body, { status });
      }) as typeof fetch,
      ...(retry && { retry: {
        ...(retry.attempts && { attempts: retry.attempts }),
        ...(retry.max_delay_ms && { maxDelayMs: retry.max_delay_ms }),
      } }),
    };
    const arker = new Arker(options);
    const make = {
      read: () => arker.getVm('vm_1'),
      run: () => arker.vm('vm_1').run('true', { queueing_timeout, timeout }),
      write: () => arker.vm('vm_1').sync('/f', 'x'),
      build: () => arker.fork({ dockerfile: 'FROM ubuntu\nRUN false\n' }),
    };
    const failure = await make[call]().then(() => null, (reason: unknown) => reason);
    assert.equal(failure instanceof ArkerError ? failure.code : failure, error);
    if (wanted.recovery) assert.deepEqual((failure as ArkerError).recovery, wanted.recovery);
    at.push(Date.now() - started);
  });
  return { at, queueing };
}

for (const wanted of waits.cases) {
  test(`a call waits as long as in every SDK: ${wanted.name}`, async () => {
    const { at, queueing } = await timesOf(wanted);
    const want = [...wanted.sent_at, wanted.ends_at];
    assert.deepEqual([at.length, at[0], queueing], [want.length, want[0], wanted.queueing_sent ?? []], String(at));
    for (let i = 1; i < at.length; i++) {
      const longer = at[i]! - at[i - 1]! - (want[i]! - want[i - 1]!);
      assert.ok(longer >= 0 && longer <= waits.jitter_ms, `sent at ${at}, want ${want} and up to ${waits.jitter_ms} ms more for each wait`);
    }
  });
}

test('waits use the jitter of every SDK', async () => {
  let most = 0;
  for (let i = 0; i < 100; i++) most = Math.max(most, (await timesOf(waits.cases[0]!)).at[1]! - waits.cases[0]!.sent_at[1]!);
  assert.ok(most >= waits.jitter_ms * 0.8 && most <= waits.jitter_ms, `the longest was ${most} ms longer`);
});
