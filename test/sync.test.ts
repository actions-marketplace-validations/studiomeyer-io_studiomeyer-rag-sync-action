import assert from 'node:assert/strict';
import { test, TestContext } from 'node:test';
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { McpClient, endpoint, retryDelay } from '../src/mcp';
import { idempotencyKey, syncDocs } from '../src/sync';
import { document, fixture, mock, put, TEST_KEY } from './helpers';

async function setup(t: TestContext, options: Parameters<typeof mock>[1] = {}) {
  const { root, workspace } = await fixture(t);
  const server = await mock(t, options);
  const logs: string[] = [];
  const delays: number[] = [];
  const client = new McpClient(server.baseUrl, TEST_KEY, async milliseconds => { delays.push(milliseconds); });
  const sync = (paths = '**/*', dryRun = false) => syncDocs({ workspace, paths, dryRun, client, logger: {
    info: message => logs.push(message), error: message => logs.push(message),
  } });
  return { ...server, root, workspace, client, logs, delays, sync };
}

test('new docs are saved; unsupported matches are skipped; rerun skips unchanged files', async t => {
  const context = await setup(t);
  await put(context.workspace, 'docs/guide.md', 'documentation');
  await put(context.workspace, 'docs/README.markdown', 'markdown');
  await put(context.workspace, 'notes.txt', 'text file');
  await put(context.workspace, 'image.png', Buffer.from([1, 2, 3]));
  assert.deepEqual(await context.sync(), { synced: 3, skipped: 1, failed: 0 });
  const saved = context.calls.filter(call => call.name === 'save_report');
  assert.equal(saved.length, 3);
  assert.equal(saved[1].args.title, 'docs/guide.md');
  assert.equal(saved[1].args.content, 'documentation');
  assert.equal(saved[1].args.idempotencyKey, idempotencyKey('save', 'docs/guide.md', 'documentation'));
  assert.deepEqual(await context.sync(), { synced: 0, skipped: 4, failed: 0 });
  assert.equal(context.calls.filter(call => call.name === 'save_report').length, 3);
});

test('revision uses expectedRevision and expectedStateVersion from list and compares all fetch pages', async t => {
  const existing = document('docs/guide.md', 'same prefix old');
  const originalRevision = existing.revisionId;
  const originalVersion = existing.stateVersion;
  const context = await setup(t, { docs: [existing], fetchPageSize: 5 });
  await put(context.workspace, existing.title, 'same prefix new');
  assert.deepEqual(await context.sync(), { synced: 1, skipped: 0, failed: 0 });
  assert.deepEqual(context.calls.filter(call => call.name === 'fetch').map(call => call.args.start), [0, 5, 10]);
  const args = context.calls.find(call => call.name === 'revise_report')!.args;
  assert.equal(args.documentId, existing.documentId);
  assert.equal(args.expectedRevision, originalRevision);
  assert.equal(args.expectedStateVersion, originalVersion);
  assert.equal(args.content, 'same prefix new');
  assert.notEqual(existing.revisionId, originalRevision);
  assert.equal(existing.stateVersion, originalVersion + 1);
  assert.deepEqual(await context.sync(), { synced: 0, skipped: 1, failed: 0 });
});

test('all list pages are read; duplicate titles across pages fail; removed files are untouched', async t => {
  const original = document('README.md', 'same');
  const missing = document('removed.md', 'preserve');
  const context = await setup(t, { docs: [document('duplicate.md', 'one'), missing, original, document('duplicate.md', 'two')], listPageSize: 1 });
  await put(context.workspace, 'README.md', 'same');
  await put(context.workspace, 'duplicate.md', 'changed');
  assert.deepEqual(await context.sync(), { synced: 0, skipped: 1, failed: 1 });
  assert.deepEqual(context.calls.filter(call => call.name === 'list_documents').map(call => call.args.cursor), [undefined, '1', '2', '3']);
  assert.equal(context.calls.filter(call => call.name === 'fetch').length, 1);
  assert.equal(context.writes.size, 0);
  assert.equal(missing.content, 'preserve');
  assert.ok(context.logs.some(log => log.includes('Multiple archive documents')));
});

test('an inactive title is a failure instead of creating a duplicate', async t => {
  const context = await setup(t, { docs: [document('README.md', 'old', { lifecycle: 'archived' })] });
  await put(context.workspace, 'README.md', 'new');
  assert.deepEqual(await context.sync(), { synced: 0, skipped: 0, failed: 1 });
  assert.match(context.logs.join('\n'), /not active/);
  assert.equal(context.writes.size, 0);
});

