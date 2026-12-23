import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  refresh,
  update,
  prepareComments,
  validateIndex,
  checkProgress,
  maxBytes,
} from "./refresh-github.ts";

const may = "2026-05-01T00:00:00Z";
const recent = new Date(Date.now() - 300000).toISOString().replace(/\.\d+Z$/, "Z");
const last = new Date(Date.parse(recent) - 3600000).toISOString().replace(".000Z", "Z");
function issue(number, time = recent) {
  return {
    number,
    title: "Fixture " + number,
    body: "Public body",
    comments: 1,
    labels: [{ name: "docs" }],
    state: "open",
    closed_at: null,
    updated_at: time,
    ...(number % 2 ? {} : { pull_request: { merged_at: null } }),
  };
}

function record(number) {
  const workspacePath =
    "/workspace/github/" + String(Math.floor(number / 1000)).padStart(3, "0") + ".md";
  return {
    kind: "github",
    path: workspacePath + (number % 2 ? "#issue-" : "#pr-") + number,
    workspacePath,
    number,
    title: "Earlier",
    commentCount: 0,
    search: "earlier",
    state: "open",
    closedAt: null,
    mergedAt: null,
    updatedAt: last,
    url: "https://github.com/openclaw/openclaw/" + (number % 2 ? "issues/" : "pull/") + number,
    labels: [],
    files: [],
  };
}

function existing(count) {
  return (
    Array.from({ length: count }, (_, i) =>
      JSON.stringify({ ...record(i + 1), dataAsOf: i === 0 ? last : undefined }),
    ).join("\n") + "\n"
  );
}

function github(issues) {
  const assets = new Map();
  const calls = [];
  let nextId = 1;
  function add(name, text) {
    const asset = {
      id: nextId++,
      name,
      size: Buffer.byteLength(text),
      state: "uploaded",
      digest: "sha256:" + createHash("sha256").update(text).digest("hex"),
    };
    assets.set(asset.id, { asset, text });
    return asset;
  }
  const find = (name) => [...assets.values()].find((item) => item.asset.name === name);
  add("github-search.jsonl", JSON.stringify(record(1)) + "\n");
  const api = {
    calls,
    assets,
    add,
    find,
    fail: () => null,
    async fetch(input, init = {}) {
      const url = new URL(input);
      const method = init.method ?? "GET";
      const path = url.pathname;
      calls.push({ method, url });
      const failure = api.fail(url, init);
      if (failure) return failure;
      if (path === "/repos/openclaw/openclaw/issues") {
        const params = url.searchParams;
        const state = params.get("state");
        assert.ok(["open", "closed", "all"].includes(state));
        assert.equal(params.get("direction"), state === "closed" ? "desc" : "asc");
        assert.equal(params.get("sort"), "updated");
        const offset = Number(params.get("after")?.split("+")[1] ?? 0);
        const since = params.get("since") ?? "";
        const eligible = issues.filter(
          (row) => row.updated_at >= since && (state === "all" || row.state === state),
        );
        const next = new URL(url);
        next.searchParams.set("after", "opaque+" + (offset + 100));
        const headers =
          eligible.length > offset + 100 ? { Link: "<" + next.href + '>; rel="next"' } : {};
        return Response.json(eligible.slice(offset, offset + 100), { headers });
      }
      if (path.endsWith("/comments"))
        return Response.json([{ user: { login: "octo" }, body: "recent comment" }]);
      const match = path.match(/\/issues\/(\d+)$/);
      if (match) {
        const number = Number(match[1]);
        const current = issues.find((row) => row.number === number) ?? {
          ...issue(number, last),
          comments: 0,
        };
        return Response.json({ ...current, html_url: record(number).url });
      }
      if (path.endsWith("/pulls")) return Response.json([]);
      if (path.includes("/pulls/")) return Response.json({ merged_at: recent });
      if (path.endsWith("/tags/workspace-latest"))
        return Response.json({ id: 42, assets: [...assets.values()].map((item) => item.asset) });
      if (url.hostname === "uploads.github.com") {
        assert.equal(method, "POST");
        return Response.json(add(url.searchParams.get("name"), init.body));
      }
      const id = Number(path.split("/").at(-1));
      const item = assets.get(id);
      assert.ok(item, "unexpected request");
      if (method === "PATCH") {
        const { name } = JSON.parse(init.body);
        assert.ok(!find(name));
        item.asset.name = name;
        return Response.json(item.asset);
      }
      if (method === "DELETE") {
        assets.delete(id);
        return new Response(null, { status: 204 });
      }
      assert.equal(init.headers.Accept, "application/octet-stream");
      return new Response(item.text);
    },
  };
  return api;
}

