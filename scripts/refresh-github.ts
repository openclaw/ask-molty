import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { SearchRecord } from "../src/types";

const repo = "openclaw/openclaw";
const sourceApi = "https://api.github.com/repos/" + repo;
const releaseApi = "https://api.github.com/repos/openclaw/ask-molty/releases";
const uploads = "https://uploads.github.com/repos/openclaw/ask-molty/releases";
const original = "github-search.jsonl";
const live = "github-search-live.jsonl";
const previous = "github-search-previous.jsonl";
type ScanCursor = {
  phase: "open" | "closed" | "all";
  since: number;
  after?: string;
  pulls?: { page: number; cutoff: string; checked?: number[] };
};
type Checkpoint = { baseId: number; text: string; digest: string };
const maxRequests = 800;
const reserve = 200;
const publicationBudget = 10;
const hour = 3_600_000;
const overlap = 5 * 60_000;
const target = 25_000;
export const maxBytes = 22_000_000;

type RecordRow = SearchRecord & {
  number: number;
  commentCount: number;
  pendingComments?: number;
  pendingMerge?: boolean;
  removed?: true;
  checkedThrough?: number;
  scanCursor?: ScanCursor;
  updatedAt: string;
  state: "open" | "closed";
};
type Asset = { id: number; name: string; size: number; digest: string; state: string };
type Issue = {
  number: number;
  title: string;
  body: string | null;
  labels: { name: string }[];
  state: "open" | "closed";
  updated_at: string;
  closed_at: string | null;
  pull_request?: { merged_at?: string | null };
  comments: number;
};
type Comment = { user: { login: string } | null; body: string };
type Request = (url: string, init?: RequestInit) => Promise<Response>;
class RetryableError extends Error {}
class RateLimitError extends RetryableError {}

function validDate(value: unknown): value is string {
  return (
    typeof value === "string" &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().replace(".000Z", "Z") === value
  );
}

function paths(number: number, pr: boolean) {
  const workspacePath =
    "/workspace/github/" + String(Math.floor(number / 1000)).padStart(3, "0") + ".md";
  return {
    workspacePath,
    path: workspacePath + "#" + (pr ? "pr-" : "issue-") + number,
    url: "https://github.com/" + repo + (pr ? "/pull/" : "/issues/") + number,
  };
}