test('dry-run reads and plans saves and revisions, counts unchanged and unsupported, and writes nothing', async t => {
  const context = await setup(t, { docs: [document('changed.md', 'old'), document('same.md', 'same')] });
  await put(context.workspace, 'new.md', 'new');
  await put(context.workspace, 'changed.md', 'changed');
  await put(context.workspace, 'same.md', 'same');
  await put(context.workspace, 'ignored.pdf', 'unsupported');
  assert.deepEqual(await context.sync('**/*', true), { synced: 0, skipped: 4, failed: 0 });
  assert.ok(context.logs.includes('Dry run: would save new.md.'));
  assert.ok(context.logs.includes('Dry run: would revise changed.md.'));
  assert.equal(context.calls.filter(call => call.name === 'fetch').length, 2);
  assert.equal(context.writes.size, 0);
});

test('invalid local file fails while other supported files sync', async t => {
  const context = await setup(t);
  await put(context.workspace, 'empty.md', '');
  await put(context.workspace, 'README.md', 'ok');
  assert.deepEqual(await context.sync(), { synced: 1, skipped: 0, failed: 1 });
  assert.match(context.logs.join('\n'), /empty/);
});

test('idempotency keys distinguish operations, content, paths and later revisions', () => {
  const doc = document('guide.md', 'old');
  const first = idempotencyKey('save', 'guide.md', 'new');
  assert.equal(first, idempotencyKey('save', 'guide.md', 'new'));
  const keys = [first, idempotencyKey('save', 'guide.md', 'other'), idempotencyKey('save', 'other.md', 'new'),
    idempotencyKey('revise', 'guide.md', 'new', doc), idempotencyKey('revise', 'guide.md', 'new', { ...doc, stateVersion: 4 })];
  assert.equal(new Set(keys).size, keys.length);
  assert.ok(keys.every(key => key.length >= 8 && key.length <= 200));
});

test('write retry after lost response reuses the same JSON-RPC request and idempotency key', async t => {
  const context = await setup(t, { afterWrite: (_request, response) => { response.destroy(); return true; } });
  await put(context.workspace, 'README.md', 'new');
  assert.deepEqual(await context.sync(), { synced: 1, skipped: 0, failed: 0 });
  const saves = context.requests.filter(request => request.params?.name === 'save_report');
  assert.equal(saves.length, 2);
  assert.deepEqual(saves[0], saves[1]);
  assert.equal(context.docs.length, 1);
  assert.equal(context.writes.size, 1);
  assert.deepEqual(context.delays, [1000]);
});

test('429 with Retry-After, 503 and network failures are retried with bounded exponential backoff', async t => {
  let attempt = 0;
  const context = await setup(t, { before: (_request, response) => {
    attempt++;
    if (attempt === 1) { response.writeHead(429, { 'Retry-After': '3' }).end(); return true; }
    if (attempt === 2) { response.writeHead(503).end(); return true; }
    if (attempt === 3) { response.destroy(); return true; }
    return false;
  } });
  await context.client.call('list_documents', { limit: 100 });
  assert.equal(attempt, 4);
  assert.deepEqual(context.delays, [3000, 2000, 4000]);
  assert.ok(context.requests.every(request => request.id === context.requests[0].id));
});

test('Retry-After supports HTTP dates and refuses a delay beyond the retry bound', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  assert.equal(retryDelay('Thu, 01 Jan 2026 00:00:05 GMT', 0, now), 5000);
  assert.equal(retryDelay('invalid', 2, now), 4000);
  assert.throws(() => retryDelay('61', 0), /retry limit/);
});

test('5xx retry exhaustion returns a clear error after four attempts', async t => {
  const context = await setup(t, { before: (_request, response) => { response.writeHead(503).end(TEST_KEY); return true; } });
  await assert.rejects(context.client.call('list_documents', { limit: 100 }), /^Error: MCP HTTP 503\.$/);
  assert.equal(context.requests.length, 4);
  assert.deepEqual(context.delays, [1000, 2000, 4000]);
});

for (const status of [401, 403, 404]) {
  test(`HTTP ${status} fails immediately without exposing response body or key`, async t => {
    const context = await setup(t, { before: (_request, response) => { response.writeHead(status).end(TEST_KEY); return true; } });
    await put(context.workspace, 'README.md', 'text');
    assert.deepEqual(await context.sync(), { synced: 0, skipped: 0, failed: 1 });
    assert.match(context.logs.join('\n'), new RegExp(`HTTP ${status}`));
    assert.ok(!context.logs.join('\n').includes(TEST_KEY));
    assert.equal(context.requests.length, 1);
    assert.deepEqual(context.delays, []);
  });
}