test("an old PR merges, an issue closes, overlapping pages deduplicate and preserve unmodified threads", async () => {
  const changes = [
    { ...issue(1), state: "closed", closed_at: recent },
    { ...issue(2), state: "closed", closed_at: recent, pull_request: { merged_at: recent } },
    ...Array.from({ length: 104 }, (_, i) => issue(i + 4)),
  ];
  const api = github(changes);
  const { rows, newest } = validateIndex(existing(3));
  const result = await update(api.fetch, rows, newest);
  assert.equal(result.complete, true);
  assert.equal(result.count, 107);
  assert.equal(result.open, 105);
  const data = validateIndex(result.text);
  assert.equal(data.newest, Date.parse(recent));
  assert.equal(data.rows.get(1).closedAt, recent);
  assert.equal(data.rows.get(2).mergedAt, recent);
  assert.equal(data.rows.get(2).state, "closed");
  assert.equal(data.rows.get(3).title, "Earlier");
  assert.equal(data.rows.get(2).search, "Public body");
  assert.equal(data.rows.get(2).pendingComments, 1);
  const pages = api.calls.filter((c) => c.url.pathname.endsWith("/issues"));
  assert.equal(Date.parse(pages[0].url.searchParams.get("since")), newest - 300000);
  assert.equal(pages.at(-1).url.searchParams.get("after"), "opaque+100");
});

function limited(api, quota) {
  return async (url, init) => {
    const response = await api.fetch(url, init);
    response.headers.set("x-ratelimit-remaining", String(--quota));
    return response;
  };
}

test("preview is read-only and the rate-limit reserve checkpoints before the next page", async () => {
  const api = github(
    Array.from({ length: 350 }, (_, i) =>
      issue(i + 1, new Date(Date.parse(may) + i * 120000).toISOString().replace(".000Z", "Z")),
    ),
  );
  const preview = await refresh("fixture", false, limited(api, 213));
  assert.equal(preview.complete, false);
  assert.equal(preview.items, 100);
  assert.equal(preview.requests, 3);
  assert.equal(api.calls[2].url.searchParams.get("state"), "open");

  let cache;
  const save = (data) => {
    cache = data;
  };
  const first = await refresh("fixture", true, limited(api, 213), cache, save);
  const second = await refresh("fixture", true, limited(api, 213), cache, save);
  assert.ok(second.items > first.items && second.newest > first.newest);
  assert.ok(api.calls.every(({ method }) => method === "GET"));
  await assert.rejects(
    refresh("fixture", true, api.fetch, { ...cache, digest: "corrupt" }, save),
    /verification failed/,
  );
  assert.ok(!api.find("github-search-live.jsonl"));
  assert.equal(api.find("github-search.jsonl").asset.id, 1);
});

test("API errors and rate limits never publish partial data", async () => {
  for (const fail of [
    (url) => url.pathname.endsWith("/issues") && new Response(null, { status: 429 }),
    (url) =>
      url.pathname.endsWith("/tags/workspace-latest") &&
      Response.json(
        { id: 42, assets: [{ name: "github-search.jsonl", state: "uploaded" }] },
        { headers: { "x-ratelimit-remaining": "2" } },
      ),
    (url) => url.searchParams.has("after") && new Response(null, { status: 502 }),
  ]) {
    const api = github(Array.from({ length: 102 }, (_, i) => issue(i + 1)));
    api.fail = fail;
    await assert.rejects(
      refresh("fixture", true, api.fetch, undefined, undefined, async () => {}),
      /rate limited|budget exceeded|HTTP 502/,
    );
    assert.ok(api.calls.every(({ method }) => method === "GET"));
    assert.equal(api.find("github-search.jsonl").asset.id, 1);
  }
});

