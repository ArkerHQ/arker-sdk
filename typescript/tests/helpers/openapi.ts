// What openapi.json says the SDK must send for each operation, and a client
// that records what the SDK does send.
import fs from 'node:fs';
import { Arker } from '../../src/index';

type Node = {
  $ref?: string;
  name?: string;
  in?: string;
  deprecated?: boolean;
  oneOf?: Node[];
  properties?: Record<string, Node & { readOnly?: boolean; deprecated?: boolean }>;
};
const spec = JSON.parse(fs.readFileSync(new URL('../../../openapi.json', import.meta.url), 'utf8'));

function resolve(node: Node, section: 'schemas' | 'parameters'): Node {
  return node.$ref ? resolve(spec.components[section][node.$ref.split('/').pop()!], section) : node;
}

function properties(schema: Node): NonNullable<Node['properties']> {
  const node = resolve(schema, 'schemas');
  return Object.assign({}, ...(node.oneOf ?? []).map(properties), node.properties);
}

export type Operation = { query: string[]; body: string[]; currentBody: string[] };

// Every operation but the pool worker protocol, which workers speak, not the SDK.
export function specOperations(): Map<string, Operation> {
  const found = new Map<string, Operation>();
  for (const item of Object.values<Record<string, any>>(spec.paths)) {
    for (const [method, operation] of Object.entries<any>(item)) {
      if (method === 'parameters') continue;
      const raw: Node[] = [...(item.parameters ?? []), ...(operation.parameters ?? [])];
      if (raw.some((p) => p.$ref === '#/components/parameters/WorkerIncarnation')) continue;
      const schema = operation.requestBody?.content?.['application/json']?.schema;
      const body = Object.entries(schema ? properties(schema) : {}).filter(([, p]) => !p.readOnly);
      found.set(operation.operationId, {
        query: raw.map((p) => resolve(p, 'parameters')).filter((p) => p.in === 'query' && !p.deprecated).map((p) => p.name!).sort(),
        body: body.map(([name]) => name),
        currentBody: body.filter(([, p]) => !p.deprecated).map(([name]) => name),
      });
    }
  }
  return found;
}

export type Sent = { url: string; body: string[] };

// Runs `call` against a client whose every request gets a 418, and returns
// what each request carried. `sent` is also handed to the call, for requests
// that do not go through fetch.
export async function capture(call: (client: Arker, sent: Sent[]) => Promise<unknown>): Promise<Sent[]> {
  const sent: Sent[] = [];
  const client = new Arker({
    apiKey: 'ark_live_test',
    baseUrl: 'https://test.invalid/api',
    retry: false,
    fetch: async (input: string | URL | Request, init?: RequestInit) => {
      const body = typeof init?.body === 'string' ? Object.keys(JSON.parse(init.body)) : [];
      sent.push({ url: String(input instanceof Request ? input.url : input), body });
      return new Response('{}', { status: 418 });
    },
  });
  await call(client, sent).catch(() => undefined);
  return sent;
}
