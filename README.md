# Ask Molty

![Ask Molty banner](docs/assets/readme-banner.jpg)

Ask Molty answers questions about OpenClaw using documentation, source code, and GitHub discussions. This repository contains the Cloudflare Worker behind `docs-chat.openclaw.ai`, its prompt and tools, and the workspace exporter. [openclaw/docs](https://github.com/openclaw/docs) publishes the docs.

## Architecture

`scripts/export-workspace.ts` builds a flat, read-only workspace:

```text
dist/ask-molty/
  docs-search.jsonl
  source-search.jsonl
  github-search.jsonl
  workspace-manifest.json
  workspace/
    docs/*.md
    source/*.md
    github/*.md
```

The Worker does deterministic candidate retrieval, mounts the best docs/source/GitHub files into a small in-memory workspace, then lets the model call:

- `search_workspace`
- `read_workspace`
- `list_workspace`
- `run_shell`

Docs are canonical. Source is implementation truth. GitHub issues/PRs are discussion and status evidence.

GitHub URLs returned by workspace search and listing can be passed directly to
`read_workspace`. Retrieval processes JSONL records independently of network chunk
sizes, within the existing index byte and unfinished-line limits.

Completed tool-loop answers are returned directly, without a second model request.
Empty or incomplete results and the four-round tool limit still use a final streamed
answer. Tool-loop refusals are returned directly; content-filtered results show an error without
another model request.

Answers compact GitHub citations into readable links. If a source path has
malformed percent encoding, its label keeps the raw path and the answer continues.

`run_shell` is deliberately fake and read-only. It supports `rg`, `grep`, `cat`, `head`, `ls`, and `find` over mounted files only. No pipes, redirects, writes, network, or process execution.

Malformed JSON, non-object arguments and blank filters return a recoverable tool error.
Omit the search kind or list prefix to include all mounted files. The six read-only
shell commands accept `--help` and print usage without reading files. Omit the optional
path prefix on `rg`, `grep`, `ls` or `find` to use the entire mounted workspace.

## Local Build

Use Node.js 24.24.0 and npm to run the Worker checks without local repositories or a Gitcrawl database.

```bash
npm ci
npm run build
npm run lint
npm run format:check
ASK_MOLTY_SKIP_EXPORT_SMOKE=1 npm run smoke
```

Use npm 11.19.1 or later when refreshing `package-lock.json`. New registry
resolutions must be at least seven days old. Verify a refreshed lockfile with
`npm ci`.

For the full `npm run check`, install `sqlite3` and provide a docs mirror, source checkout and Gitcrawl database. The exporter defaults to sibling/local paths:

- docs mirror: `../docs-openclaw`
- OpenClaw source: `../clawdbot5`
- gitcrawl store DB: `~/.config/gitcrawl/stores/gitcrawl-store/data/openclaw__openclaw.sync.db`

Override with:

```bash
ASK_MOLTY_DOCS_REPO=../docs-openclaw \
ASK_MOLTY_SOURCE_REPO=../clawdbot5 \
ASK_MOLTY_GITCRAWL_DB=~/.config/gitcrawl/stores/gitcrawl-store/data/openclaw__openclaw.sync.db \
npm run export
```

Use `npm run export -- --help` for settings or `npm run export -- --version` for the package version. Omit an override to use its default.
Blank values fail before export. Set `ASK_MOLTY_OUT_DIR` to a dedicated empty directory or an
earlier Ask Molty export. The exporter builds a replacement next to the output directory
before swapping it into place. Keep the parent writable and allow space for both copies.
Modified Markdown under `workspace/` and unrelated files stop replacement. The three JSONL
search indexes and the manifest are generated metadata. Every export rebuilds them, so keep
manual edits in the source documents.
`ASK_MOLTY_MAX_SOURCE_BYTES` accepts nonnegative integers.

The exporter filters Gitcrawl threads and related comments, files, and commits by repository inside SQLite. Large exports no longer need to pass every thread ID on the command line. The Worker reads the JSONL indexes and mounts only the best matches.

The public `/ask-molty/github-search.jsonl` proxy gives uncached upstream requests
60 seconds to return headers. A header timeout returns HTTP 504 with public CORS
headers so browser clients can read the failure and retry. The deadline ends when
headers arrive; it does not limit the artifact body's download time.

## Deploy

The Worker expects `OPENAI_API_KEY` as a Cloudflare Worker secret. The default model is
[`chat-latest`](https://developers.openai.com/api/docs/models/chat-latest), a moving alias
for the latest Instant model used in ChatGPT.

Docs chat signs in through OpenClaw ID:

- `OPENCLAW_ID_ISSUER` defaults to `https://id.openclaw.ai/api/auth`.
- Set `OPENCLAW_ID_CLIENT_ID` and the `OPENCLAW_ID_CLIENT_SECRET` Worker secret for the registered confidential client.
- Register `/ask-molty/auth/oidc-callback` on each supported docs host as a redirect URI. Sessions are scoped to the host where sign-in completes.
- Wrangler routes `/ask-molty/*` on `docs.openclaw.ai` and `documentation.openclaw.ai` to this Worker. There is no Worker route on `docs.clawhub.ai`. Existing GitHub session cookies remain valid until they expire.
- OpenClaw docs and source retrieval read from the durable `openclaw-docs` R2 bucket, with the
  public docs host as fallback.
- Set `ASK_MOLTY_AUTH_SECRET` as a Worker secret to sign docs-only session cookies and sign-in state. It is required outside local development.

If sign-in takes longer than 10 minutes, the Worker restarts it once on the same
host and preserves the validated return URL. It discards the expired attempt's
code. If the second attempt expires or verification fails, **Sign in again**
starts a fresh attempt when the return URL is valid.

Sign-in errors show a stable code. Requests with `Accept: application/json`
receive the same `code` and `error` message. For `provider_error`, the optional
`provider_error` field contains the issuer's short error identifier. A cancelled
sign-in reports `access_denied`. Only a second expiry reports `signin_state_expired`.

Chat and session API errors also include `code`. An expired session reports
`session_expired`, while a missing or invalid session reports `signin_required`.
Both return HTTP 401. HEAD session checks still return no body.

OpenClaw ID token exchanges have a 60-second deadline covering both response
headers and the token body. A stalled exchange shows a retryable verification
timeout without creating a session. Other token-exchange connection failures show a
retryable verification error with guidance to have the docs operator check the
issuer configuration, availability, and certificate chain. These failures do not
create a session or bypass TLS verification.

```bash
npm run deploy
```

Worker logs retain custom warnings, errors, and uncaught exceptions at full sampling.
Per-request invocation logs and tracing are disabled to limit routine traffic volume;
request URL query strings are redacted. Existing chat failures log the public error
message; this change adds no prompt, answer, or credential logging. It takes effect after Worker deployment;
it cannot recover errors from periods when logging was disabled.