test("validate schema, byte cap, duplicate IDs, data date, shrink and freshness before replacing", async () => {
  const row = record(1);
  assert.throws(() => validateIndex(JSON.stringify({ ...row, path: "bad" })), /record/);
  assert.throws(() => validateIndex(JSON.stringify({ ...row, closedAt: recent })), /dates/);
  assert.throws(() => validateIndex(existing(1) + existing(1)), /Duplicate/);
  assert.throws(() => validateIndex(JSON.stringify({ ...row, dataAsOf: may })), /watermark/);
  assert.throws(() => validateIndex("🦞".repeat(maxBytes / 4 + 1)), /Oversize/);
  const now = Date.now();
  assert.throws(() => checkProgress(23800, 26000, now, 0, true, now), /shrank/);
  assert.throws(() => checkProgress(25000, 25000, Date.parse(may), 0, true, now), /Stale/);
  assert.throws(() => checkProgress(25000, 25000, now, now + 1, false, now), /regressing/);
  const api = github([issue(1)]);
  await assert.rejects(refresh("fixture", true, api.fetch), /shrank/);
  assert.ok(!api.find("github-search-live.jsonl"));
});

test("verify staging before rotation, roll back a failed promotion, then preserve the prior live snapshot", async () => {
  const api = github([issue(1)]);
  const name = "github-search-live.jsonl";
  const old = api.add(name, existing(24000));
  api.fail = (url, init) =>
    init.method === "PATCH" &&
    JSON.parse(init.body).name === name &&
    !url.pathname.endsWith("/" + old.id) &&
    new Response(null, { status: 502 });
  await assert.rejects(refresh("fixture", true, api.fetch), /502/);
  assert.equal(api.find(name).asset.id, old.id);
  api.fail = () => null;
  const result = await refresh("fixture", true, api.fetch);
  assert.equal(result.complete, true);
  assert.equal(result.items, 24000);
  assert.equal(api.find("github-search-previous.jsonl").asset.id, old.id);
  assert.equal(validateIndex(api.find(name).text).newest, Date.parse(recent));
});

test("rotate through older records and remove only confirmed deletions and transfers", async () => {
  const api = github([issue(500)]);
  const { rows, newest } = validateIndex(existing(500));
  let checked = [];
  api.fail = (url) => {
    const match = url.pathname.match(/\/issues\/(\d+)$/);
    if (!match) return null;
    checked.push(Number(match[1]));
    if (match[1] === "1") return new Response(null, { status: 410 });
    if (match[1] === "2") return new Response(null, { status: 301 });
    return null;
  };
  const first = validateIndex((await update(api.fetch, rows, newest)).text);
  assert.equal(first.rows.size, 498);
  assert.ok(!first.rows.has(1) && !first.rows.has(2));
  assert.equal(checked.length, 100);
  checked = [];
  await update(api.fetch, first.rows, first.newest, { checkedThrough: first.checkedThrough });
  assert.equal(checked[0], 101);
});

test("resolve a missing merge date before publication or omit the PR, then fetch comments separately", async () => {
  const missing = github([
    { ...issue(2), state: "closed", closed_at: recent, pull_request: {}, comments: 101 },
    { ...issue(4), pull_request: {} },
    { ...issue(6), state: "closed", closed_at: recent, pull_request: {} },
    { ...issue(8), state: "closed", closed_at: recent, pull_request: {} },
  ]);
  missing.fail = (url) =>
    url.pathname.endsWith("/pulls/8")
      ? new Response(null, { status: 503 })
      : url.pathname.endsWith("/pulls/6")
        ? Response.json({})
        : url.pathname.endsWith("/2/comments") &&
          Response.json(
            (url.searchParams.get("page") === "2"
              ? ["newest"]
              : [...Array(97).fill("old"), "one", "two", "three"]
            ).map((body) => ({ body })),
          );
  const snapshot = await update(missing.fetch, new Map(), 0);
  const result = validateIndex(snapshot.text);
  assert.ok(!result.rows.has(6) && !result.rows.has(8));
  assert.deepEqual(
    snapshot.deferred.map((row) => row.number),
    [8, 6],
  );
  assert.equal(result.rows.get(2).mergedAt, recent);
  assert.equal(result.rows.get(4).mergedAt, null);
  await prepareComments(missing.fetch, snapshot.selected, () => 100);
  const search = snapshot.selected.find((row) => row.number === 2).search;
  assert.match(search, /newest.*three.*two.*one/s);
  assert.doesNotMatch(search, /old/);
});

