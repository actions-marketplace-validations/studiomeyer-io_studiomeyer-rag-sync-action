[English](README.md) | [Deutsch](README.de.md)

# StudioMeyer RAG Docs Sync

Sync Markdown and text documentation from a GitHub repository to your [StudioMeyer RAG](https://studiomeyer.io/en/services/rag) archive. The action creates documents by repository-relative path, revises changed documents and skips unchanged content. It uses the public Model Context Protocol (MCP) endpoint.

## Quick start

1. Create a service key (`rags_...`) with write permission in your StudioMeyer RAG archive. The key is bound to that archive.
2. In your GitHub repository, open **Settings → Secrets and variables → Actions** and add the key as a repository secret named `STUDIOMEYER_RAG_API_KEY`.
3. Create `.github/workflows/rag-docs.yml` with the following content. Adjust `main` and the path patterns to your repository.

```yaml
name: Sync docs to StudioMeyer RAG
on:
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read

concurrency:
  group: studiomeyer-rag-docs-${{ github.ref }}
  cancel-in-progress: false

jobs:
  sync-docs:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6
        with:
          persist-credentials: false
      - uses: studiomeyer-io/studiomeyer-rag-sync-action@v1
        with:
          api-key: ${{ secrets.STUDIOMEYER_RAG_API_KEY }}
          paths: |
            docs/**/*.md
            README.md
```

Run the workflow manually to sync the existing documentation. Set `dry-run: 'true'` on the sync step to preview its changes. Use a dedicated archive for each repository to avoid collisions between identical relative paths in different repositories.

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `api-key` | Yes | | Archive service key with write scope (`rags_...`). Store it as a GitHub secret. |
| `paths` | No | `docs/**/*.md`, `README.md` | Repository-relative glob patterns separated by newlines or commas. Use `/` as the separator. |
| `base-url` | No | `https://rag.studiomeyer.io` | MCP service origin. Use HTTPS. HTTP is accepted for loopback testing. |
| `dry-run` | No | `false` | Read the archive and show planned saves and revisions without writing. Requires the archive key. |

## Outputs

| Output | Description |
| --- | --- |
| `synced-count` | Number of files successfully accepted by RAG as new documents or revisions. Always `0` in dry-run mode. |
| `skipped-count` | Number of unchanged files, unsupported file types and dry-run changes. |
| `failed-count` | Number of files or paths that failed validation or synchronization. A positive count fails the action. Invalid action configuration also fails the action. |

## How synchronization works

- Supported files are non-empty, valid UTF-8 `.md`, `.markdown` and `.txt` files (up to 1 MiB per file). Other file types selected by the globs are counted as skipped. The root `.git` entry is excluded.
- RAG document titles are paths relative to the repository, such as `docs/guide.md`. Titles must fit within 200 characters and have no leading or trailing whitespace. Paths escaping the workspace, including through symlinks, fail validation.
- All pages of `list_documents` are read. New titles are saved with `save_report`. For a single active matching title, all pages of `fetch` are read and compared with the local text. Changed content is sent with `revise_report`, using the expected revision and state version to protect against concurrent updates.
- Multiple documents with the same title or a single inactive matching document cause a failure for that file. Resolve the matching documents in the archive and rerun. Revision conflicts fail the file and can be retried in a new run.
- Removed or renamed repository files remain in the archive under their original titles. The action never deletes or archives documents.
- Requests retry network failures, HTTP 429 and server errors with bounded backoff and respect `Retry-After` within a 60-second retry-delay limit. Writes use deterministic idempotency keys so that retrying the same operation is safe. A successful write means RAG accepted the operation. Indexing may finish asynchronously.

Dry-run mode performs the same local validation, archive listing and content comparisons. It logs which files would be saved or revised and counts those files as skipped.

## Privacy and security

StudioMeyer RAG is hosted at Hetzner in Nuremberg, Germany (EU). The action sends the selected documentation files to the archive associated with your service key. Choose the paths carefully and keep credentials and sensitive files out of the selected documentation. The key is masked in GitHub Actions logs, requests use Bearer authentication over HTTPS, and redirects are refused. The action collects no telemetry.

Learn more at [studiomeyer.io/en/services/rag](https://studiomeyer.io/en/services/rag).

## Development

Node.js 20 or later is required for local development. The committed `dist/index.js` is bundled for the action runtime, so workflow users do not need to install dependencies.

```sh
npm ci
npm run build
npm test
```

Tests use an isolated local MCP mock server. `npm test` also checks that the distribution artifacts match a fresh build of the source.

## License

[MIT](LICENSE). Bundled dependencies are credited in [dist/THIRD_PARTY_LICENSES.txt](dist/THIRD_PARTY_LICENSES.txt).
