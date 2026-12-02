import { afterEach, describe, expect, it, vi } from 'vitest';
import { createConnection } from 'node:net';
import { request, type Server } from 'node:http';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createHttpServer, createMcpServer, MAX_TOOL_INPUT_ELEMENTS } from '../src/index.js';

const servers: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  })));
});
async function listen(limit?: number) {
  const server = createHttpServer(limit === undefined ? {} : { maxRequestBodyBytes: limit });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test port');
  return { server, port: address.port };
}
function post(port: number, body: string, session?: string) {
  return new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
      'content-length': Buffer.byteLength(body), ...(session ? { 'mcp-session-id': session } : {}),
    } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}
const initialize = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
  protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'bounds-test', version: '1' },
} });
function rawUpload(port: number, headers: string, chunk: string) {
  return new Promise<string>((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const chunks: Buffer[] = [];
    socket.setTimeout(2000, () => socket.destroy(new Error('Rejected upload connection remained open')));
    socket.on('error', reject);
    socket.on('data', data => chunks.push(data));
    socket.on('close', () => resolve(Buffer.concat(chunks).toString()));
    socket.on('connect', () => socket.write(`POST /mcp HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nConnection: keep-alive\r\n${headers}\r\n\r\n${chunk}`));
  });
}
describe('HTTP input boundaries', () => {
  it('rejects invalid configurable body limits', () => {
    for (const maxRequestBodyBytes of [0, -1, 0.5, NaN, Infinity, 4 * 1024 * 1024 + 1]) {
      expect(() => createHttpServer({ maxRequestBodyBytes })).toThrow(RangeError);
    }
  });
  it('delivers 413 and closes a declared oversized upload without waiting for its body', async () => {
    const { port } = await listen(32);
    const response = await rawUpload(port, 'Content-Length: 33', '');
    expect(response).toContain('413 Payload Too Large');
    expect(response.toLowerCase()).toContain('connection: close');
    expect(response).toContain('must not exceed 32 bytes');
  });
  it('delivers 413 and closes a streamed overflow before the final chunk', async () => {
    const { port } = await listen(32);
    const response = await rawUpload(port, 'Transfer-Encoding: chunked', `21\r\n${'x'.repeat(33)}\r\n`);
    expect(response).toContain('413 Payload Too Large');
    expect(response).toContain('must not exceed 32 bytes');
  });
  it('accepts an exact byte boundary and rejects the next byte in an existing session', async () => {
    const { port } = await listen(Buffer.byteLength(initialize));
    const initialized = await post(port, initialize);
    expect(initialized.status).toBe(200);
    const session = initialized.headers['mcp-session-id'] as string;
    expect(session).toBeTruthy();
    const response = await post(port, initialize + ' ', session);
    expect(response.status).toBe(413);
    expect(response.headers.connection).toBe('close');
  });
  it('handles aborted uploads and continues serving normal requests', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { server, port } = await listen();
    const received = once(server, 'request');
    const socket = createConnection({ host: '127.0.0.1', port });
    await once(socket, 'connect');
    socket.write('POST /mcp HTTP/1.1\r\nHost: localhost\r\nContent-Length: 20\r\n\r\n{');
    const [incoming] = await received;
    const aborted = once(incoming, 'aborted');
    socket.destroy();
    await aborted;
    expect((await post(port, initialize)).status).toBe(200);
  });
  it('returns a parse error for malformed JSON', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { port } = await listen();
    const response = await post(port, '{');
    expect(response.status).toBe(400);
    expect(JSON.parse(response.body).error.code).toBe(-32700);
  });
  it('checks nesting before initialization validation', async () => {
    const { port } = await listen();
    let nested: unknown = {};
    for (let i = 0; i < 65; i++) nested = { nested };
    const response = await post(port, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: nested }));
    expect(response.status).toBe(413);
    expect(response.body).toContain('levels of nesting');
  });
  it('checks argument members, including batch members, before session validation', async () => {
    const { port } = await listen();
    const message = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
      name: 'mentalmodel', arguments: { items: Array(MAX_TOOL_INPUT_ELEMENTS).fill(0) },
    } };
    for (const body of [message, [message]]) {
      const response = await post(port, JSON.stringify(body));
      expect(response.status).toBe(413);
      expect(response.body).toContain('Tool input exceeds');
    }
  });
  it('bounds the entire envelope independently of tool arguments', async () => {
    const { port } = await listen();
    const response = await post(port, JSON.stringify({ extra: Array(20_000).fill(0) }));
    expect(response.status).toBe(413);
    expect(response.body).toContain('HTTP input exceeds');
  });
  it('rejects oversized tool arguments on an initialized session and preserves that session', async () => {
    const { port } = await listen();
    const initialized = await post(port, initialize);
    const session = initialized.headers['mcp-session-id'] as string;
    const rejected = await post(port, JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
      name: 'mentalmodel', arguments: { items: Array(MAX_TOOL_INPUT_ELEMENTS).fill(0) },
    } }), session);
    expect(rejected.status).toBe(413);
    const listed = await post(port, JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }), session);
    expect(listed.status).toBe(200);
    expect(listed.body).toContain('sequentialthinking');
  });
});

describe('SDK tool input budget', () => {
  async function connected(run: (client: Client) => Promise<void>) {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const server = createMcpServer();
    const client = new Client({ name: 'bounds-test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
    try { await run(client); } finally { await client.close(); await server.close(); }
  }
  it('accepts 300 valid visual elements with nested properties', async () => connected(async client => {
    const result = await client.callTool({ name: 'visualreasoning', arguments: {
      operation: 'create', diagramId: 'bounds', diagramType: 'graph', iteration: 0, nextOperationNeeded: false,
      elements: Array.from({ length: 300 }, (_, id) => ({ id: String(id), type: 'node', properties: { color: 'blue' } })),
    } });
    expect(result.isError).not.toBe(true);
    expect(JSON.parse((result.content as Array<{ text: string }>)[0].text).elementCount).toBe(300);
  }));
  it('accepts exactly 10000 members/items, but rejects the next one before stripping unknown keys', async () => connected(async client => {
    const args = { modelName: 'occams_razor', problem: 'Boundary', extra: Array(MAX_TOOL_INPUT_ELEMENTS - 3).fill(0) };
    expect((await client.callTool({ name: 'mentalmodel', arguments: args })).isError).not.toBe(true);
    args.extra.push(0);
    expect((await client.callTool({ name: 'mentalmodel', arguments: args })).isError).toBe(true);
  }));
  it('advertises and enforces the mentalmodel 1000-step limit', async () => connected(async client => {
    const { tools } = await client.listTools();
    const schema = tools.find(tool => tool.name === 'mentalmodel')!.inputSchema;
    expect(schema.properties!.steps).toMatchObject({ maxItems: 1000 });
    const args = { modelName: 'occams_razor', problem: 'Boundary', steps: Array(1000).fill('Step') };
    expect((await client.callTool({ name: 'mentalmodel', arguments: args })).isError).not.toBe(true);
    args.steps.push('One too many');
    expect((await client.callTool({ name: 'mentalmodel', arguments: args })).isError).toBe(true);
  }));
});
