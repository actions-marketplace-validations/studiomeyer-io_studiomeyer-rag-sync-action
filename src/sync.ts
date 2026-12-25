import { createHash } from 'node:crypto';
import { discoverFiles, isTextFile, parsePatterns, readText } from './files';
import { object } from './mcp';

type ToolArguments = Record<string, unknown>;

export interface RagClient {
  call(name: string, args: ToolArguments): Promise<unknown>;
}

interface DocumentEntry {
  documentId: string;
  revisionId: string;
  title: string;
  stateVersion: number;
  lifecycle: string;
}

export interface Counts {
  synced: number;
  skipped: number;
  failed: number;
}

export interface Logger {
  info(message: string): void;
  error(message: string): void;
}

function nonemptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`Invalid MCP ${field}.`);
  return value;
}

function positiveInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw new Error(`Invalid MCP ${field}.`);
  return value;
}

export async function listDocuments(client: RagClient): Promise<Map<string, DocumentEntry[]>> {
  const documents = new Map<string, DocumentEntry[]>();
  const cursors = new Set<string>();
  let cursor: string | null = null;
  do {
    const page = object(await client.call('list_documents', { limit: 100, ...(cursor ? { cursor } : {}) }), 'list_documents data');
    if (!Array.isArray(page.documents)) throw new Error('Invalid MCP list_documents documents.');
    for (const value of page.documents) {
      const entry = object(value, 'document entry');
      const doc: DocumentEntry = {
        documentId: nonemptyString(entry.documentId, 'documentId'),
        revisionId: nonemptyString(entry.revisionId, 'revisionId'),
        title: nonemptyString(entry.title, 'title'),
        stateVersion: positiveInteger(entry.stateVersion, 'stateVersion'),
        lifecycle: nonemptyString(entry.lifecycle, 'lifecycle'),
      };
      const matches = documents.get(doc.title) ?? [];
      matches.push(doc);
      documents.set(doc.title, matches);
    }
    if (page.nextCursor === null) break;
    cursor = nonemptyString(page.nextCursor, 'nextCursor');
    if (cursor.length > 512 || cursors.has(cursor)) throw new Error('Invalid or repeated MCP list_documents cursor.');
    cursors.add(cursor);
  } while (cursor !== null);
  return documents;
}

export async function fetchContent(client: RagClient, doc: DocumentEntry): Promise<string> {
  const chunks: string[] = [];
  let start = 0;
  while (true) {
    const page = object(await client.call('fetch', { documentId: doc.documentId, revisionId: doc.revisionId, start, maxChars: 64_000 }), 'fetch data');
    if (page.documentId !== doc.documentId || page.revisionId !== doc.revisionId || page.start !== start || typeof page.content !== 'string') {
      throw new Error('MCP fetch returned an unexpected document, revision or page.');
    }
    chunks.push(page.content);
    if (page.nextStart === null) return chunks.join('');
    const next = positiveInteger(page.nextStart, 'nextStart');
    if (next <= start) throw new Error('MCP fetch pagination did not advance.');
    start = next;
  }
}

export function idempotencyKey(operation: 'save' | 'revise', title: string, content: string, doc?: DocumentEntry): string {
  // The expected revision distinguishes a later edit back to previously used content.
  const data = JSON.stringify([operation, title, content, doc?.documentId, doc?.revisionId, doc?.stateVersion]);
  return `repo-docs-${createHash('sha256').update(data).digest('hex')}`;
}

function verifyWrite(value: unknown): void {
  const result = object(value, 'write data');
  nonemptyString(result.documentId, 'documentId');
  nonemptyString(result.revisionId, 'revisionId');
  nonemptyString(result.jobId, 'jobId');
  positiveInteger(result.stateVersion, 'stateVersion');
  nonemptyString(result.status, 'status');
}

export async function syncDocs(options: {
  workspace: string;
  paths: string;
  dryRun: boolean;
  client: RagClient;
  logger: Logger;
}): Promise<Counts> {
  const { workspace, paths, dryRun, client, logger } = options;
  const counts: Counts = { synced: 0, skipped: 0, failed: 0 };
  const { root, files, failures } = await discoverFiles(workspace, parsePatterns(paths));
  for (const failure of failures) {
    logger.error(`${failure.title}: ${failure.reason}`);
    counts.failed++;
  }
  const supported = files.filter(file => {
    if (isTextFile(file.title)) return true;
    logger.info(`Skipped ${file.title} (unsupported file type).`);
    counts.skipped++;
    return false;
  });
  if (supported.length === 0) return counts;

  let documents: Map<string, DocumentEntry[]>;
  try {
    documents = await listDocuments(client);
  } catch (error) {
    logger.error(`Cannot list archive documents: ${error instanceof Error ? error.message : 'Unknown error.'}`);
    counts.failed += supported.length;
    return counts;
  }
  for (const file of supported) {
    try {
      const content = await readText(root, file);
      const matches = documents.get(file.title) ?? [];
      if (matches.length > 1) throw new Error('Multiple archive documents share this title. Resolve the duplicate titles before syncing.');
      const existing = matches[0];
      if (existing && existing.lifecycle !== 'active') throw new Error('Matching archive document is not active. Resolve its lifecycle before syncing.');
      if (existing && await fetchContent(client, existing) === content) {
        logger.info(`Skipped ${file.title} (unchanged).`);
        counts.skipped++;
        continue;
      }
      if (dryRun) {
        logger.info(`Dry run: would ${existing ? 'revise' : 'save'} ${file.title}.`);
        counts.skipped++;
        continue;
      }
      if (existing) {
        verifyWrite(await client.call('revise_report', {
          documentId: existing.documentId,
          expectedRevision: existing.revisionId,
          expectedStateVersion: existing.stateVersion,
          content,
          reason: 'Repository documentation sync',
          idempotencyKey: idempotencyKey('revise', file.title, content, existing),
        }));
        logger.info(`Revised ${file.title}.`);
      } else {
        verifyWrite(await client.call('save_report', {
          title: file.title,
          content,
          idempotencyKey: idempotencyKey('save', file.title, content),
        }));
        logger.info(`Saved ${file.title}.`);
      }
      counts.synced++;
    } catch (error) {
      logger.error(`${file.title}: ${error instanceof Error ? error.message : 'Unknown error.'}`);
      counts.failed++;
    }
  }
  return counts;
}