test("bootstrap keeps all open and the most recently updated closed records, then replays changes before publishing", async () => {
  const started = Date.now();
  const changed = new Date(started).toISOString().replace(/\.\d+Z$/, "Z");
  const items = [
    issue(1, "2025-01-01T00:00:00Z"),
    issue(2, last),
    ...Array.from({ length: 25150 }, (_, i) => {
      const date = new Date(Date.parse(last) - i * 1000).toISOString().replace(".000Z", "Z");
      return { ...issue(i + 3, date), state: "closed", closed_at: date };
    }),
  ];
  for (const number of [4, 6, 8]) items[number - 1].pull_request = {};
  const displaced = items.at(-1);
  displaced.updated_at = last;
  const api = github(items);
  let cache;
  const save = (value) => {
    cache = value;
  };
  const first = await refresh("fixture", true, limited(api, 213), undefined, save);
  assert.equal(first.complete, false);
  const { scanCursor } = validateIndex(cache.text);
  assert.equal(scanCursor.phase, "closed");
  assert.ok(scanCursor.since <= started);
  const closed = {
    ...issue(2, changed),
    title: "Merged during bootstrap",
    body: "Updated body",
    state: "closed",
    closed_at: changed,
    pull_request: { merged_at: changed },
  };
  api.fail = (url) => {
    if (url.pathname.endsWith("/pulls")) {
      if (url.searchParams.get("page") === "1")
        return Response.json([...items.slice(2, 101), issue(26002, "2025-01-01T00:00:00Z")]);
      return Response.json([{ number: 26000, updated_at: last }, displaced]);
    }
    if (url.pathname.endsWith("/issues/26000")) return new Response(null, { status: 410 });
    if (url.pathname.includes("/pulls/")) return Response.json({});
    if (url.searchParams.get("state") === "all") {
      assert.equal(Date.parse(url.searchParams.get("since")), scanCursor.since);
      return Response.json([closed]);
    }
  };
  const name = "github-search-live.jsonl";
  const paused = await refresh("fixture", true, limited(api, 466), cache, save);
  assert.equal(paused.complete, false);
  assert.deepEqual(validateIndex(cache.text).scanCursor.pulls.checked, [26000]);
  const result = await refresh("fixture", true, limited(api, 230), cache, save);
  assert.equal(result.complete, true);
  assert.equal(result.items, 25000);
  assert.equal(result.pending, 25000);
  const { rows } = validateIndex(api.find(name).text);
  assert.ok(rows.has(1) && rows.has(25002) && !rows.has(25003) && rows.has(displaced.number));
  assert.equal(rows.get(2).mergedAt, changed);
  assert.equal(rows.get(2).title, closed.title);
  assert.equal(rows.get(2).search, closed.body);
  assert.equal(
    api.calls.filter(
      (c) => c.url.pathname.endsWith("/issues") && c.url.searchParams.get("state") === "closed",
    ).length,
    251,
  );
  assert.ok(
    api.calls.findIndex((c) => c.method === "PATCH") <
      api.calls.findIndex((c) => c.url.pathname.endsWith("/comments")),
  );
  assert.ok(result.filled > 0 && result.filled < result.pending);
  assert.ok(result.requests <= 30);
  assert.equal(api.calls.filter((c) => c.url.pathname.endsWith("/issues/26000")).length, 1);
  assert.equal(cache.baseId, api.find(name).asset.id);
  assert.match(validateIndex(cache.text).rows.get(1).search, /recent comment/);
});

test("hourly publication consumes prepared comments and never waits for a failed comment request", async () => {
  const items = [issue(1), issue(2)];
  const api = github(items);
  const name = "github-search-live.jsonl";
  api.add(name, existing(24000));
  let cache;
  const save = (value) => {
    cache = value;
  };
  const first = await refresh("fixture", true, api.fetch, undefined, save);
  assert.equal(first.pending, 2);
  assert.equal(first.filled, 2);
  const old = api.find(name).asset.id;
  items[0] = {
    ...issue(1, new Date().toISOString().replace(/\.\d+Z$/, "Z")),
    comments: 2,
    body: "New body",
  };
  items.push(issue(24001, new Date().toISOString().replace(/\.\d+Z$/, "Z")), issue(24002));
  api.fail = (url) =>
    url.pathname.endsWith("/24001/comments") && new Response(null, { status: 503 });
  const next = await refresh("fixture", true, api.fetch, cache, save);
  assert.equal(next.complete, true);
  assert.equal(next.pending, 3);
  assert.equal(next.filled, 1);
  assert.notEqual(api.find(name).asset.id, old);
  const { rows } = validateIndex(api.find(name).text);
  assert.match(rows.get(1).search, /New body\nocto: recent comment/);
  assert.equal(rows.get(1).pendingComments, 2);
  assert.equal(rows.get(24001).pendingComments, 1);
});

