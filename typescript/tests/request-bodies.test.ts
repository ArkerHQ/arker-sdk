// Each SDK call that builds a JSON body sends every property openapi.json
// declares for it. A sync that adds a property fails here until the method
// takes it, so the SDK cannot quietly lag its contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Arker } from '../src/index';

const spec = JSON.parse(fs.readFileSync(new URL('../../openapi.json', import.meta.url), 'utf8'));

// Operations whose body the caller passes in whole, typed from openapi.json, so
// the SDK cannot drop a property.
const passedThrough = new Set([
  'fork', 'createRun', 'createSession', 'createFilesystem', 'createPool', 'updatePool', 'createApiKey',
  'putVmPolicies', 'sync',
]);

// Each call passes every option its method takes.
const calls: Record<string, (c: Arker) => Promise<unknown>> = {
  patchVm: (c) => c.vm('vm_1').update({
    vcpu: 1, memory_mib: 512, disk_mib: 1024, vgpu: 0, description: 'd', ssh_public_keys: [],
    policies: { rules: {} }, immutable: false, resources_autoscaling: { vcpu: null },
  } as Parameters<ReturnType<Arker['vm']>['update']>[0]),
  patchSession: (c) => c.vm('vm_1').updateSession('s1', { cols: 80, rows: 24, timeoutSecs: 60 }),
  createMount: (c) => c.vm('vm_1').createMount({ filesystemId: 'f', path: '/mnt' }),
};

type Schema = { $ref?: string; oneOf?: Schema[]; properties?: Record<string, Schema & { readOnly?: boolean; deprecated?: boolean }> };

function properties(schema: Schema): NonNullable<Schema['properties']> {
  if (schema.$ref) return properties(spec.components.schemas[schema.$ref.split('/').pop()!]);
  return Object.assign({}, ...(schema.oneOf ?? []).map(properties), schema.properties);
}

// Each operation's writable body properties, and the subset not deprecated.
function specBodies(): Map<string, { writable: string[]; current: string[] }> {
  const found = new Map<string, { writable: string[]; current: string[] }>();
  for (const item of Object.values<Record<string, any>>(spec.paths)) {
    // The pool worker protocol is spoken by workers, not by the SDK.
    if ((item.parameters ?? []).some((p: Schema) => p.$ref === '#/components/parameters/WorkerIncarnation')) continue;
    for (const [method, operation] of Object.entries<any>(item)) {
      const schema = method === 'parameters' ? undefined : operation.requestBody?.content?.['application/json']?.schema;
      if (!schema) continue;
      const writable = Object.entries(properties(schema)).filter(([, p]) => !p.readOnly);
      found.set(operation.operationId, {
        writable: writable.map(([name]) => name),
        current: writable.filter(([, p]) => !p.deprecated).map(([name]) => name),
      });
    }
  }
  return found;
}

test('every operation with a body is called or passed through', () => {
  assert.deepEqual([...specBodies().keys()].sort(), [...Object.keys(calls), ...passedThrough].sort());
});

for (const [operation, call] of Object.entries(calls)) {
  test(`${operation} sends every declared body property`, async () => {
    const sent: string[][] = [];
    const client = new Arker({
      apiKey: 'ark_live_test',
      baseUrl: 'https://test.invalid/api',
      retry: false,
      fetch: async (_input: string | URL | Request, init?: RequestInit) => {
        sent.push(Object.keys(JSON.parse(String(init?.body))));
        return new Response('{}', { status: 418 });
      },
    });
    await call(client).catch(() => undefined);
    const { writable, current } = specBodies().get(operation)!;
    assert.equal(sent.length, 1);
    for (const name of current) assert.ok(sent[0]!.includes(name), `${operation} does not send ${name}`);
    for (const name of sent[0]!) assert.ok(writable.includes(name), `${operation} sends undeclared ${name}`);
  });
}
