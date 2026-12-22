import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("export validates configuration and help before clearing any output", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ask-molty-test-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const marker = path.join(cwd, "keep.txt");
  fs.writeFileSync(marker, "fixture");
  const script = fileURLToPath(new URL("./export-workspace.ts", import.meta.url));
  const run = (args, env) =>
    spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), script, ...args], {
      cwd,
      env: { PATH: process.env.PATH, HOME: cwd, ASK_MOLTY_OUT_DIR: ".", ...env },
      encoding: "utf8",
    });
  const help = run(["--help"], {});
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage/);
  assert.ok(fs.existsSync(marker));
  assert.notEqual(run(["--out-dir"], {}).status, 0);
  for (const key of [
    "OUT_DIR",
    "DOCS_REPO",
    "SOURCE_REPO",
    "GITCRAWL_STORE",
    "GITCRAWL_DB",
    "DOCS_ORIGIN",
    "SOURCE_REPO_URL",
    "GITHUB_REPO",
    "MAX_SOURCE_BYTES",
  ]) {
    const name = "ASK_MOLTY_" + key;
    for (const value of ["", "  "]) {
      const result = run([], { [name]: value });
      assert.notEqual(result.status, 0);
      assert.ok(result.stderr.includes(name), result.stderr);
    }
  }
  assert.notEqual(run([], {}).status, 0);
  assert.equal(fs.readFileSync(marker, "utf8"), "fixture");
  const output = path.join(cwd, "out");
  const options = {
    ASK_MOLTY_OUT_DIR: output,
    ASK_MOLTY_DOCS_REPO: cwd,
    ASK_MOLTY_SOURCE_REPO: cwd,
  };
  fs.mkdirSync(path.join(cwd, "docs"));
  const docs = path.join(cwd, "docs");
  assert.notEqual(run([], { ...options, ASK_MOLTY_OUT_DIR: docs }).status, 0);
  assert.deepEqual(fs.readdirSync(docs), []);
  fs.writeFileSync(path.join(cwd, "docs", "page.md"), "# Test");
  const other = path.join(cwd, "other");
  fs.mkdirSync(other);
  const unrelated = path.join(other, "workspace-manifest.json");
  fs.writeFileSync(unrelated, "{}");
  assert.notEqual(run([], { ...options, ASK_MOLTY_OUT_DIR: other }).status, 0);
  assert.equal(fs.readFileSync(unrelated, "utf8"), "{}");
  const nestedOutput = path.join(cwd, "docs", "export");
  for (let pass = 1; pass <= 2; pass++) {
    const nested = run([], { ...options, ASK_MOLTY_OUT_DIR: nestedOutput });
    assert.equal(nested.status, 0, nested.stderr);
    assert.match(nested.stdout, /docs records: 1\n/);
  }
  fs.rmSync(nestedOutput, { recursive: true });
  const result = run([], options);
  assert.equal(result.status, 0, result.stderr);
  const saved = path.join(output, "workspace", "docs", "page.md");
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  git("init", "--quiet");
  git("add", "--intent-to-add", "--force", "out");
  fs.mkdirSync(path.join(cwd, ".openclaw-sync"));
  fs.writeFileSync(
    path.join(cwd, ".openclaw-sync", "source.json"),
    JSON.stringify({ sha: "abcdef0" }),
  );
  const index = path.join(output, "docs-search.jsonl");
  fs.writeFileSync(index, "stale");
  const repeat = run([], options);
  assert.match(fs.readFileSync(index, "utf8"), /page.md/);
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.match(repeat.stdout, /source records: 0\n/);
  const broken = path.join(cwd, "broken.db");
  fs.writeFileSync(broken, "not a database");
  assert.notEqual(run([], { ...options, ASK_MOLTY_GITCRAWL_DB: broken }).status, 0);
  assert.ok(fs.existsSync(saved));
  assert.equal(run([], options).status, 0);
  const original = fs.readFileSync(saved);
  fs.writeFileSync(saved, "x".repeat(original.length));
  assert.notEqual(run([], options).status, 0);
  assert.equal(fs.readFileSync(saved, "utf8"), "x".repeat(original.length));
  fs.writeFileSync(saved, original);
  fs.writeFileSync(path.join(output, "workspace", "keep.txt"), "unrelated");
  assert.notEqual(run([], options).status, 0);
  assert.equal(fs.readFileSync(path.join(output, "workspace", "keep.txt"), "utf8"), "unrelated");
});