test("a thread that lost comments after checkpointing can still complete", async () => {
  const api = github([issue(1), { ...issue(2), comments: 102 }]);
  api.fail = (url) => {
    if (url.pathname.endsWith("/1/comments") || url.searchParams.get("page") === "2")
      return Response.json([]);
    if (url.pathname.endsWith("/issues/1"))
      return Response.json({ ...issue(1), html_url: record(1).url, comments: 0 });
    if (url.pathname.endsWith("/issues/2"))
      return Response.json({ ...issue(2), html_url: record(2).url, comments: 1 });
  };
  const snapshot = await update(api.fetch, new Map(), 0);
  assert.ok(snapshot.complete);
  await prepareComments(api.fetch, snapshot.selected, () => 100);
  const rows = new Map(snapshot.selected.map((row) => [row.number, row]));
  assert.equal(rows.get(1).search, "Public body");
  assert.match(rows.get(2).search, /recent comment/);
});

test("reconciliation removes a deleted comment even when the issue update time did not change", async () => {
  const api = github([issue(2)]);
  const { rows } = validateIndex(existing(1));
  rows.get(1).commentCount = 1;
  rows.get(1).search = "Original body and deleted comment";
  const result = await update(api.fetch, rows, Date.parse(recent));
  const row = validateIndex(result.text).rows.get(1);
  assert.equal(row.commentCount, 0);
  assert.equal(row.search, "Public body");
});

test("an out-of-order PR timestamp does not skip the next page or advance a backfill checkpoint", async () => {
  const items = Array.from({ length: 210 }, (_, i) =>
    issue(i + 1, new Date(Date.parse(may) + i * 60000).toISOString().replace(".000Z", "Z")),
  );
  for (const item of items) {
    item.state = "closed";
    item.closed_at = item.updated_at;
  }
  for (const item of items.slice(70, 100)) item.updated_at = "2026-05-02T01:29:47Z";
  items[99].updated_at = "2026-05-03T00:00:00Z";
  const api = github(items);
  let cache;
  const save = (checkpoint) => {
    cache = checkpoint;
  };
  const first = await refresh("fixture", true, limited(api, 214), cache, save);
  const firstData = validateIndex(cache.text);
  assert.equal(firstData.scanCursor.phase, "closed");
  assert.equal(firstData.scanCursor.after, "opaque+100");
  assert.equal(firstData.newest, Date.parse(items[99].updated_at));
  const second = await refresh("fixture", true, limited(api, 213), cache, save);
  assert.equal(first.newest, second.newest);
  const resumed = validateIndex(cache.text);
  assert.ok(resumed.rows.has(101));
  const final = await update(api.fetch, resumed.rows, resumed.newest, {
    scanCursor: resumed.scanCursor,
  });
  assert.equal(final.count, 210);
  assert.equal(final.complete, true);
});

test("a next link without a usable GitHub cursor cannot publish a partial scan", async () => {
  const api = github([issue(1)]);
  api.fail = (url) =>
    url.pathname.endsWith("/issues") &&
    Response.json([issue(1)], {
      headers: { Link: '<https://api.github.com/issues?page=2>; rel="next"' },
    });
  await assert.rejects(refresh("fixture", true, api.fetch), /Incomplete GitHub pagination/);
  assert.ok(api.calls.every(({ method }) => method === "GET"));
});

