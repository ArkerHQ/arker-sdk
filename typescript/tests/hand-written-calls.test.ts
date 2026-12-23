// The calls that are not generated from openapi.json must send everything it
// declares for them. A run and a fork are left out: their body is what the
// caller passes, typed from openapi.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Arker } from '../src/index';
import { capture, specOperations, type Sent } from './helpers/openapi';

const t = '2026-01-01T00:00:00Z';

// Each operation's calls, together, pass every option its methods take.
const calls: Record<string, ((c: Arker, sent: Sent[]) => Promise<unknown>)[]> = {
  listVms: [(c) => c.listVms({
    cursor: 'c', limit: 1, region: 'us-west-2', provider: 'aws', org_id: 'o', public: true, state: 'running',
    platform: 'p', created_after: t, created_before: t, pool_id: 'p', metadata: { team: 'infra' },
  })],
  sync: [(c) => c.vm('vm_1').sync('/f'), (c) => c.vm('vm_1').sync('/f', 'x')],
  patchVm: [(c) => c.vm('vm_1').update({
    vcpu: 1, memory_mib: 512, disk_mib: 1024, vgpu: 0, description: 'd', ssh_public_keys: [],
    policies: { rules: {} }, immutable: false, resources_autoscaling: { vcpu: null },
    metadata: { stage: null },
  })],
  attachSessionPty: [(c, sent) => c.vm('vm_1').connectPty({
    sessionId: 's1', cols: 80, rows: 24, command: '/bin/sh', persist: true, idleTimeout: 60,
    useTicket: false,
    webSocketFactory: (url) => {
      sent.push({ url, body: [] });
      throw new Error('stop');
    },
  })],
};

for (const [operation, operationCalls] of Object.entries(calls)) {
  test(`${operation} sends everything openapi.json declares`, async () => {
    const { query, body, currentBody } = specOperations().get(operation)!;
    const sent: Sent[] = [];
    for (const call of operationCalls) sent.push(...await capture(call));
    assert.equal(sent.length, operationCalls.length);
    // `metadata[team]` is one key of the parameter `metadata`.
    const names = sent.flatMap(({ url }) => [...new URL(url).searchParams.keys()].map((name) => name.split('[')[0]!));
    // The ticket is minted by the SDK, not passed in, and this call skips it.
    assert.deepEqual(names.sort(), query.filter((name) => name !== 'ticket'));
    const carried = sent.flatMap((request) => request.body);
    for (const name of carried) assert.ok(body.includes(name), `${operation} sends undeclared ${name}`);
    for (const name of currentBody) assert.ok(carried.includes(name), `${operation} does not send ${name}`);
  });
}
