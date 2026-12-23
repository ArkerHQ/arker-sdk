// A caller can limit or cancel any call, whatever the call is doing then.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Arker, ArkerError } from '../src/index';

type Reply = Response | Promise<Response>;
const json = (body: unknown, status = 200) => Response.json(body, { status });
// Never answers, and ignores its abort signal as a custom fetch may.
const silence = () => new Promise<Response>(() => {});
const after = (ms: number, body: unknown) => new Promise<Response>((resolve) => setTimeout(() => resolve(json(body)), ms));
const busy = () => json({ error: { code: 'unavailable', message: 'busy', retry_after_seconds: 3600 } }, 503);
const COMPLETED = { exit_code: 0, stdout: '', stdout_encoding: 'utf-8', stderr: '', stderr_encoding: 'utf-8' };

function client(reply: (request: string, init: RequestInit) => Reply): { arker: Arker; requests: string[] } {
  const requests: string[] = [];
  const arker = new Arker({
    apiKey: 'k', baseUrl: 'https://test.invalid',
    fetch: (async (url: string, init: RequestInit = {}) => {
      const request = `${init.method ?? 'GET'} ${url.replace('https://test.invalid/v1', '')}`;
      requests.push(request);
      return reply(request, init);
    }) as typeof fetch,
  });
  return { arker, requests };
}

const stopped: { name: string; reply: (request: string) => Reply; call: (arker: Arker) => Promise<unknown>; sent: string[]; key?: string; message?: RegExp; recovery?: ArkerError['recovery'] }[] = [
  {
    name: 'a request', reply: silence,
    call: (arker) => arker.fork({ source_vm_name: 'base', idempotencyKey: 'fork-1' }), sent: ['POST /fork'], key: 'fork-1',
  },
  {
    name: 'the wait before a retry', reply: busy,
    call: (arker) => arker.vm('vm_1').run('true', { idempotencyKey: 'run-1' }), sent: ['POST /vms/vm_1/runs'], key: 'run-1',
  },
  {
    name: 'the wait between polls',
    reply: (request) => json({ ...COMPLETED, ...(request.startsWith('POST') && { stdout: undefined }), run_id: 'run_1', state: 'running' }),
    call: (arker) => arker.vm('vm_1').run('true', { idempotencyKey: 'run-1' }),
    sent: ['POST /vms/vm_1/runs', 'GET /vms/vm_1/runs/run_1'], key: 'run-1', message: /getRun\("run_1"\)/,
    recovery: { work: 'unknown', context: { vm_id: 'vm_1', run_id: 'run_1' } },
  },
  {
    name: 'a download',
    reply: (request) => (request.startsWith('POST') ? json({ presigned_url: 'https://storage.invalid/file' }) : silence()),
    call: (arker) => arker.vm('vm_1').sync('/file'), sent: ['POST /vms/vm_1/sync', 'GET https://storage.invalid/file'],
  },
];

for (const { name, reply, call, sent, key, message, recovery } of stopped) {
  test(`the time limit and a cancel stop ${name} at once`, async () => {
    const reason = new Error('the user left');
    const controller = new AbortController();
    for (const [code, options] of [['timeout', { callTimeoutMs: 40 }], ['cancelled', { signal: controller.signal }]] as const) {
      const { arker, requests } = client(reply);
      const started = Date.now();
      if (code === 'cancelled') setTimeout(() => controller.abort(reason), 40);
      const error = await call(arker.withOptions(options)).then(() => assert.fail('the call must stop'), (e: unknown) => e);
      assert.ok(Date.now() - started < 400, 'it stops at once');
      assert.ok(error instanceof ArkerError, String(error));
      assert.deepEqual([error.code, error.status, error.idempotencyKey], [code, 0, key]);
      assert.equal(error.cause, code === 'cancelled' ? reason : undefined);
      if (message) assert.match(error.message, message);
      assert.deepEqual(error.recovery, recovery);
      assert.deepEqual(requests, sent);
    }
  });
}

test('one limit covers all the requests of a call, and each call has its own', async () => {
  const { arker, requests } = client(() => after(60, COMPLETED));
  const vm = arker.withOptions({ callTimeoutMs: 100 }).vm('vm_1');
  await vm.run('true');
  await vm.run('true');
  requests.length = 0;
  await assert.rejects(vm.run('true', { policies: { rules: {} } }), { code: 'timeout' });
  assert.deepEqual(requests, ['PATCH /vms/vm_1', 'POST /vms/vm_1/runs']);
});

