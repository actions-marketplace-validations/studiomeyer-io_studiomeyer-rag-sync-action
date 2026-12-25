import assert from 'node:assert/strict';
import { rename, symlink } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { DEFAULT_PATHS, discoverFiles, isTextFile, parsePatterns, readText } from '../src/files';
import { fixture, put } from './helpers';

test('default globs match nested and direct docs plus README; overlapping patterns are deduplicated', async t => {
  const { workspace } = await fixture(t);
  for (const name of ['README.md', 'docs/guide.md', 'docs/deep/guide.md', 'docs/file.txt', 'other.md', '.git/config.md']) {
    await put(workspace, name, name);
  }
  const selected = await discoverFiles(workspace, parsePatterns(`${DEFAULT_PATHS}, docs/guide.md`));
  assert.deepEqual(selected.files.map(file => file.title), ['README.md', 'docs/deep/guide.md', 'docs/guide.md']);
  assert.deepEqual(selected.failures, []);
  const expanded = await discoverFiles(workspace, parsePatterns('docs/**/*.{md,txt},other.md'));
  assert.deepEqual(expanded.files.map(file => file.title), ['docs/deep/guide.md', 'docs/file.txt', 'docs/guide.md', 'other.md']);
});

test('unsafe path patterns are rejected, including brace-expanded traversal and Windows paths', () => {
  for (const pattern of ['../outside.md', 'docs/../../outside.md', '/tmp/external.md', 'C:/outside.md', 'C:\\outside.md', '{..,docs}/guide.md', '{/tmp,docs}/guide.md', 'docs\\..\\outside.md']) {
    assert.throws(() => parsePatterns(pattern), /Unsafe path pattern/, pattern);
  }
});

test('symlinks escaping the workspace are rejected for files and directories', async t => {
  const { root, workspace } = await fixture(t);
  await put(root, 'outside/secret.md', 'outside content');
  await symlink(path.join(root, 'outside/secret.md'), path.join(workspace, 'escape.md'));
  await symlink(path.join(root, 'outside'), path.join(workspace, 'escape-dir'), 'dir');
  const found = await discoverFiles(workspace, parsePatterns('*.md,escape-dir/**/*.md'));
  assert.deepEqual(found.files, []);
  assert.equal(found.failures.length, 2);
  assert.ok(found.failures.every(failure => failure.reason.includes('escapes GITHUB_WORKSPACE')));
});

test('within-workspace symlinks are supported and cycles are rejected', async t => {
  const { workspace } = await fixture(t);
  await put(workspace, 'docs/guide.md', 'text');
  await symlink(path.join(workspace, 'docs'), path.join(workspace, 'alias'), 'dir');
  await symlink(workspace, path.join(workspace, 'docs', 'cycle'), 'dir');
  const found = await discoverFiles(workspace, parsePatterns('alias/**/*.md'));
  assert.deepEqual(found.files.map(file => file.title), ['alias/guide.md']);
  assert.equal(found.failures.length, 1);
  assert.match(found.failures[0].reason, /cycle/);
  assert.equal(await readText(found.root, found.files[0]), 'text');
});

test('readText checks containment again, even if a discovered file becomes an escaping symlink', async t => {
  const { root, workspace } = await fixture(t);
  await put(workspace, 'guide.md', 'text');
  await put(root, 'private.md', 'private');
  const found = await discoverFiles(workspace, parsePatterns('guide.md'));
  await rename(path.join(workspace, 'guide.md'), path.join(workspace, 'guide-original.md'));
  await symlink(path.join(root, 'private.md'), path.join(workspace, 'guide.md'));
  await assert.rejects(readText(found.root, found.files[0]), /escapes GITHUB_WORKSPACE/);
});

test('UTF-8 byte limit, invalid UTF-8, empty content and title limit are enforced', async t => {
  const { workspace } = await fixture(t);
  const titles = ['large.md', 'invalid.md', 'empty.md', `docs/${'a'.repeat(198)}.md`, ' padded.md'];
  await put(workspace, titles[0], 'é'.repeat(524_289));
  await put(workspace, titles[1], Buffer.from([0xff]));
  await put(workspace, titles[2], '');
  await put(workspace, titles[3], 'text');
  await put(workspace, titles[4], 'text');
  const found = await discoverFiles(workspace, parsePatterns('**/*.md'));
  const expected = [/1 MiB/, /UTF-8/, /empty/, /200 characters/, /whitespace/];
  for (const [index, title] of titles.entries()) {
    await assert.rejects(readText(found.root, found.files.find(file => file.title === title)!), expected[index]);
  }
});

test('UTF-8 text preserves BOM, CRLF and non-ASCII characters', async t => {
  const { workspace } = await fixture(t);
  const content = '\ufeffFirst\r\nNürnberg 😀\r\n';
  await put(workspace, 'README.md', content);
  const found = await discoverFiles(workspace, parsePatterns('README.md'));
  assert.equal(await readText(found.root, found.files[0]), content);
  assert.equal(isTextFile('docs/guide.MARKDOWN'), true);
  assert.equal(isTextFile('docs/guide.txt'), true);
  assert.equal(isTextFile('docs/image.png'), false);
});