test('tool isError reports error code without leaking remote content', async t => {
  const context = await setup(t, { before: (request, response) => {
    if (request.params?.name !== 'save_report') return false;
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {
      isError: true, structuredContent: { error: 'INVALID_INPUT' }, content: [{ text: TEST_KEY }],
    } }));
    return true;
  } });
  await put(context.workspace, 'README.md', 'new');
  assert.deepEqual(await context.sync(), { synced: 0, skipped: 0, failed: 1 });
  assert.match(context.logs.join('\n'), /save_report failed: INVALID_INPUT/);
  assert.ok(!context.logs.join('\n').includes(TEST_KEY));
});

test('stale stateVersion is reported as a conflict; no blind overwrite', async t => {
  const existing = document('README.md', 'old');
  const context = await setup(t, { docs: [existing], before: request => {
    if (request.params?.name === 'revise_report') existing.stateVersion++;
    return false;
  } });
  await put(context.workspace, 'README.md', 'new');
  assert.deepEqual(await context.sync(), { synced: 0, skipped: 0, failed: 1 });
  assert.match(context.logs.join('\n'), /CONFLICT/);
  assert.equal(existing.content, 'old');
});

for (const mode of ['rpc', 'http'] as const) {
  test(`initialization fallback for ${mode} error sends initialize and initialized notification`, async t => {
    const context = await setup(t, { initialize: mode, sse: true });
    await put(context.workspace, 'README.md', 'text');
    assert.deepEqual(await context.sync(), { synced: 1, skipped: 0, failed: 0 });
    assert.deepEqual(context.requests.map(request => request.method), ['tools/call', 'initialize', 'notifications/initialized', 'tools/call', 'tools/call']);
  });
}

test('HTTP redirects are refused and never receive the archive key', async t => {
  const destination = await mock(t);
  const context = await setup(t, { before: (_request, response) => { response.writeHead(307, { Location: `${destination.baseUrl}/mcp` }).end(); return true; } });
  await assert.rejects(context.client.call('list_documents', { limit: 100 }), /HTTP 307/);
  assert.equal(destination.requests.length, 0);
  assert.throws(() => endpoint('http://example.com', TEST_KEY), /Invalid base-url/);
  assert.throws(() => endpoint(`https://example.com/?key=${TEST_KEY}`, TEST_KEY), /Invalid base-url/);
});

async function runBundle(workspace: string, baseUrl: string, args: Record<string, string> = {}) {
  const outputFile = path.join(path.dirname(workspace), 'action-output');
  await writeFile(outputFile, '');
  const execution = await new Promise<{ code: number | null; logs: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ['dist/index.js'], { env: {
      ...process.env, GITHUB_WORKSPACE: workspace, GITHUB_OUTPUT: outputFile,
      'INPUT_API-KEY': TEST_KEY, 'INPUT_PATHS': '*.md', 'INPUT_BASE-URL': baseUrl, 'INPUT_DRY-RUN': 'false', ...args,
    } });
    let logs = '';
    child.stdout.on('data', chunk => { logs += String(chunk); });
    child.stderr.on('data', chunk => { logs += String(chunk); });
    child.on('error', reject);
    child.on('close', code => resolve({ code, logs }));
  });
  return { ...execution, outputs: await readFile(outputFile, 'utf8') };
}

test('bundled action masks secret before network use and fails with outputs when a file fails', async t => {
  const context = await setup(t, { docs: [document(`${TEST_KEY}.md`, 'old', { lifecycle: 'archived' })] });
  await put(context.workspace, `${TEST_KEY}.md`, 'new');
  await put(context.workspace, 'README.md', 'text');
  const execution = await runBundle(context.workspace, context.baseUrl);
  // The runner consumes the add-mask command; the secret must not appear in any other line.
  const lines = execution.logs.split(/\r?\n/);
  assert.equal(lines[0], `::add-mask::${TEST_KEY}`);
  assert.ok(lines.slice(1).every(line => !line.includes(TEST_KEY)));
  assert.match(execution.logs, /\*\*\*\.md/);
  assert.equal(execution.code, 1, execution.logs);
  assert.match(execution.outputs, /synced-count<<[^\n]+\n1\n/);
  assert.match(execution.outputs, /skipped-count<<[^\n]+\n0\n/);
  assert.match(execution.outputs, /failed-count<<[^\n]+\n1\n/);
});

test('bundled action dry-run exits successfully and emits counts with no writes', async t => {
  const context = await setup(t);
  await put(context.workspace, 'README.md', 'text');
  const execution = await runBundle(context.workspace, context.baseUrl, { 'INPUT_DRY-RUN': 'true' });
  assert.equal(execution.code, 0, execution.logs);
  assert.match(execution.logs, /would save README.md/);
  assert.match(execution.outputs, /synced-count<<[^\n]+\n0\n/);
  assert.match(execution.outputs, /skipped-count<<[^\n]+\n1\n/);
  assert.match(execution.outputs, /failed-count<<[^\n]+\n0\n/);
  assert.equal(context.writes.size, 0);
});
