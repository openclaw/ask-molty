import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SearchRecord } from "../src/types";

const repo = "openclaw/openclaw";
const sourceApi = "https://api.github.com/repos/" + repo;
const releaseApi = "https://api.github.com/repos/openclaw/ask-molty/releases";
const uploads = "https://uploads.github.com/repos/openclaw/ask-molty/releases";
const original = "github-search.jsonl";
const live = "github-search-live.jsonl";
const previous = "github-search-previous.jsonl";
type ScanCursor = { since: number; after?: string };
type Checkpoint = { baseId: number; text: string; digest: string };
const start = Date.parse("2026-05-01T00:00:00Z");
const hour = 3_600_000;
const overlap = 5 * 60_000;
const target = 25_000;
export const maxBytes = 22_000_000;

type RecordRow = SearchRecord & {
  number: number;
  commentCount: number;
  pendingComments?: number;
  pendingMerge?: boolean;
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
      scanCursor.since < 0 ||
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
    search: excerpt(issue.body ?? "", 320) || issue.title,
  };
  if (issue.comments) row.pendingComments = issue.comments;
  if (pr && issue.state === "closed" && pr.merged_at === undefined) row.pendingMerge = true;
  checkRow(row, false);
  return row;
}

async function readPage(request: Request, { since, after }: ScanCursor) {
  const url = new URL(sourceApi + "/issues");
  url.search = new URLSearchParams({
    state: since ? "all" : "open",
    sort: "updated",
    direction: "asc",
    ...(since ? { since: new Date(since).toISOString().replace(".000Z", "Z") } : {}),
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

function removed(response: Response) {
  return [301, 404, 410].includes(response.status);
}

async function reconcile(request: Request, rows: Map<number, RecordRow>, after: number) {
  const pending = [...rows.keys()].filter((number) => number > after).sort((a, b) => a - b);
  for (const number of pending.slice(0, 100)) {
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

async function fillDetails(request: Request, row: RecordRow, retry = true): Promise<boolean> {
  if (row.pendingMerge) {
    const response = await request(sourceApi + "/pulls/" + row.number, { redirect: "manual" });
    if (removed(response)) return false;
    const pr: { merged_at: string | null } = await response.json();
    row.mergedAt = pr.merged_at;
    delete row.pendingMerge;
  }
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
        return fillDetails(request, row, false);
      }
      comments.unshift(...items);
    }
    const latest = comments.slice(-4).reverse();
    row.search = [
      excerpt(row.search, 320 - 48 * latest.length),
      ...latest.map((comment) =>
        excerpt((comment.user?.login ?? "unknown") + ": " + comment.body, 48),
      ),
    ].join("\n");
    delete row.pendingComments;
  }
  checkRow(row, false);
  return true;
}

function needsDetails(row: RecordRow) {
  return !!(row.pendingMerge || row.pendingComments);
}

export async function update(
  request: Request,
  rows: Map<number, RecordRow>,
  prior: number,
  pages = 36,
  checkedThrough = 0,
  resume?: ScanCursor,
) {
  let scan: ScanCursor = resume ?? { since: prior ? Math.max(start, prior - overlap) : 0 };
  let complete = false;
  for (let i = 0; i < pages; i++) {
    const { batch, cursor } = await readPage(request, scan);
    for (const row of batch) {
      const priorRow = rows.get(row.number);
      if (priorRow && priorRow.updatedAt > row.updatedAt) continue;
      if (
        priorRow?.updatedAt === row.updatedAt &&
        priorRow.state === row.state &&
        priorRow.commentCount === row.commentCount &&
        (row.pendingMerge || priorRow.mergedAt === row.mergedAt)
      )
        continue;
      rows.set(row.number, row);
    }
    // PR timestamps can be later than subsequent rows in GitHub's issues feed.
    if (cursor) scan = { since: scan.since, after: cursor };
    else if (!scan.since) scan = { since: start };
    else {
      complete = true;
      break;
    }
  }
  if (complete) checkedThrough = await reconcile(request, rows, checkedThrough);
  const sorted = [...rows.values()].sort(
    (a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.number - a.number,
  );
  const open = sorted.filter((row) => row.state === "open");
  const closed = sorted.filter((row) => row.state === "closed");
  const candidates = [...open, ...closed.slice(0, Math.max(1, target - open.length))];
  let remaining = complete ? 440 : 15;
  const detailRequest: Request = (url, init) => {
    remaining--;
    return request(url, init);
  };
  let filled = 0;
  for (const row of candidates) {
    if (!needsDetails(row)) continue;
    // Reserve one PR read, two comment pages, a count check and one retry.
    if (remaining < 6) break;
    if (!(await fillDetails(detailRequest, row))) rows.delete(row.number);
    filled++;
  }
  const selected = candidates.filter((row) => rows.has(row.number));
  if (!selected.length) throw new Error("Empty GitHub index");
  const pending = selected.filter(needsDetails).length;
  const dataAsOf = sorted.find((row) => rows.has(row.number) && selected.includes(row))!.updatedAt;
  const scanCursor = complete ? undefined : scan;
  const text =
    selected
      .map((row, i) =>
        JSON.stringify(i === 0 ? { ...row, dataAsOf, checkedThrough, scanCursor } : row),
      )
      .join("\n") + "\n";
  const { newest, scanCursor: cursor } = validateIndex(text);
  return {
    text,
    cursor,
    newest,
    count: selected.length,
    open: selected.filter((row) => row.state === "open").length,
    complete: complete && !pending,
    pending,
    filled,
  };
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
}

export async function refresh(
  token: string,
  write: boolean,
  fetcher: Request = fetch,
  pages = 36,
  progress?: Checkpoint,
  save?: (checkpoint: Checkpoint) => void,
) {
  const started = Date.now();
  let requests = 0;
  const request: Request = async (url, init) => {
    if (++requests > 600) throw new Error("GitHub request budget exceeded");
    const response = await fetcher(url, {
      ...init,
      signal: AbortSignal.timeout(60_000),
      headers: {
        Authorization: "Bearer " + token,
        Accept: "application/vnd.github+json",
        ...init?.headers,
      },
    });
    if (
      (!response.ok && !(init?.redirect === "manual" && removed(response))) ||
      (!init?.method && Number(response.headers.get("x-ratelimit-remaining") ?? 1000) < 15)
    )
      throw new Error("GitHub request failed or rate limited (HTTP " + response.status + ")");
    return response;
  };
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
  const pendingBefore = [...records.values()].filter(needsDetails).length;
  const result = await update(
    request,
    records,
    resume.newest,
    pages,
    resume.checkedThrough,
    resume.scanCursor,
  );
  checkProgress(
    result.count,
    result.complete ? Math.max(before, baseline.rows.size) : before,
    result.newest,
    resume.newest,
    result.complete,
    Date.now(),
    result.pending < pendingBefore ||
      result.cursor?.after !== resume.scanCursor?.after ||
      result.cursor?.since !== resume.scanCursor?.since,
  );
  if (write) {
    if (result.complete) await publish(request, release, result.text);
    else {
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
    filled: result.filled,
    bytes: Buffer.byteLength(result.text),
    newest: new Date(result.newest).toISOString(),
    requests,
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
    36,
    progress,
    (checkpoint) => {
      fs.writeFileSync(file, JSON.stringify(checkpoint));
      fs.appendFileSync(output, "checkpoint=true\n");
    },
  );
  console.log(JSON.stringify(summary));
}