test('withOptions reaches the VMs it returns and leaves the original alone', async () => {
  const { arker, requests } = client((request) => (request === 'POST /fork' ? json({ vm_id: 'vm_1' }) : busy()));
  const signal = AbortSignal.abort();
  const vm = await arker.withOptions({ retry: false }).fork({ source_vm_name: 'base' });
  await assert.rejects(vm.delete(), { code: 'unavailable' });
  await assert.rejects(vm.withOptions({ signal }).delete(), { code: 'cancelled' });
  assert.deepEqual(requests, ['POST /fork', 'DELETE /vms/vm_1'], 'a cancelled handle sends nothing');
  await assert.rejects(arker.withOptions({ callTimeoutMs: 40 }).getVm('vm_1'), { code: 'timeout' });
  assert.throws(() => arker.withOptions({ callTimeoutMs: 0 }), /callTimeoutMs/);
});

test('only the call limits how long ADD downloads', async () => {
  const controller = new AbortController();
  let download: AbortSignal | null | undefined;
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((_url: string, init: RequestInit) => {
    download = init.signal;
    controller.abort();
    return silence();
  }) as typeof fetch;
  try {
    const { arker } = client((request) => json(request.endsWith('/runs') ? COMPLETED : { vm_id: 'vm_1' }));
    const build = arker.withOptions({ signal: controller.signal }).fork({ dockerfile: 'FROM x\nADD https://example.com/f /f' });
    await assert.rejects(build, { code: 'cancelled' });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(download?.reason?.code, 'cancelled');
});

test('a stopped Dockerfile build deletes its VM', async () => {
  const { arker, requests } = client((request) => (request.endsWith('/runs') ? silence() : json({ vm_id: 'vm_1' })));
  await assert.rejects(arker.withOptions({ callTimeoutMs: 100 }).fork({ dockerfile: 'FROM base\nRUN make' }), { code: 'timeout' });
  assert.deepEqual(requests, ['POST /fork', 'POST /vms/vm_1/runs', 'DELETE /vms/vm_1']);
});

test('a stopped build waits until its VM is deleted', async () => {
  let deleted = false;
  const { arker } = client((request) => {
    if (request.endsWith('/runs')) return silence();
    if (request.startsWith('DELETE')) return after(60, {}).then((answer) => { deleted = true; return answer; });
    return json({ vm_id: 'vm_1' });
  });
  await assert.rejects(arker.withOptions({ callTimeoutMs: 40 }).fork({ dockerfile: 'FROM base\nRUN make' }), { code: 'timeout' });
  assert.equal(deleted, true);
});

test('a run stops waiting when its time is up, even if every poll fails', async (t) => {
  const real = Date.now;
  t.after(() => { Date.now = real; });
  const { arker, requests } = client((request) => {
    if (request.startsWith('POST')) return json({ ...COMPLETED, stdout: undefined, run_id: 'run_1', state: 'running' });
    Date.now = () => real() + 3_600_000;
    return json({ error: { code: 'unavailable', message: 'busy' } }, 503);
  });
  await assert.rejects(arker.vm('vm_1').run('true', { timeout: 1 }), { code: 'timeout', message: /getRun\("run_1"\)/ });
  assert.ok(requests.length <= 5, `sent ${requests.length} requests`);
});

test('a cancelled terminal leaves no socket open', async () => {
  for (const cancelled of ['before', 'while']) {
    const controller = new AbortController();
    let open = 0;
    const { arker } = client(() => json({ session_id: 's_1', ticket: 't' }));
    if (cancelled === 'before') controller.abort();
    else setTimeout(() => controller.abort(), 20);
    const connect = arker.withOptions({ signal: controller.signal }).vm('vm_1').connectPty({
      sessionId: 's_1', useTicket: false,
      webSocketFactory: async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        open += 1;
        return { close: () => { open -= 1; }, send() {}, addEventListener() {}, removeEventListener() {} } as never;
      },
    });
    await assert.rejects(connect, { code: 'cancelled' });
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(open, 0, cancelled);
  }
});

test('a fetch without an answer times out and a read is sent again', async (t) => {
  const real = globalThis.setTimeout;
  t.after(() => { globalThis.setTimeout = real; });
  // Shrinks the minutes-long time limit of a request.
  globalThis.setTimeout = ((callback: () => void, ms?: number) => real(callback, ms && ms >= 300_000 ? 20 : ms)) as typeof setTimeout;
  const signals: (AbortSignal | null | undefined)[] = [];
  const { arker } = client((_request, init) => {
    signals.push(init.signal);
    return signals.length === 1 ? silence() : json({ vm_id: 'vm_1' });
  });
  assert.equal((await arker.getVm('vm_1')).id, 'vm_1');
  assert.deepEqual(signals.map((signal) => signal?.aborted), [true, false]);
});
