// Each SDK call sends every query parameter openapi.json declares for it. A
// sync that adds a parameter fails here until the method takes it, so the SDK
// cannot quietly lag its contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Arker } from '../src/index';
import { capture, specOperations, type Sent } from './helpers/openapi';

// Operations with query parameters that this SDK does not call.
const notCalled = new Set(['listEvents', 'getVmMetrics']);

const t = '2026-01-01T00:00:00Z';

// Each call passes every option its method takes.
const calls: Record<string, (c: Arker, sent: Sent[]) => Promise<unknown>> = {
  listVms: (c) => c.listVms({
    cursor: 'c', limit: 1, region: 'us-west-2', provider: 'aws', org_id: 'o', public: true, state: 'running',
    platform: 'p', created_after: t, created_before: t, pool_id: 'p', metadata: { team: 'infra' },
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
  attachSessionPty: (c, sent) => c.vm('vm_1').connectPty({
    sessionId: 's1', cols: 80, rows: 24, command: '/bin/sh', persist: true, idleTimeout: 60,
    useTicket: false,
    webSocketFactory: (url) => {
      sent.push({ url, body: [] });
      throw new Error('stop');
    },
  }),
};

const withQuery = [...specOperations()].filter(([, operation]) => operation.query.length > 0);

test('every operation with query parameters is called or named', () => {
  assert.deepEqual(withQuery.map(([name]) => name).sort(), [...Object.keys(calls), ...notCalled].sort());
});

for (const [operation, call] of Object.entries(calls)) {
  test(`${operation} sends every declared query parameter`, async () => {
    const sent = await capture(call);
    let declared = specOperations().get(operation)!.query;
    if (operation === 'attachSessionPty') declared = declared.filter((name) => name !== 'ticket');
    assert.equal(sent.length, 1);
    // `metadata[team]` is one key of the parameter `metadata`.
    const names = [...new URL(sent[0]!.url).searchParams.keys()].map((name) => name.split('[')[0]);
    assert.deepEqual(names.sort(), declared);
  });
}
