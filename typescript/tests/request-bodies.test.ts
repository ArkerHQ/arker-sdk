// Each SDK call that builds a JSON body sends every property openapi.json
// declares for it. A sync that adds a property fails here until the method
// takes it, so the SDK cannot quietly lag its contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Arker } from '../src/index';
import { capture, specOperations } from './helpers/openapi';

// Operations whose body the caller passes in whole, typed from openapi.json, so
// the SDK cannot drop a property.
const passedThrough = new Set([
  'fork', 'createRun', 'createSession', 'createFilesystem', 'createPool', 'updatePool', 'createApiKey',
  'putVmPolicies',
]);

// Each operation's calls, together, pass every option its methods take.
const calls: Record<string, ((c: Arker) => Promise<unknown>)[]> = {
  sync: [(c) => c.vm('vm_1').sync('/f'), (c) => c.vm('vm_1').sync('/f', 'x')],
  patchVm: [(c) => c.vm('vm_1').update({
    vcpu: 1, memory_mib: 512, disk_mib: 1024, vgpu: 0, description: 'd', ssh_public_keys: [],
    policies: { rules: {} }, immutable: false, resources_autoscaling: { vcpu: null },
    metadata: { stage: null },
  })],
  patchSession: [(c) => c.vm('vm_1').updateSession('s1', { cols: 80, rows: 24, timeoutSecs: 60 })],
  createMount: [(c) => c.vm('vm_1').createMount({ filesystemId: 'f', path: '/mnt' })],
  retirePoolWorker: [(c) => c.retirePoolWorker('p1', 'w1', { revokeAllPoolKeys: true })],
};

const withBody = [...specOperations()].filter(([, operation]) => operation.body.length > 0);

test('every operation with a body is called or passed through', () => {
  assert.deepEqual(withBody.map(([name]) => name).sort(), [...Object.keys(calls), ...passedThrough].sort());
});

for (const [operation, operationCalls] of Object.entries(calls)) {
  test(`${operation} sends every declared body property`, async () => {
    const { body, currentBody } = specOperations().get(operation)!;
    const carried: string[] = [];
    for (const call of operationCalls) {
      const sent = await capture(call);
      assert.equal(sent.length, 1);
      for (const name of sent[0]!.body) assert.ok(body.includes(name), `${operation} sends undeclared ${name}`);
      carried.push(...sent[0]!.body);
    }
    for (const name of currentBody) assert.ok(carried.includes(name), `${operation} does not send ${name}`);
  });
}
