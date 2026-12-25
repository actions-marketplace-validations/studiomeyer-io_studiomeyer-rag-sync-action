import * as core from '@actions/core';
import { DEFAULT_PATHS } from './files';
import { DEFAULT_BASE_URL, McpClient } from './mcp';
import { Counts, syncDocs } from './sync';

async function run(): Promise<void> {
  const apiKey = core.getInput('api-key');
  if (apiKey) core.setSecret(apiKey);
  // Redact before giving text to the runner, including paths and unexpected errors.
  const redact = (message: string): string => {
    const masked = apiKey ? message.split(apiKey).join('***') : message;
    return masked.replace(/[\u0000-\u001f\u007f]/g, ' ');
  };
  const counts: Counts = { synced: 0, skipped: 0, failed: 0 };
  try {
    if (!apiKey || !apiKey.startsWith('rags_') || apiKey.length <= 5 || /\s/.test(apiKey)) {
      throw new Error('Provide an archive service key (rags_...) via the api-key input.');
    }
    const workspace = process.env.GITHUB_WORKSPACE;
    if (!workspace) throw new Error('GITHUB_WORKSPACE is required.');
    const dryRun = core.getInput('dry-run') ? core.getBooleanInput('dry-run') : false;
    const client = new McpClient(core.getInput('base-url') || DEFAULT_BASE_URL, apiKey);
    const result = await syncDocs({
      workspace,
      paths: core.getInput('paths') || DEFAULT_PATHS,
      dryRun,
      client,
      logger: {
        info: message => core.info(redact(message)),
        error: message => core.error(redact(message)),
      },
    });
    Object.assign(counts, result);
    core.info(`Synced ${counts.synced}, skipped ${counts.skipped}, failed ${counts.failed}.`);
    if (counts.failed > 0) core.setFailed(`${counts.failed} file(s) or path(s) failed to sync.`);
  } catch (error) {
    core.setFailed(redact(error instanceof Error ? error.message : 'Unknown sync error.'));
  } finally {
    core.setOutput('synced-count', counts.synced);
    core.setOutput('skipped-count', counts.skipped);
    core.setOutput('failed-count', counts.failed);
  }
}

void run();
