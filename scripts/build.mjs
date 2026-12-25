import { build } from 'esbuild';
import { readFile, readdir, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const result = await build({
  entryPoints: ['src/index.ts'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  outfile: 'dist/index.js',
  legalComments: 'eof',
  metafile: true,
  write: false,
});

// Include the license texts of dependencies actually distributed in the bundle.
const roots = new Set();
for (const input of Object.keys(result.metafile.inputs)) {
  const match = input.match(/^(.*?node_modules\/(?:@[^/]+\/)?[^/]+)\//);
  if (match) roots.add(match[1]);
}
const notices = [];
for (const root of [...roots].sort()) {
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const names = (await readdir(root)).filter(name => /^(license|licence|notice|copying)(\.|$)/i.test(name)).sort();
  if (!names.length) throw new Error(`Missing license file for ${pkg.name}.`);
  notices.push(`${pkg.name}@${pkg.version}\n${(await Promise.all(names.map(name => readFile(path.join(root, name), 'utf8')))).join('\n')}`);
}
const artifacts = [
  ...result.outputFiles.map(file => ({ name: file.path, content: Buffer.from(file.contents) })),
  { name: 'dist/THIRD_PARTY_LICENSES.txt', content: Buffer.from(notices.join('\n\n').trimEnd() + '\n') },
];
if (process.argv.includes('--check')) {
  for (const artifact of artifacts) {
    if (!(await readFile(artifact.name)).equals(artifact.content)) throw new Error(`Stale bundle artifact: ${artifact.name}. Run npm run build.`);
  }
  console.log('Distribution artifacts match the source build.');
} else {
  await mkdir('dist', { recursive: true });
  for (const artifact of artifacts) await writeFile(artifact.name, artifact.content);
}
