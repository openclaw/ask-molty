# AGENTS.MD

Docs AI worker. Keep this repo about Ask Molty runtime, prompt, retrieval, auth,
and workspace export. Docs publishing lives in `openclaw/docs`; source docs live
in `openclaw/openclaw:docs/**`.

## Map

- Worker: `src/worker.ts`.
- Prompt: `src/prompt.ts`.
- Retrieval/VFS: `src/retrieval.ts`.
- Types: `src/types.ts`.
- Public GitHub refresh: `scripts/refresh-github.ts`, `.github/workflows/github-index.yml`, `scripts/github-index.test.mjs`.
- Workspace export: `scripts/export-workspace.ts`.
- Smoke: `scripts/smoke.ts`.

## Docs System

- Public docs host: `https://docs.openclaw.ai`.
- Chat route: `/ask-molty/*` to this Worker.
- Source docs flow: `openclaw/openclaw:docs/**` -> `docs-sync-publish.yml` -> `openclaw/docs` -> R2 -> Worker router.
- Ask Molty artifacts publish under `/ask-molty/`.
- Default artifact files: `docs-search.jsonl`, `source-search.jsonl`, `github-search.jsonl`, `workspace-manifest.json`, `workspace/**`.

## Workspace

- Exporter builds read-only `/workspace/{docs,source,github}` markdown files.
- Worker does not mount whole workspace per request; it loads indexes, ranks candidates, then mounts selected files.
- Docs are canonical. Source is implementation truth. GitHub issues/PRs are discussion/status evidence.
- Gitcrawl SQLite (`ASK_MOLTY_GITCRAWL_DB`) is for local workspace exports only. Hosted refresh uses public GitHub APIs and the built-in Actions token. Keep the Worker free of live issue API calls.
- Keep the manual default read-only and writes gated on main by `ASK_MOLTY_GITHUB_REFRESH`. Checkpoints must never be served. Verify staging before rotating live and previous assets. Preserve the original fallback and public JSONL route.
- Bootstrap open items, newest closures and a replay from before the first request. Use GitHub’s pagination cursor and preserve quota for other jobs. Publish verified states before spending spare quota on comment excerpts for the next run.
- Use first-record `dataAsOf` for the prompt. Missing dates mean outdated. Qualify states by date, warn after seven days and link current lists to GitHub. Keep the refresh byte cap below the stream limit and the list summary bounded.
- Source files use raw GitHub URLs for on-demand exact reads.

## Tools

- Model tools: `search_workspace`, `read_workspace`, `list_workspace`, `run_shell`.
- `run_shell` is fake/read-only only: `rg`, `grep`, `cat`, `head`, `ls`, `find`.
- No network, writes, pipes, redirects, process execution, or broad filesystem access.
- GitHub mirror paths are private implementation detail; final answers cite GitHub issue/PR URLs.

## Commands

- Install committed dependencies: `npm ci`.
- Check: `npm run check`. Run the offline refresh tests alone with `node --test scripts/github-index.test.mjs`.
- Export real workspace: `npm run export`.
- Deploy Worker: `npm run deploy`.
- Formatting: `npm run format`; check with `npm run format:check`.

## Change Rules

- Omit explanatory source comments by default. Use clear names and code to express intent. Test important invariants
  such as the retrieval facts given to the prompt.
- When removing comments, preserve documentation, licenses, legal notices, shebangs and machine-readable directives,
  including compiler, build, lint, type and coverage annotations. Remove blank lines and trailing spaces left by the
  deleted comments.
- Retrieval/tool/prompt behavior: update `src/retrieval.ts`, `src/worker.ts`, `src/prompt.ts`, and smoke/tests together when needed.
- Export schema changes: update `scripts/export-workspace.ts`, `src/types.ts`, `src/retrieval.ts`, and `scripts/smoke.ts`.
- Auth/session changes: keep GitHub verification and cookie signing server-side; never log secrets.
- New artifact paths: update `artifactUrls`, `wrangler.toml` vars, README, and smoke.
