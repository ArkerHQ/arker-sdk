// Each SDK call sends every query parameter openapi.json declares for it. A
// sync that adds a parameter fails here until the method takes it, so the SDK
// cannot quietly lag its contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Arker } from '../src/index';

type Parameter = { $ref?: string; name: string; in: string; deprecated?: boolean };
const spec = JSON.parse(fs.readFileSync(new URL('../../openapi.json', import.meta.url), 'utf8'));

// Operations with query parameters that this SDK does not call.
const notCalled = new Set(['listEvents', 'getVmMetrics']);

function specQueryParameters(): Map<string, string[]> {
  const resolve = (p: Parameter): Parameter =>
    p.$ref ? spec.components.parameters[p.$ref.split('/').pop()!] : p;
  const found = new Map<string, string[]>();
  for (const item of Object.values<Record<string, any>>(spec.paths)) {
    for (const [method, operation] of Object.entries<any>(item)) {
      if (method === 'parameters') continue;
      const raw: Parameter[] = [...(item.parameters ?? []), ...(operation.parameters ?? [])];
      // The pool worker protocol is spoken by workers, not by the SDK.
      if (raw.some((p) => p.$ref === '#/components/parameters/WorkerIncarnation')) continue;
      const names = raw
        .map(resolve)
        .filter((p) => p.in === 'query' && !p.deprecated)
        .map((p) => p.name);
      if (names.length > 0) found.set(operation.operationId, names.sort());
    }
  }
  return found;
}

const t = '2026-01-01T00:00:00Z';

// Each call passes every option its method takes.
const calls: Record<string, (c: Arker) => Promise<unknown>> = {
  listVms: (c) => c.listVms({
    cursor: 'c', limit: 1, region: 'us-west-2', provider: 'aws', org_id: 'o', public: true, state: 'running',
    platform: 'p', created_after: t, created_before: t, pool_id: 'p',
  }),
  listOrgRuns: (c) => c.listRuns({
    since: 1, until: 2, vm: 'v', vmIds: ['v'], search: 's', limit: 1, offset: 1, lite: true, runtime: 'r',
    endpoint: 'run', actions: ['a'], status: ['200'], statusMin: 200, statusMax: 299, sort: 'when', dir: 'asc',
  }),
  listFilesystems: (c) => c.listFilesystems({ cursor: 'c', limit: 1, namePrefix: 'n' }),
  listPools: (c) => c.listPools({ cursor: 'c', limit: 1 }),
  listMounts: (c) => c.vm('vm_1').listMounts({ cursor: 'c', limit: 1, filesystemId: 'f' }),
  listRuns: (c) => c.vm('vm_1').listRuns({
    cursor: 'c', limit: 1, state: 'running', startedAfter: t, startedBefore: t, completedAfter: t,
  }),
  listSessions: (c) => c.vm('vm_1').listSessions({ cursor: 'c', limit: 1, state: 'idle' }),
  // The ticket is minted by the SDK, not passed in, so the header-auth path
  // leaves it out.
  attachSessionPty: (c) => c.vm('vm_1').connectPty({
    sessionId: 's1', cols: 80, rows: 24, command: '/bin/sh', persist: true, idleTimeout: 60,
    useTicket: false,
    webSocketFactory: (url) => {
      sent.push(url);
      throw new Error('stop');
    },
  }),
};

const sent: string[] = [];

test('every operation with query parameters is called or named', () => {
  assert.deepEqual(
    [...specQueryParameters().keys()].sort(),
    [...Object.keys(calls), ...notCalled].sort(),
  );
});

for (const [operation, call] of Object.entries(calls)) {
  test(`${operation} sends every declared query parameter`, async () => {
    sent.length = 0;
    const client = new Arker({
      apiKey: 'ark_live_test',
      baseUrl: 'https://test.invalid/api',
      retry: false,
      fetch: async (input: string | URL | Request) => {
        sent.push(String(input instanceof Request ? input.url : input));
        return new Response('{}', { status: 418 });
      },
    });
    await call(client).catch(() => undefined);
    let declared = specQueryParameters().get(operation)!;
    if (operation === 'attachSessionPty') declared = declared.filter((name) => name !== 'ticket');
    assert.equal(sent.length, 1);
    assert.deepEqual([...new URL(sent[0]!).searchParams.keys()].sort(), declared);
  });
}