function strings(value: unknown) {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function checkRow(row: RecordRow, legacy: boolean) {
  const expected = paths(row.number, !!row.url?.includes("/pull/"));
  if (
    row.kind !== "github" ||
    !Number.isSafeInteger(row.number) ||
    row.number < 1 ||
    row.url !== expected.url ||
    row.path !== expected.path ||
    row.workspacePath !== expected.workspacePath ||
    typeof row.title !== "string" ||
    !row.title.trim() ||
    typeof row.search !== "string" ||
    !row.search.trim() ||
    !strings(row.labels) ||
    !strings(row.files) ||
    !["open", "closed"].includes(row.state)
  )
    throw new Error("Invalid GitHub record");
  if (legacy) return;
  if (
    !Number.isSafeInteger(row.commentCount) ||
    row.commentCount < 0 ||
    (row.pendingComments !== undefined &&
      (row.pendingComments !== row.commentCount || row.pendingComments < 1)) ||
    (row.removed !== undefined && row.removed !== true) ||
    (row.pendingMerge !== undefined &&
      (row.pendingMerge !== true || row.state !== "closed" || !row.url.includes("/pull/"))) ||
    !validDate(row.updatedAt) ||
    (row.state === "open" ? row.closedAt !== null : !validDate(row.closedAt)) ||
    (row.mergedAt !== null &&
      (!validDate(row.mergedAt) || row.state !== "closed" || !row.url.includes("/pull/")))
  )
    throw new Error("Invalid GitHub state dates");
}

export function validateIndex(text: string, legacy = false) {
  if (Buffer.byteLength(text) > maxBytes) throw new Error("Oversize GitHub index");
  const rows = new Map<number, RecordRow>();
  let newest = 0;
  let asOf: string | undefined;
  let scanCursor: ScanCursor | undefined;
  let checkedThrough = 0;
  for (const line of text.trimEnd().split("\n")) {
    const row: RecordRow = JSON.parse(line);
    checkRow(row, legacy);
    if (!rows.size) {
      asOf = row.dataAsOf;
      scanCursor = row.scanCursor;
      checkedThrough = row.checkedThrough ?? 0;
      if (!Number.isSafeInteger(checkedThrough) || checkedThrough < 0)
        throw new Error("Invalid reconciliation cursor");
    }
    if (rows.has(row.number)) throw new Error("Duplicate GitHub number");
    if (!legacy) newest = Math.max(newest, Date.parse(row.updatedAt));
    delete row.dataAsOf;
    delete row.checkedThrough;
    delete row.scanCursor;
    rows.set(row.number, row);
  }
  if (!legacy && (!validDate(asOf) || Date.parse(asOf) !== newest))
    throw new Error("Invalid GitHub watermark");
  if (
    scanCursor !== undefined &&
    (!Number.isSafeInteger(scanCursor?.since) ||
      scanCursor.since <= 0 ||
      !["open", "closed", "all"].includes(scanCursor.phase) ||
      (scanCursor.pulls !== undefined &&
        (scanCursor.phase !== "closed" ||
          !validDate(scanCursor.pulls?.cutoff) ||
          !Number.isSafeInteger(scanCursor.pulls.page) ||
          scanCursor.pulls.page < 1 ||
          (scanCursor.pulls.checked !== undefined &&
            (!Array.isArray(scanCursor.pulls.checked) ||
              scanCursor.pulls.checked.length > 100 ||
              !scanCursor.pulls.checked.every(Number.isSafeInteger))))) ||
      (scanCursor.after !== undefined &&
        (typeof scanCursor.after !== "string" || !scanCursor.after)))
  )
    throw new Error("Invalid GitHub scan cursor");
  return { rows, newest, checkedThrough, scanCursor };
}

export function checkProgress(
  count: number,
  before: number,
  newest: number,
  prior: number,
  complete: boolean,
  now: number,
  madeProgress = false,
) {
  if (count < before * 0.95 || (complete && count < target * 0.95))
    throw new Error("GitHub index shrank unexpectedly");
  if (
    newest < prior ||
    newest > now + 60_000 ||
    (complete ? newest < now - 24 * hour : newest === prior && !madeProgress)
  )
    throw new Error("Stale or regressing GitHub watermark");
}

function excerpt(text: string, bytes: number) {
  const compact = text.replace(/\s+/g, " ").trim();
  return Buffer.from(compact)
    .subarray(0, bytes)
    .toString()
    .replace(/\uFFFD$/, "");
}

function toRecord(issue: Issue): RecordRow {
  const pr = issue.pull_request;
  const row: RecordRow = {
    kind: "github",
    ...paths(issue.number, !!pr),
    number: issue.number,
    commentCount: issue.comments,
    title: issue.title,
    state: issue.state,
    updatedAt: issue.updated_at,
    closedAt: issue.closed_at,
    mergedAt: pr?.merged_at ?? null,
    labels: issue.labels.slice(0, 6).map((label) => label.name),
    files: [],
    search: excerpt(issue.body ?? "", issue.comments ? 288 : 320) || issue.title,
  };
  if (issue.comments) row.pendingComments = issue.comments;
  if (pr && issue.state === "closed" && pr.merged_at === undefined) row.pendingMerge = true;
  checkRow(row, false);
  return row;
}

async function readPage(request: Request, { phase, since, after }: ScanCursor) {
  const url = new URL(sourceApi + "/issues");
  url.search = new URLSearchParams({
    state: phase,
    sort: "updated",
    direction: phase === "closed" ? "desc" : "asc",
    ...(phase === "all" ? { since: new Date(since).toISOString().replace(".000Z", "Z") } : {}),
    per_page: "100",
    ...(after ? { after } : {}),
  }).toString();
  const response = await request(url.href);
  const issues: Issue[] = await response.json();
  if (!Array.isArray(issues) || issues.length > 100) throw new Error("Invalid issues page");
  for (const issue of issues) {
    if (
      !validDate(issue.updated_at) ||
      !Number.isSafeInteger(issue.comments) ||
      issue.comments < 0 ||
      (issue.body !== null && typeof issue.body !== "string")
    )
      throw new Error("Invalid issue in GitHub page");
  }
  const links = response.headers.get("link") ?? "";
  const next = links.match(/<([^>]+)>;\s*rel="next"/)?.[1];
  const cursor = next ? new URL(next).searchParams.get("after") : null;
  if (links.includes('rel="next"') && (!cursor || !issues.length || cursor === after))
    throw new Error("Incomplete GitHub pagination");
  return { batch: issues.map(toRecord), cursor };
}

// The issues feed orders PRs by issue activity, which can precede the PR update.
async function checkClosedPulls(
  request: Request,
  rows: Map<number, RecordRow>,
  { page, cutoff, checked = [] }: NonNullable<ScanCursor["pulls"]>,
  remaining: () => number,
) {
  const response = await request(
    sourceApi + "/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=" + page,
  );
  const pulls: { number: number; updated_at: string }[] = await response.json();
  if (!Array.isArray(pulls) || pulls.length > 100) throw new Error("Invalid pull request page");
  const seen = new Set(checked);
  for (const pr of pulls) {
    if (!validDate(pr.updated_at) || !Number.isSafeInteger(pr.number) || pr.number < 1)
      throw new Error("Invalid pull request");
    if (pr.updated_at < cutoff || rows.has(pr.number) || seen.has(pr.number)) continue;
    if (remaining() <= publicationBudget) return { page, cutoff, checked: [...seen].slice(-100) };
    seen.add(pr.number);
    const detail = await request(sourceApi + "/issues/" + pr.number, { redirect: "manual" });
    if (removed(detail)) continue;
    const issue: Issue = await detail.json();
    if (issue.number !== pr.number || !issue.pull_request)
      throw new Error("Unconfirmed pull request");
    rows.set(pr.number, toRecord(issue));
  }
  return pulls.length === 100 && pulls.some((pr) => pr.updated_at >= cutoff)
    ? { page: page + 1, cutoff }
    : undefined;
}

function removed(response: Response) {
  return [301, 404, 410].includes(response.status);
}

async function reconcile(
  request: Request,
  rows: Map<number, RecordRow>,
  after: number,
  remaining: () => number,
) {
  const pending = [...rows.keys()].filter((number) => number > after).sort((a, b) => a - b);
  for (const number of pending.slice(0, 100)) {
    if (remaining() <= publicationBudget) return after;
    after = number;
    const response = await request(sourceApi + "/issues/" + number, { redirect: "manual" });
    if (removed(response)) {
      await response.body?.cancel();
      rows.delete(number);
      continue;
    }
    const issue: Issue & { html_url: string } = await response.json();
    if (!issue.html_url || issue.number !== number) throw new Error("Unconfirmed GitHub identity");
    const stored = rows.get(number)!;
    if (issue.html_url !== stored.url) rows.delete(number);
    else if (issue.updated_at === stored.updatedAt && issue.comments !== stored.commentCount)
      rows.set(number, toRecord(issue));
  }
  return pending.length > 100 ? pending[99]! : 0;
}

async function resolveMerge(request: Request, row: RecordRow) {
  const response = await request(sourceApi + "/pulls/" + row.number, { redirect: "manual" });
  if (removed(response)) return false;
  const pr: { merged_at: string | null } = await response.json();
  if (pr.merged_at !== null && !validDate(pr.merged_at))
    throw new Error("Unconfirmed GitHub merge status");
  row.mergedAt = pr.merged_at;
  delete row.pendingMerge;
  return true;
}

function withComments(body: string, comments: string[]) {
  return [excerpt(body, 320 - 48 * comments.length), ...comments].join("\n");
}

async function fillComments(request: Request, row: RecordRow, retry = true): Promise<boolean> {
  if (row.pendingComments) {
    const comments: Comment[] = [];
    const lastPage = Math.ceil(row.pendingComments / 100);
    for (let page = lastPage; page >= Math.max(1, lastPage - 1) && comments.length < 4; page--) {
      const response = await request(
        sourceApi + "/issues/" + row.number + "/comments?per_page=100&page=" + page,
        { redirect: "manual" },
      );
      if (removed(response)) return false;
      const items: Comment[] = await response.json();
      if (!Array.isArray(items) || items.length > 100)
        throw new Error("Incomplete GitHub comments");
      if (items.length !== Math.min(100, row.pendingComments - (page - 1) * 100)) {
        if (!retry) throw new Error("Incomplete GitHub comments");
        const current = await request(sourceApi + "/issues/" + row.number, { redirect: "manual" });
        if (removed(current)) return false;
        const { comments: count }: Issue = await current.json();
        if (!Number.isSafeInteger(count) || count < 0 || count === row.pendingComments)
          throw new Error("Incomplete GitHub comments");
        row.commentCount = count;
        if (count) row.pendingComments = count;
        else delete row.pendingComments;
        return fillComments(request, row, false);
      }
      comments.unshift(...items);
    }
    const latest = comments.slice(-4).reverse();
    row.search = withComments(
      row.search,
      latest.map((comment) =>
        excerpt((comment.user?.login ?? "unknown") + ": " + comment.body, 48),
      ),
    );
    delete row.pendingComments;
  }
  checkRow(row, false);
  return true;
}

function encode(selected: RecordRow[], checkedThrough: number, scanCursor?: ScanCursor) {
  if (!selected.length) throw new Error("Empty GitHub index");
  const dataAsOf = selected.reduce(
    (latest, row) => (row.updatedAt > latest ? row.updatedAt : latest),
    "",
  );
  const text =
    selected
      .map((row, i) =>
        JSON.stringify(i === 0 ? { ...row, dataAsOf, checkedThrough, scanCursor } : row),
      )
      .join("\n") + "\n";
  const { newest } = validateIndex(text);
  return { text, newest };
}

async function scanPage(
  request: Request,
  rows: Map<number, RecordRow>,
  scan: ScanCursor,
  remaining: () => number,
): Promise<ScanCursor | undefined> {
  if (scan.pulls) {
    const pulls = await checkClosedPulls(request, rows, scan.pulls, remaining);
    return pulls ? { ...scan, pulls } : { phase: "all", since: scan.since };
  }
  const { batch, cursor } = await readPage(request, scan);
  for (const row of batch) {
    const priorRow = rows.get(row.number);
    if (priorRow && priorRow.updatedAt > row.updatedAt) continue;
    if (priorRow?.commentCount && row.commentCount >= priorRow.commentCount) {
      row.search = withComments(row.search, priorRow.search.split("\n").slice(1, 5));
    }
    if (
      priorRow?.updatedAt === row.updatedAt &&
      priorRow.state === row.state &&
      priorRow.title === row.title &&
      priorRow.closedAt === row.closedAt &&
      priorRow.commentCount === row.commentCount &&
      priorRow.search === row.search &&
      (row.pendingMerge || priorRow.mergedAt === row.mergedAt)
    )
      continue;
    rows.set(row.number, row);
  }
  // PR timestamps can be later than subsequent rows in GitHub's issues feed.
  const verified =
    scan.phase === "closed" && rows.size >= target && cursor
      ? [...rows.values()].filter((row) => !row.pendingMerge)
      : [];
  if (verified.length >= target) {
    const cutoff = verified
      .filter((row) => row.state === "closed")
      .map((row) => row.updatedAt)
      .sort()[0]!;
    return { phase: "closed", since: scan.since, pulls: { page: 1, cutoff } };
  }
  if (cursor) return { ...scan, after: cursor };
  if (scan.phase === "open")
    return { phase: rows.size >= target ? "all" : "closed", since: scan.since };
  if (scan.phase === "closed") return { phase: "all", since: scan.since };
  return undefined;
}

export async function update(
  request: Request,
  rows: Map<number, RecordRow>,
  prior: number,
  {
    started = Date.now(),
    checkedThrough = 0,
    scanCursor,
    remaining = () => maxRequests,
    canCheckpoint = false,
  }: {
    started?: number;
    checkedThrough?: number;
    scanCursor?: ScanCursor;
    remaining?: () => number;
    canCheckpoint?: boolean;
  } = {},
) {
  const since = Math.floor(((prior || started) - overlap) / 1000) * 1000;
  let scan: ScanCursor = scanCursor ?? { phase: prior ? "all" : "open", since };
  const initial = scan;
  let complete = false;
  while (remaining() > publicationBudget) {
    try {
      const next = await scanPage(request, rows, scan, remaining);
      if (!next) {
        complete = true;
        break;
      }
      scan = next;
    } catch (error) {
      if (
        !canCheckpoint ||
        scan === initial ||
        !(
          error instanceof RetryableError ||
          (error instanceof Error && error.name === "TimeoutError")
        )
      )
        throw error;
      console.warn("GitHub scan interrupted, saving checkpoint");
      break;
    }
  }
  if (complete && prior) checkedThrough = await reconcile(request, rows, checkedThrough, remaining);
  const sorted = [...rows.values()].sort(
    (a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.number - a.number,
  );
  const open = sorted.filter((row) => row.state === "open");
  const closed = sorted.filter((row) => row.state === "closed");
  const selected = [...open];
  const deferred: RecordRow[] = [];
  let verifiedCount = open.length;
  for (const row of closed) {
    if (verifiedCount >= target) break;
    if (complete && row.pendingMerge) {
      if (remaining() > publicationBudget) {
        try {
          if (!(await resolveMerge(request, row))) continue;
        } catch (error) {
          if (error instanceof RateLimitError) throw error;
          console.warn("Merge lookup deferred", { number: row.number });
        }
      }
      if (row.pendingMerge) {
        deferred.push(row);
        continue;
      }
    }
    selected.push(row);
    if (!row.pendingMerge) verifiedCount++;
  }
  const cursor = complete ? undefined : scan;
  return {
    ...encode(selected, checkedThrough, cursor),
    selected,
    deferred,
    checkedThrough,
    cursor,
    count: selected.length,
    open: open.length,
    complete,
    pending: selected.filter((row) => row.pendingComments).length,
  };
}

export async function prepareComments(
  request: Request,
  selected: RecordRow[],
  remaining: () => number,
) {
  let filled = 0;
  for (const [index, row] of selected.entries()) {
    if (!row.pendingComments) continue;
    // Two comment pages, a count check, one retry and a removal check.
    if (remaining() < 6) break;
    try {
      const copy = { ...row, search: row.search.split("\n", 1)[0]! };
      if (await fillComments(request, copy)) {
        selected[index] = copy;
        filled++;
      } else {
        const issue = await request(sourceApi + "/issues/" + row.number, { redirect: "manual" });
        if (removed(issue)) row.removed = true;
        await issue.body?.cancel();
      }
    } catch (error) {
      console.warn("Comment refresh deferred", { number: row.number });
      if (error instanceof RateLimitError) break;
    }
  }
  return filled;
}

function digest(text: string) {
  return "sha256:" + createHash("sha256").update(text).digest("hex");
}

async function download(request: Request, asset: Asset) {
  if (asset.size > maxBytes || asset.state !== "uploaded") throw new Error("Invalid GitHub asset");
  const response = await request(releaseApi + "/assets/" + asset.id, {
    headers: { Accept: "application/octet-stream" },
  });
  const text = await response.text();
  if (Buffer.byteLength(text) !== asset.size || digest(text) !== asset.digest)
    throw new Error("Asset verification failed");
  return validateIndex(text, asset.name === original);
}

async function publish(request: Request, release: { id: number; assets: Asset[] }, text: string) {
  const { assets } = release;
  const remove = (asset: Asset) =>
    request(releaseApi + "/assets/" + asset.id, { method: "DELETE" });
  const rename = (asset: Asset, name: string) =>
    request(releaseApi + "/assets/" + asset.id, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
  const staging = "github-search-stage-" + randomUUID() + ".jsonl";
  const result = await request(uploads + "/" + release.id + "/assets?name=" + staging, {
    method: "POST",
    headers: { "Content-Type": "application/x-ndjson" },
    body: text,
  });
  const staged: Asset = await result.json();
  if (staged.digest !== digest(text)) throw new Error("Upload digest mismatch");
  await download(request, staged);
  const active = assets.find((asset) => asset.name === live);
  const backup = assets.find((asset) => asset.name === previous);
  if (active) {
    if (backup) await remove(backup);
    await rename(active, previous);
    try {
      await rename(staged, live);
    } catch (error) {
      await rename(active, live);
      throw error;
    }
  } else {
    await rename(staged, live);
  }
  for (const asset of assets
    .filter((a) => /^github-search-stage-[a-f0-9-]+\.jsonl$/.test(a.name))
    .slice(0, 4))
    await remove(asset);
  return staged.id;
}

export async function refresh(
  token: string,
  write: boolean,
  fetcher: Request = fetch,
  progress?: Checkpoint,
  save?: (checkpoint: Checkpoint) => void,
  wait: (ms: number) => Promise<void> = sleep,
) {
  const started = Date.now();
  let requests = 0;
  let retries = 0;
  let quota = maxRequests + reserve;
  const remaining = () =>
    Date.now() - started >= 15 * 60_000 ? 0 : Math.min(maxRequests - requests, quota - reserve);
  async function request(url: string, init?: RequestInit, attempt = 0): Promise<Response> {
    if (requests >= maxRequests || quota <= reserve)
      throw new Error("GitHub request budget exceeded");
    requests++;
    quota--;
    const response = await fetcher(url, {
      ...init,
      signal: AbortSignal.timeout(60_000),
      headers: {
        Authorization: "Bearer " + token,
        Accept: "application/vnd.github+json",
        ...init?.headers,
      },
    });
    const left = response.headers.get("x-ratelimit-remaining");
    if (left !== null && /^\d+$/.test(left)) quota = Math.min(quota, Number(left));
    if (response.status === 429 || response.status === 403)
      throw new RateLimitError("GitHub request rate limited or denied");
    if (response.status >= 500) {
      const failure = new RetryableError("GitHub request failed (HTTP " + response.status + ")");
      await response.body?.cancel();
      const page = url.startsWith(sourceApi + "/issues?") || url.startsWith(sourceApi + "/pulls?");
      if (!page || init?.method || attempt >= 4 || remaining() <= publicationBudget) throw failure;
      const after = response.headers.get("retry-after") ?? "0";
      const minimum = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now();
      const delay = Math.max(minimum, 1000 * 2 ** attempt);
      if (!Number.isFinite(delay) || delay > 30000) throw failure;
      await wait(delay);
      if (remaining() <= publicationBudget) throw failure;
      retries++;
      return request(url, init, attempt + 1);
    }
    if (!response.ok && !(init?.redirect === "manual" && removed(response)))
      throw new Error("GitHub request failed or rate limited (HTTP " + response.status + ")");
    return response;
  }
  const release: { id: number; assets: Asset[] } = await (
    await request(releaseApi + "/tags/workspace-latest")
  ).json();
  const active = [live, previous, original]
    .map((name) => release.assets.find((asset) => asset.name === name))
    .find(Boolean);
  if (!active) throw new Error("Missing GitHub baseline");
  const baseline = await download(request, active);
  let resume = baseline;
  if (progress && progress.baseId === active.id) {
    if (progress.digest !== digest(progress.text))
      throw new Error("Backfill checkpoint verification failed");
    resume = validateIndex(progress.text);
    if (resume.newest < baseline.newest) throw new Error("Regressing checkpoint");
  }
  const records = resume.newest ? resume.rows : new Map<number, RecordRow>();
  const before = records.size;
  for (const row of records.values()) if (row.removed) records.delete(row.number);
  if (remaining() <= publicationBudget) throw new Error("GitHub rate-limit reserve reached");
  const result = await update(request, records, baseline.newest, {
    started,
    checkedThrough: resume.checkedThrough,
    scanCursor: resume.scanCursor,
    remaining,
    canCheckpoint: write && !!save,
  });
  checkProgress(
    result.count,
    result.complete ? Math.max(before, baseline.rows.size) : before,
    result.newest,
    result.complete ? baseline.newest : resume.newest,
    result.complete,
    Date.now(),
    records.size > before || JSON.stringify(result.cursor) !== JSON.stringify(resume.scanCursor),
  );
  const scanMs = Date.now() - started;
  let publishedMs: number | undefined;
  let filled = 0;
  if (write) {
    if (result.complete) {
      if (quota - reserve < publicationBudget)
        throw new Error("GitHub publication reserve reached");
      const id = await publish(request, release, result.text);
      publishedMs = Date.now() - started;
      if (save && (result.pending || result.deferred.length)) {
        filled = await prepareComments(request, result.selected, remaining);
        if (filled || result.deferred.length || result.selected.some((row) => row.removed)) {
          const { text } = encode([...result.selected, ...result.deferred], result.checkedThrough);
          save({ baseId: id, digest: digest(text), text });
        }
      }
    } else {
      if (!save) throw new Error("Missing checkpoint storage");
      save({ baseId: active.id, digest: digest(result.text), text: result.text });
    }
  }
  return {
    dryRun: !write,
    complete: result.complete,
    items: result.count,
    open: result.open,
    pending: result.pending,
    deferredMerges: result.deferred.length,
    filled,
    scanMs,
    publishedMs,
    bytes: Buffer.byteLength(result.text),
    newest: new Date(result.newest).toISOString(),
    requests,
    retries,
    durationMs: Date.now() - started,
  };
}

if (import.meta.main) {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN required");
  const temp = process.env.RUNNER_TEMP;
  const output = process.env.GITHUB_OUTPUT;
  if (!temp || !output) throw new Error("GitHub Actions runner required");
  const file = path.join(temp, "github-search-progress.json");
  const progress = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined;
  const summary = await refresh(
    token,
    process.env.PUBLISH_INDEX === "true",
    fetch,
    progress,
    (checkpoint) => {
      fs.writeFileSync(file, JSON.stringify(checkpoint));
      fs.appendFileSync(output, "checkpoint=true\n");
    },
  );
  console.log(JSON.stringify(summary));
}
