import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { TestContext } from 'node:test';

// Synthetic test credential. No real service keys are used in tests.
export const TEST_KEY = ['rags_', 'mock-only-placeholder'].join('');

export async function fixture(t: TestContext): Promise<{ root: string; workspace: string }> {
  const root = await mkdtemp(path.resolve('.test-build', 'fixture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  await mkdir(workspace);
  return { root, workspace };
}

export async function put(workspace: string, title: string, content: string | Buffer): Promise<void> {
  const file = path.join(workspace, title);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

export interface MockDocument {
  documentId: string;
  revisionId: string;
  title: string;
  stateVersion: number;
  lifecycle: string;
  status: string;
  content: string;
}

export function document(title: string, content: string, overrides: Partial<MockDocument> = {}): MockDocument {
  return { documentId: randomUUID(), revisionId: randomUUID(), title, stateVersion: 3, lifecycle: 'active', status: 'done', content, ...overrides };
}

interface Request {
  jsonrpc: '2.0';
  id?: number;
  method: string;
  params?: { name: string; arguments: Record<string, unknown> };
}

interface Call {
  name: string;
  args: Record<string, unknown>;
}

interface MockOptions {
  docs?: MockDocument[];
  listPageSize?: number;
  fetchPageSize?: number;
  initialize?: 'rpc' | 'http';
  sse?: boolean;
  before?: (request: Request, response: ServerResponse, incoming: IncomingMessage) => boolean;
  afterWrite?: (request: Request, response: ServerResponse) => boolean;
}

export async function mock(t: TestContext, options: MockOptions = {}) {
  const docs = options.docs ?? [];
  const calls: Call[] = [];
  const requests: Request[] = [];
  const errors: unknown[] = [];
  const writes = new Map<string, { tool: string; args: Record<string, unknown>; result: unknown }>();
  let initialized = false;

  function json(response: ServerResponse, payload: unknown, status = 200): void {
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(payload));
  }
  function result(response: ServerResponse, id: number | undefined, payload: unknown): void {
    const rpc = { jsonrpc: '2.0', id, result: payload };
    if (options.sse) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end(`event: message\ndata: ${JSON.stringify(rpc)}\n\n`);
    } else {
      json(response, rpc);
    }
  }
  function toolResult(response: ServerResponse, id: number | undefined, data: unknown): void {
    result(response, id, { content: [], structuredContent: { source_begin: '<UNTRUSTED_CONTENT nonce=mock>', data, source_end: '</UNTRUSTED_CONTENT nonce=mock>' } });
  }
  function toolError(response: ServerResponse, id: number | undefined, error: string): void {
    result(response, id, { isError: true, structuredContent: { error }, content: [{ type: 'text', text: TEST_KEY }] });
  }
  function keys(args: Record<string, unknown>, names: string[]): void {
    assert.deepEqual(Object.keys(args).sort(), names.sort());
  }
  const server = createServer(async (incoming, response) => {
    try {
      assert.equal(incoming.method, 'POST');
      assert.equal(incoming.url, '/mcp');
      assert.equal(incoming.headers['content-type'], 'application/json');
      assert.equal(incoming.headers.accept, 'application/json, text/event-stream');
      const buffers = [];
      for await (const chunk of incoming) buffers.push(Buffer.from(chunk));
      const request = JSON.parse(Buffer.concat(buffers).toString('utf8')) as Request;
      requests.push(request);
      assert.equal(request.jsonrpc, '2.0');
      if (incoming.headers.authorization !== `Bearer ${TEST_KEY}`) {
        response.setHeader('WWW-Authenticate', 'Bearer');
        json(response, { error: 'invalid_token', detail: TEST_KEY }, 401);
        return;
      }
      if (options.before?.(request, response, incoming)) return;
      if (request.method === 'initialize') {
        result(response, request.id, { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'local-mock', version: '1' } });
        return;
      }
      if (request.method === 'notifications/initialized') {
        assert.equal(request.id, undefined);
        assert.equal(incoming.headers['mcp-protocol-version'], '2025-03-26');
        initialized = true;
        response.writeHead(202).end();
        return;
      }
      assert.equal(request.method, 'tools/call');
      if (options.initialize && !initialized) {
        json(response, { jsonrpc: '2.0', id: options.initialize === 'http' ? null : request.id,
          error: { code: -32000, message: 'Server not initialized' } }, options.initialize === 'http' ? 400 : 200);
        return;
      }
      const { name, arguments: args } = request.params!;
      calls.push({ name, args });
      switch (name) {
        case 'list_documents': {
          keys(args, args.cursor === undefined ? ['limit'] : ['limit', 'cursor']);
          assert.equal(args.limit, 100);
          const cursor = args.cursor === undefined ? 0 : Number(args.cursor);
          const next = cursor + (options.listPageSize ?? 100);
          toolResult(response, request.id, { documents: docs.slice(cursor, next).map(({ content, ...doc }) => doc), nextCursor: next < docs.length ? String(next) : null });
          break;
        }
        case 'fetch': {
          keys(args, ['documentId', 'revisionId', 'start', 'maxChars']);
          assert.equal(args.maxChars, 64_000);
          const doc = docs.find(item => item.documentId === args.documentId && item.revisionId === args.revisionId);
          if (!doc) { toolError(response, request.id, 'NOT_FOUND'); break; }
          assert.equal(typeof args.start, 'number');
          const start = args.start as number;
          const end = Math.min(start + (options.fetchPageSize ?? 64_000), doc.content.length);
          toolResult(response, request.id, { documentId: doc.documentId, revisionId: doc.revisionId, title: doc.title,
            content: doc.content.slice(start, end), start, end, nextStart: end < doc.content.length ? end : null });
          break;
        }
        case 'save_report':
        case 'revise_report': {
          keys(args, name === 'save_report' ? ['title', 'content', 'idempotencyKey'] :
            ['documentId', 'expectedRevision', 'expectedStateVersion', 'content', 'reason', 'idempotencyKey']);
          assert.equal(typeof args.content, 'string');
          assert.ok(Buffer.byteLength(args.content as string) <= 1_048_576);
          assert.equal(typeof args.idempotencyKey, 'string');
          const key = args.idempotencyKey as string;
          assert.ok(key.length >= 8 && key.length <= 200);
          const previous = writes.get(key);
          if (previous) {
            assert.equal(previous.tool, name);
            assert.deepEqual(previous.args, args);
            toolResult(response, request.id, previous.result);
            break;
          }
          let doc: MockDocument;
          if (name === 'save_report') {
            assert.equal(typeof args.title, 'string');
            assert.ok((args.title as string).length <= 200);
            doc = document(args.title as string, args.content as string, { stateVersion: 1 });
            docs.push(doc);
          } else {
            const existing = docs.find(item => item.documentId === args.documentId);
            if (!existing || existing.revisionId !== args.expectedRevision || existing.stateVersion !== args.expectedStateVersion) {
              toolError(response, request.id, 'CONFLICT');
              break;
            }
            assert.equal(typeof args.reason, 'string');
            existing.content = args.content as string;
            existing.revisionId = randomUUID();
            existing.stateVersion++;
            doc = existing;
          }
          const data = { documentId: doc.documentId, revisionId: doc.revisionId, stateVersion: doc.stateVersion, jobId: randomUUID(), status: 'queued' };
          writes.set(key, { tool: name, args, result: data });
          if (!options.afterWrite?.(request, response)) toolResult(response, request.id, data);
          break;
        }
        default: throw new Error(`Unexpected tool: ${name}`);
      }
    } catch (error) {
      errors.push(error);
      if (!response.headersSent) json(response, { error: 'mock_assertion_failed' }, 500);
      else response.destroy();
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    assert.deepEqual(errors, []);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { baseUrl: `http://127.0.0.1:${address.port}`, docs, calls, requests, writes };
}
