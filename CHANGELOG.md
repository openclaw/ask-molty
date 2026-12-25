# Changelog

## Unreleased

- Schedule weekly dependency updates with seven-day cooldowns for npm and GitHub Actions.

- Retry temporary GitHub server errors on issue and PR pages without advancing the scan cursor.
- Publish GitHub states after scanning open items and recent closures. Fill comment excerpts over later runs without delaying state updates.
- Handle out-of-order PR update timestamps during GitHub backfill without skipping intervening threads.
- Date GitHub status answers, flag stale or undated snapshots and link to live searches. Add an opt-in hourly refresh of public issues, PRs and comments with a resumable backfill and bounded Worker retrieval.
- Restart an expired OpenClaw ID sign-in once, offer **Sign in again** after a failure, and distinguish expiry, cancellation and other errors with stable codes on sign-in pages and in API responses.

## 0.2.3 - 2026-12-22

**Highlights:** Fix data loss in v0.2.0, v0.2.1, and v0.2.2. An empty `ASK_MOLTY_OUT_DIR` deleted the current working directory, and `--help` started an export (#50).

Upgrade before running the exporter. Unset `ASK_MOLTY_OUT_DIR` to use the default output directory or point it at a dedicated export directory.

- Reject blank export settings and unsafe output locations before replacing a workspace. Export and smoke help now exit without running the command.
- Reject blank workspace filters and file arguments, and return usage for all six read-only shell commands with `--help`.
- Use the stable TypeScript 7 compiler for Worker and script checks.

## 0.2.2 - 2026-12-21

**Highlights:** Large Gitcrawl workspaces now export without hitting command-line limits. Worker tooling updates include six security fixes.

- Fix workspace exports that failed with `E2BIG` when Gitcrawl contained too many thread IDs for a single SQLite command-line argument.
- Update Worker tooling to resolve six findings from `npm audit`, five rated high and one moderate (#45).
- Require a seven-day release age for new npm dependency resolutions.

Thanks @vincentkoc for the dependency safeguard and the retrieval regression test (#48, #41).

## 0.2.1 - 2026-12-05

**Highlights:** Avoid duplicate answer generation, improve retrieval and sign-in recovery, and reject compromised certificate keys.

- Reuse completed tool-loop answers instead of generating them twice, while keeping streamed fallback answers and making refusals visible without another model request.

- Reject compromised certificate keys in the local Worker runtime and show a retryable sign-in error when OpenClaw ID cannot be reached securely, without creating a session. Thanks @joshavant (#32).

- Recover from non-object model tool arguments and time out stalled OpenClaw ID token bodies instead of leaving sign-in pending.
- Read GitHub search results by their displayed URLs and preserve later JSONL records when indexes arrive in large network chunks.

- Retain Worker warning and error logs for diagnosing chat failures, with request query strings redacted and routine invocation logging disabled.

- Pin the shared source-release workflow to a reviewed commit with complete release listing and exact-byte draft retry checks.

- Preserve the native GitHub Actions job budget for CodeQL scans.

- Batch main CodeQL analysis weekly while preserving PR and manual scans.

## 0.2.0 - 2026-09-14

**Highlights:** More reliable streamed answers, recovery from stalled requests, and OpenClaw ID sign-in.

- Stream answers progressively with compact GitHub issue, PR, commit, and source citations instead of exposing workspace mirror paths.
- Sign in through OpenClaw ID with host-scoped docs sessions while continuing to accept existing GitHub session cookies.
- Support same-origin chat, sign-in, and GET/HEAD session checks across supported docs hosts, with trusted-origin checks and a dedicated session-signing secret.
- Publish the GitHub search index on the docs domain and mount individual GitHub records for more focused retrieval.
- Keep streamed answers flowing when GitHub source paths contain malformed percent escapes, while preserving readable labels and line anchors. Thanks @SebTardif (#20).
- Keep streamed answers flowing past malformed JSON and non-text SSE events. Thanks @SebTardif (#10).
- Bound stalled OpenAI chat and tool requests without cutting off healthy long-running answer streams. Thanks @SebTardif (#8).
- Recover from stalled docs, source, and GitHub retrieval requests instead of leaving chats pending. Thanks @SebTardif (#15).
- Keep source and GitHub context available during docs outages, with R2-backed docs retrieval and public-host fallbacks. Thanks @vyctorbrzezowski.
- Bound stalled OpenClaw ID token exchanges and show a retryable verification timeout. Thanks @SebTardif (#14).
- Show the verification error page for malformed OIDC token JSON, null payloads, and non-string tokens. Thanks @SebTardif (#16).
- Bound stalled public artifact proxy fetches and return a retryable timeout. Thanks @SebTardif (#18).
- Keep workspace exports reliable for large source indexes (#6).
- Limit oversized corpus, index, and raw source reads while preserving multibyte source context. Thanks @SebTardif (#9).
- Refresh Cloudflare Worker tooling, type definitions, linting, formatting, and CI actions; document the current OpenClaw ID setup.
