// What the generated calls share: how a request is built, and how a walk over
// every page behaves.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Arker, VM } from '../src/index';

/** A client whose API gives `answers` in turn, and the URLs it asked for. */
function api(...answers: { status?: number; body: unknown }[]): { client: Arker; asked: URL[] } {
  const asked: URL[] = [];
  const client = new Arker({
    apiKey: 'k', baseUrl: 'https://region.invalid/api', controlBaseUrl: 'https://control.invalid/api', retry: false,
    fetch: async (url) => {
      asked.push(new URL(String(url)));
      const { status = 200, body } = answers.shift()!;
      return new Response(JSON.stringify(body), { status });
    },
  });
  return { client, asked };
}
const page = (ids: string, next_cursor: string | null) =>
  ({ body: { vms: [...ids].map((vm_id) => ({ vm_id })), next_cursor } });
const queries = (asked: URL[]) => asked.map((url) => url.search.slice(1));

test('a walk asks for every page with the same filters', async () => {
  const { client, asked } = api(page('ab', 'two'), page('c', null));
  const vms: VM[] = [];
  for await (const vm of client.allVms({ state: 'running' })) vms.push(vm);
  assert.deepEqual(vms.map((vm) => vm.id), ['a', 'b', 'c']);
  assert.ok(vms.every((vm) => vm instanceof VM));
  assert.deepEqual(queries(asked), ['state=running', 'state=running&cursor=two']);
});

test('a walk asks for no page it does not need', async () => {
  const { client, asked } = api(page('ab', 'two'));
  for await (const vm of client.allVms()) {
    assert.equal(vm.id, 'a');
    break;
  }
  assert.equal(asked.length, 1);
});

test('a page that fails ends the walk with its error', async () => {
  const { client } = api(page('a', 'two'), { status: 403, body: { error: { code: 'forbidden', message: 'no' } } });
  const walk = client.allVms();
  assert.equal((await walk.next()).value!.id, 'a');
  await assert.rejects(walk.next(), /forbidden/);
});

test('a walk over events sends only the limit with a cursor', async () => {
  const { client, asked } = api(...['two', 'three', null].map((next_cursor) => ({ body: { events: [], next_cursor } })));
  for await (const _ of client.allEvents({ states: ['failed', 'cancelled'], limit: 1 })) assert.fail();
  assert.deepEqual(queries(asked), ['states=failed&states=cancelled&limit=1', 'limit=1&cursor=two', 'limit=1&cursor=three']);
  assert.equal(asked[0]!.origin, 'https://control.invalid');
});

test('a call with no answer returns nothing', async () => {
  const { client, asked } = api({ body: {} });
  assert.equal(await client.vm('vm/1').restart(), undefined);
  assert.equal(asked[0]!.href, 'https://region.invalid/api/v1/vms/vm%2F1/restart');
});