test("a deferred PR remains private until its merge state is known", async () => {
  const unknown = { ...issue(24002), state: "closed", closed_at: recent, pull_request: {} };
  const api = github([issue(24001), unknown]);
  const name = "github-search-live.jsonl";
  api.add(name, existing(24000));
  let cache;
  const save = (value) => {
    cache = value;
  };
  const first = await refresh("fixture", true, limited(api, 213), undefined, save);
  assert.equal(first.deferredMerges, 1);
  assert.ok(!validateIndex(api.find(name).text).rows.has(24002));
  assert.equal(validateIndex(cache.text).rows.get(24002).pendingMerge, true);
  api.fail = (url) => url.searchParams.get("state") === "all" && Response.json([]);
  const next = await refresh("fixture", true, api.fetch, cache, save);
  assert.equal(next.deferredMerges, 0);
  assert.equal(validateIndex(api.find(name).text).rows.get(24002).mergedAt, recent);
});

test("a newer unresolved checkpoint row cannot block a verified snapshot", async () => {
  const api = github([
    { ...issue(24002), state: "closed", closed_at: recent, pull_request: {} },
    ...Array.from({ length: 100 }, (_, i) => issue(i + 1, last)),
  ]);
  const name = "github-search-live.jsonl";
  api.add(name, existing(24000));
  let cache;
  await refresh("fixture", true, limited(api, 213), undefined, (value) => {
    cache = value;
  });
  assert.equal(validateIndex(cache.text).newest, Date.parse(recent));
  api.fail = (url) => url.pathname.endsWith("/pulls/24002") && Response.json({});
  const result = await refresh("fixture", true, api.fetch, cache);
  assert.equal(result.complete, true);
  assert.equal(Date.parse(result.newest), Date.parse(last));
  assert.ok(api.calls.some((call) => call.url.pathname.endsWith("/issues/1")));
  assert.ok(!validateIndex(api.find(name).text).rows.has(24002));
});

test("a removal confirmed after publication is applied on the next run", async () => {
  const items = [issue(20000), issue(22000)];
  const api = github(items);
  const name = "github-search-live.jsonl";
  api.add(name, existing(24000));
  api.fail = (url) =>
    url.pathname.endsWith("/comments") || url.pathname.endsWith("/issues/20000")
      ? new Response(null, { status: 404 })
      : null;
  let cache;
  const first = await refresh("fixture", true, api.fetch, undefined, (value) => {
    cache = value;
  });
  assert.equal(first.filled, 0);
  items.shift();
  await refresh("fixture", true, api.fetch, cache);
  const { rows } = validateIndex(api.find(name).text);
  assert.ok(!rows.has(20000) && rows.has(22000));
});

test("an interrupted scan preserves successful pages without changing the release", async () => {
  for (const status of [429, 502]) {
    const api = github(Array.from({ length: 110 }, (_, i) => issue(i + 1)));
    api.fail = (url) => url.searchParams.has("after") && new Response(null, { status });
    let cache;
    const delays = [];
    const result = await refresh(
      "fixture",
      true,
      api.fetch,
      undefined,
      (value) => {
        cache = value;
      },
      async (delay) => delays.push(delay),
    );
    assert.deepEqual(delays, status === 429 ? [] : [1000, 2000, 4000, 8000]);
    assert.equal(result.complete, false);
    assert.equal(validateIndex(cache.text).scanCursor.after, "opaque+100");
    assert.ok(api.calls.every((call) => call.method === "GET"));
  }
});

test("a transient page 503 retries the same cursor, respecting Retry-After and the publication reserve", async () => {
  const api = github(Array.from({ length: 110 }, (_, i) => issue(i + 1)));
  const pages = [];
  api.fail = (url) => {
    if (!url.searchParams.has("after")) return null;
    pages.push(url.href);
    if (pages.length === 1)
      return new Response(null, { status: 503, headers: { "Retry-After": "3" } });
  };
  const delays = [];
  const run = (quota) =>
    refresh("fixture", false, limited(api, quota), undefined, undefined, async (ms) =>
      delays.push(ms),
    );
  const result = await run(215);
  assert.deepEqual(delays, [3000]);
  assert.deepEqual(pages, [pages[0], pages[0]]);
  assert.equal(result.retries, 1);
  assert.equal(result.requests, 5);
  assert.equal(result.items, 110);
  pages.length = 0;
  await assert.rejects(run(214), /503/);
  assert.equal(pages.length, 1);
  assert.ok(api.calls.every(({ method }) => method === "GET"));
});
