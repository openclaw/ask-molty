#!/usr/bin/env node
/// <reference types="@cloudflare/workers-types" />

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import assert from "node:assert/strict";
import path from "node:path";
import { createHmac } from "node:crypto";
import { githubGrounding } from "../src/prompt";
import { normalizeDocsReturnTo } from "../src/auth";
import {
  buildWorkspace,
  maxJsonlStreamBytes,
  maxSourceRawBytes,
  maxSourceRawChars,
  maxWorkspaceTextBytes,
  readWorkspace,
  retrievalTimeouts,
  searchWorkspace,
} from "../src/retrieval";
import type { Env, OpenAIChatResponse, OpenAIMessage, WorkspaceFile } from "../src/types";
import worker, {
  artifactTimeouts,
  artifactUrls,
  openAI,
  openAITimeouts,
  oidcTimeouts,
  streamAnswer,
} from "../src/worker";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log("Usage: npm run smoke (set ASK_MOLTY_SKIP_EXPORT_SMOKE=1 for runtime checks only)");
  process.exit(0);
}

const root = process.cwd();
const outDir = path.join(root, "dist", "test");
const required = [
  "docs-search.jsonl",
  "source-search.jsonl",
  "github-search.jsonl",
  "workspace-manifest.json",
];

const docsIndexUrl = "https://example.test/docs-search.json";
const docsCorpusUrl = "https://example.test/llms-full.txt";
const sourceIndexUrl = "https://example.test/source-index.jsonl";
const githubIndexUrl = "https://example.test/github-search.jsonl";
const retrievalEnv: Env = {
  OPENAI_API_KEY: "test",
  DOCS_INDEX_URL: docsIndexUrl,
  DOCS_CORPUS_URL: docsCorpusUrl,
  SOURCE_INDEX_URL: sourceIndexUrl,
  GITHUB_INDEX_URL: githubIndexUrl,
};

const githubIndex = `${JSON.stringify({
  path: "/workspace/github/000.md#issue-123",
  number: 123,
  state: "open",
  title: "Settings issue",
  url: "https://github.com/openclaw/openclaw/issues/123",
  search: "settings implementation issue ".repeat(80),
})}\n`;
const oidcEnv = {
  OPENAI_API_KEY: "test",
  ASK_MOLTY_AUTH_SECRET: "test-oidc-secret",
  OPENCLAW_ID_CLIENT_ID: "molty-client",
  OPENCLAW_ID_CLIENT_SECRET: "molty-secret",
  OPENCLAW_ID_ISSUER: "https://id.example.test/api/auth",
};
const tokenUrl = `${oidcEnv.OPENCLAW_ID_ISSUER}/oauth2/token`;

execFileSync(process.execPath, ["--test", "scripts/github-index.test.mjs"], { stdio: "inherit" });
await smokeSnapshot();
smokeAuthRouting();
await smokeOidcRecovery();
await smokeApiErrors();
await smokeChatAnswers();
await smokeInvalidToolArguments();
await smokeOidcTokenBodyTimeout();
smokeWorkspaceIdentifiers();
await smokeJsonlChunkBoundaries();
await smokeOpenAIFetchTimeout();
await smokeOidcTokenJsonParse();
await smokeOidcTokenFetchTimeout();
await smokeArtifactFetchTimeout();
await smokeMalformedOpenAISse();
await smokeMalformedGithubBlobPercent();
await smokeRuntimeRetrieval();
await smokeOpenPullRequestSummary();
await smokeRetrievalFetchTimeout();
await smokeRetrievalBodyCaps();

if (process.env.ASK_MOLTY_SKIP_EXPORT_SMOKE === "1") {
  console.log("ask-molty smoke ok: runtime checks only");
} else {
  execFileSync(process.execPath, ["--test", "scripts/export-options.test.mjs"], {
    stdio: "inherit",
  });
  for (const rel of required) {
    const file = path.join(outDir, rel);
    if (!fs.existsSync(file)) throw new Error(`missing ${rel}`);
    if (fs.statSync(file).size < 10) throw new Error(`empty ${rel}`);
  }

  const manifest = JSON.parse(
    fs.readFileSync(path.join(outDir, "workspace-manifest.json"), "utf8"),
  );
  const fileCount = Object.keys(manifest.files ?? {}).length;
  if (fileCount < 1000) throw new Error(`workspace too small: ${fileCount} files`);

  const source = fs.readFileSync(path.join(outDir, "source-search.jsonl"), "utf8");
  if (!source.includes("model-selection"))
    throw new Error("source index did not include model-selection");

  const github = fs.readFileSync(path.join(outDir, "github-search.jsonl"), "utf8");
  if (!github.includes("github.com/openclaw/openclaw"))
    throw new Error("github index missing OpenClaw links");

  console.log(`ask-molty smoke ok: ${fileCount} workspace files`);
}

function chatRequest(secret: string, message = "fixture"): Request {
  const payload = base64UrlEncode(
    JSON.stringify({
      provider: "openclaw-id",
      sub: "fixture@example.test",
      exp: Date.now() / 1000 + 60,
    }),
  );
  const cookie = `${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
  return new Request("https://docs.openclaw.ai/ask-molty/api/chat", {
    method: "POST",
    headers: { Origin: "https://docs.openclaw.ai", Cookie: `ask_molty_session=${cookie}` },
    body: JSON.stringify({ message }),
  });
}

interface ChatBody {
  model: string;
  messages: OpenAIMessage[];
  tools?: unknown[];
  tool_choice?: string;
  stream?: boolean;
}

function withChatFixture(reply: (body: ChatBody) => Response, run: () => Promise<void>) {
  return withMockNetwork(async (url, init) => {
    if (url === "https://docs.openclaw.ai/docs-search.json")
      return Response.json({ entries: [{ url: "/fixture", search: "fixture ".repeat(150) }] });
    if (url === "https://api.openai.com/v1/chat/completions")
      return reply(JSON.parse(String(init?.body)));
    return Response.json({ path: "unrelated", search: "unrelated" });
  }, run);
}

async function smokeChatAnswers(): Promise<void> {
  const secret = "synthetic-chat-secret";
  const content = "See https://github.com/openclaw/openclaw/issues/42.";
  const answer = "See [Issue #42](https://github.com/openclaw/openclaw/issues/42).";
  const refusal = "I cannot help with that request.";
  const filtered = "OpenAI response was blocked by content filtering";
  const completed: OpenAIChatResponse = {
    choices: [{ finish_reason: "stop", message: { role: "assistant", content } }],
  };
  const toolRounds: OpenAIChatResponse[] = Array.from({ length: 4 }, (_, index) => ({
    choices: [
      {
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: "Checking the workspace.",
          tool_calls: [
            {
              id: `list-${index}`,
              type: "function",
              function: { name: "list_workspace", arguments: "{}" },
            },
          ],
        },
      },
    ],
  }));
  const cases: Array<{
    name: string;
    completions: OpenAIChatResponse[];
    expected: string;
    fallback?: boolean;
    errorStatus?: number;
    upstreamStatus?: number;
  }> = [
    { name: "no tools", completions: [completed], expected: answer },
    { name: "after a tool", completions: [toolRounds[0]!, completed], expected: answer },
    ...(["stop", "content_filter"] as const).map((finish_reason) => ({
      name: `refusal with ${finish_reason}`,
      completions: [
        {
          choices: [
            { finish_reason, message: { role: "assistant" as const, content: null, refusal } },
          ],
        },
      ],
      expected: refusal,
    })),
    {
      name: "filtered without a message",
      completions: [{ choices: [{ finish_reason: "content_filter" }] }],
      expected: filtered,
      errorStatus: 502,
    },
    {
      name: "filtered partial content",
      completions: [
        { choices: [{ finish_reason: "content_filter", message: { role: "assistant", content } }] },
      ],
      expected: filtered,
      errorStatus: 502,
    },
    ...[null, "", "  \n"].map((empty) => ({
      name: `empty content ${JSON.stringify(empty)}`,
      completions: [
        {
          choices: [
            {
              finish_reason: "stop" as const,
              message: { role: "assistant" as const, content: empty },
            },
          ],
        },
      ],
      expected: answer,
      fallback: true,
    })),
    { name: "missing choice", completions: [{}], expected: answer, fallback: true },
    { name: "missing message", completions: [{ choices: [{}] }], expected: answer, fallback: true },
    {
      name: "truncated answer",
      completions: [
        {
          choices: [
            { finish_reason: "length", message: { role: "assistant", content: "unfinished" } },
          ],
        },
      ],
      expected: answer,
      fallback: true,
    },
    {
      name: "unconfirmed completion",
      completions: [{ choices: [{ message: { role: "assistant", content } }] }],
      expected: answer,
      fallback: true,
    },
    { name: "tool limit", completions: toolRounds, expected: answer, fallback: true },
    {
      name: "upstream failure",
      completions: [{}],
      upstreamStatus: 429,
      expected: "OpenAI error 429",
      errorStatus: 502,
    },
  ];

  for (const test of cases) {
    const requests: ChatBody[] = [];
    await withChatFixture(
      (body) => {
        requests.push(body);
        if (test.upstreamStatus)
          return new Response("private upstream detail", { status: test.upstreamStatus });
        if (body.stream) {
          assert.equal(test.fallback, true, `${test.name}: unexpected second generation`);
          return new Response(
            'data: {"choices":[{"delta":{"content":"See https://github.com/openclaw/"}}]}\n\n' +
              'data: {"choices":[{"delta":{"content":"openclaw/issues/42."}}]}\n\ndata: [DONE]\n\n',
            { headers: { "Content-Type": "text/event-stream" } },
          );
        }
        const completion = test.completions[requests.length - 1];
        assert.ok(completion, `${test.name}: unexpected extra tool round`);
        return Response.json(completion);
      },
      async () => {
        const response = await worker.fetch(chatRequest(secret), {
          OPENAI_API_KEY: "test",
          ASK_MOLTY_AUTH_SECRET: secret,
        });
        assert.equal(response.status, test.errorStatus ?? 200, test.name);
        assert.equal(
          response.headers.get("Access-Control-Allow-Origin"),
          "https://docs.openclaw.ai",
        );
        if (test.errorStatus) {
          assert.equal(response.headers.get("Cache-Control"), "no-store");
          assert.deepEqual(
            await response.json(),
            { error: test.expected, code: "chat_failed" },
            test.name,
          );
        } else {
          assert.equal(response.headers.get("Content-Type"), "text/plain; charset=utf-8");
          assert.equal(response.headers.get("Cache-Control"), "no-store");
          assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
          assert.equal(response.headers.get("X-Strategy"), "workspace-tools-rag");
          assert.equal(response.headers.get("X-Workspace-File-Count"), "1");
          assert.ok(response.body, `${test.name}: client-readable response body`);
          assert.equal(await response.text(), test.expected, test.name);
        }
        assert.equal(
          requests.length,
          test.completions.length + Number(Boolean(test.fallback)),
          test.name,
        );
        const toolCount = test.completions.filter(
          (reply) => reply.choices?.[0]?.message?.tool_calls?.length,
        ).length;
        for (const [index, request] of requests.entries()) {
          assert.equal(request.model, "chat-latest", test.name);
          assert.equal(
            request.stream,
            index === test.completions.length ? true : undefined,
            test.name,
          );
          assert.equal(request.tools?.length, request.stream ? undefined : 4, test.name);
          assert.equal(request.tool_choice, request.stream ? undefined : "auto", test.name);
          assert.equal(request.messages.length, 2 + 2 * Math.min(index, toolCount), test.name);
          assert.equal(request.messages[0]?.role, "system");
          assert.match(request.messages[1]?.content ?? "", /Question: fixture/);
          for (let round = 0; round < Math.min(index, toolCount); round += 1) {
            assert.deepEqual(
              request.messages[2 + 2 * round],
              toolRounds[round]?.choices?.[0]?.message,
            );
            const result = request.messages[3 + 2 * round];
            assert.equal(result?.role, "tool");
            assert.equal(result?.tool_call_id, `list-${round}`);
            assert.equal(JSON.parse(result?.content ?? "").files.length, 1);
          }
        }
      },
    );
  }
  console.log("chat answers ok: reuse, tools, refusals, fallback, tool limit, and upstream errors");
}

async function smokeInvalidToolArguments(): Promise<void> {
  const secret = "synthetic-tool-secret";
  const commands = ["cat /docs/fixture.md", "head -n 1 /docs/fixture.md", "cat missing"];
  const invalidScopes = [
    ...["", "   ", null].flatMap((value) => [
      ["search_workspace", { kind: value, query: "fixture" }],
      ["search_workspace", { query: value }],
      ["search_workspace", { query: "fixture", limit: value }],
      ["read_workspace", { path: value }],
      ["list_workspace", { prefix: value }],
      ["run_shell", { command: value }],
    ]),
    ["read_workspace", {}],
    ["search_workspace", {}],
    ["run_shell", {}],
  ] as const;
  const shellNames = ["rg", "grep", "cat", "head", "ls", "find"];
  const badShell = [
    ...["''", "'  '"].flatMap((value) => [
      ...shellNames.map((name) => name + " " + value),
      "rg fixture " + value,
      "grep fixture " + value,
      "head -n " + value + " /docs/fixture.md",
    ]),
    "cat",
    "head",
    "rg",
    "grep",
    "head -n",
  ];
  const extraCalls = [
    ...invalidScopes.map(([name, args]) => ({ name, arguments: JSON.stringify(args) })),
    ...[...badShell, ...shellNames.map((name) => name + " --help")].map((command) => ({
      name: "run_shell",
      arguments: JSON.stringify({ command }),
    })),
  ];
  const invalidArguments = ["null", "[]", '"text"', "42", "true", "{broken"];
  const names = ["search_workspace", "read_workspace", "list_workspace", "run_shell"];
  let rounds = 0;
  await withChatFixture(
    (body) => {
      assert.equal(body.stream, undefined);
      rounds += 1;
      if (rounds === 1) {
        return Response.json({
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  ...names.flatMap((name) =>
                    invalidArguments.map((args, index) => ({
                      id: `${name}-${index}`,
                      type: "function",
                      function: { name, arguments: args },
                    })),
                  ),
                  ...extraCalls.map((fn, i) => ({
                    id: "scope-" + i,
                    type: "function",
                    function: fn,
                  })),
                  ...commands.map((command, index) => ({
                    id: `shell-${index}`,
                    type: "function",
                    function: { name: "run_shell", arguments: JSON.stringify({ command }) },
                  })),
                ],
              },
            },
          ],
        });
      }
      const results = body.messages
        .filter((message) => message.role === "tool")
        .map((message) => JSON.parse(message.content ?? ""));
      const invalidCount = names.length * invalidArguments.length;
      const extras = results.splice(invalidCount, extraCalls.length);
      for (const result of extras.slice(0, invalidScopes.length + badShell.length))
        assert.ok(result.error, "expected a scope error");
      for (const result of extras.slice(-shellNames.length)) assert.match(result.output, /usage:/i);
      assert.equal(results.length, invalidCount + commands.length);
      for (const result of results.slice(0, invalidCount)) assert.match(result.error, /arguments/);
      assert.match(results[invalidCount].output, /fixture fixture/);
      assert.equal(results[invalidCount + 1].output, "---");
      assert.equal(results[invalidCount + 2].error, "file not mounted: missing");
      return Response.json({
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Recovered" } }],
      });
    },
    async () => {
      const response = await worker.fetch(chatRequest(secret), {
        OPENAI_API_KEY: "test",
        ASK_MOLTY_AUTH_SECRET: secret,
      });
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal(await response.text(), "Recovered");
      assert.equal(rounds, 2);
    },
  );
  console.log(
    "tool arguments ok: malformed JSON and non-object arguments return recoverable errors",
  );
}

async function smokeApiErrors(): Promise<void> {
  const origin = "https://docs.openclaw.ai";
  const chat = origin + "/ask-molty/api/chat";
  const session = origin + "/ask-molty/api/session";
  const valid = chatRequest(oidcEnv.ASK_MOLTY_AUTH_SECRET);
  const post = (body: string) =>
    new Request(chat, { method: "POST", headers: valid.headers, body });

  async function check(
    request: Request,
    status: number,
    code: string,
    error: string,
    env: Env = oidcEnv,
  ) {
    const response = await worker.fetch(request, env);
    assert.equal(response.status, status, code);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    const result = await response.json<{
      code: string;
      error: string;
      authenticated?: boolean;
      provider?: string | null;
    }>();
    assert.equal(result.code, code);
    assert.equal(result.error, error);
    if (status === 401) assert.equal(result.authenticated, false);
    if (request.method === "GET") assert.equal(result.provider, null);
  }

  const expired = signedFixture({ provider: "openclaw-id", sub: "fixture", exp: 1 });
  for (const code of ["signin_required", "session_expired"]) {
    const headers = new Headers({ Origin: origin });
    if (code === "session_expired") headers.set("Cookie", `ask_molty_session=${expired}`);
    const error = "OpenClaw ID verification required";
    await check(new Request(session, { headers }), 401, code, error);
    await check(new Request(chat, { headers }), 401, code, error);
    await check(new Request(chat, { method: "POST", headers }), 401, code, error);
    const head = await worker.fetch(new Request(session, { method: "HEAD", headers }), oidcEnv);
    assert.equal(head.status, 401);
    assert.equal(head.body, null);
  }
  await check(
    new Request(chat, { method: "POST" }),
    403,
    "origin_not_allowed",
    "origin not allowed",
  );
  await check(valid, 500, "chat_not_configured", "OPENAI_API_KEY missing", {
    ...oidcEnv,
    OPENAI_API_KEY: "",
  });
  await check(valid, 500, "signin_not_configured", "Sign-in is not configured.", {
    ...oidcEnv,
    ASK_MOLTY_AUTH_SECRET: undefined,
  });
  await check(post("{"), 400, "invalid_json", "Invalid JSON");
  await check(post("{}"), 400, "message_required", "message required");
  await check(
    post(JSON.stringify({ message: "x".repeat(2001) })),
    400,
    "message_too_long",
    "message too long",
  );
  console.log("API errors ok: stable codes, unchanged statuses and session fields");
}

async function checkSignInError(response: Response, status: number, code: string, retry = true) {
  assert.equal(response.status, status, code);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.ok(!response.headers.has("Location") && !response.headers.has("Set-Cookie"));
  assert.match(response.headers.get("content-type") ?? "", /text\/html/);
  const html = await response.text();
  assert.ok(html.includes(`<code>${code}</code>`), `expected ${code}`);
  assert.equal(html.includes(">Sign in again</a>"), retry, code);
  return html;
}

async function smokeOidcRecovery(): Promise<void> {
  const origin = "https://documentation.openclaw.ai";
  const returnTo = origin + "/install?tab=setup&os=mac#next";
  const start = new URL("/ask-molty/sign-in", origin);
  start.searchParams.set("return_to", returnTo);
  const callback = origin + "/ask-molty/auth/oidc-callback";
  const exchanges: URLSearchParams[] = [];
  const originalNow = Date.now;
  let now = Date.UTC(2026, 0, 1);
  const existing = signedFixture({ provider: "github", sub: "fixture", exp: now / 1000 + 86400 });
  const headers = { Cookie: `ask_molty_session=${existing}` };

  async function visit(url: URL) {
    return worker.fetch(new Request(url, { headers }), oidcEnv);
  }

  async function jsonError(url: URL) {
    const request = new Request(url, { headers: { Accept: "application/json" } });
    const response = await worker.fetch(request, oidcEnv);
    assert.equal(response.status, 400);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.ok(!response.headers.has("Set-Cookie"));
    return response.json<{ code: string; error: string; provider_error?: string }>();
  }

  async function authorize(url: URL) {
    assert.equal(url.origin, origin);
    assert.equal(url.pathname, start.pathname);
    assert.ok(url.searchParams.get("return_to") === returnTo);
    assert.ok(!url.searchParams.has("code"));
    const response = await visit(url);
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.ok(!response.headers.has("Set-Cookie"));
    const issuer = new URL(response.headers.get("Location")!);
    assert.equal(issuer.origin + issuer.pathname, oidcEnv.OPENCLAW_ID_ISSUER + "/oauth2/authorize");
    assert.ok(issuer.searchParams.get("redirect_uri") === callback);
    const state = issuer.searchParams.get("state");
    assert.ok(state);
    const result = new URL(callback);
    result.searchParams.set("state", state);
    result.searchParams.set("code", crypto.randomUUID());
    return result;
  }

  async function expire(url: URL) {
    now += 601_000;
    const count = exchanges.length;
    const response = await visit(url);
    assert.equal(exchanges.length, count, "expired callback exchanged a code");
    assert.ok(!response.headers.has("Set-Cookie"));
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    return response;
  }

  async function restart(url: URL) {
    const response = await expire(url);
    assert.equal(response.status, 302, "expired sign-in should restart on the Worker");
    return new URL(response.headers.get("Location")!);
  }

  async function complete(url: URL) {
    const count = exchanges.length;
    const response = await visit(url);
    assert.equal(response.status, 302);
    assert.ok(response.headers.get("Location") === returnTo);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.equal(exchanges.length, count + 1);
    assert.ok(exchanges[count]?.get("code") === url.searchParams.get("code"));
    assert.ok(exchanges[count]?.get("redirect_uri") === callback);
    const cookie = response.headers.get("Set-Cookie")?.split(";")[0];
    assert.ok(cookie);
    const session = await worker.fetch(
      new Request(origin + "/ask-molty/api/session", { headers: { Cookie: cookie } }),
      oidcEnv,
    );
    assert.equal(session.status, 200);
    assert.deepEqual(await session.json(), { authenticated: true, provider: "openclaw-id" });
  }

  Date.now = () => now;
  try {
    await withMockNetwork(
      async (url, init) => {
        assert.ok(url === tokenUrl && init?.body instanceof URLSearchParams);
        exchanges.push(init.body);
        return Response.json({ id_token: fakeIdToken("fixture@example.test") });
      },
      async () => {
        const fresh = await authorize(start);
        now += 600_000;
        await complete(fresh);

        const expired = await authorize(start);
        const retry = await restart(expired);
        const changed = new URL(retry);
        changed.searchParams.set("return_to", origin + "/other");
        const forged = new URL(retry);
        forged.searchParams.set("restart", forged.searchParams.get("restart") + "x");
        await checkSignInError(await visit(changed), 400, "signin_response_invalid", false);
        await checkSignInError(await visit(forged), 400, "signin_state_invalid", false);
        await complete(await authorize(retry));

        const first = await authorize(start);
        const second = await authorize(await restart(first));
        const stopped = await expire(second);
        const html = await checkSignInError(stopped, 400, "signin_state_expired");
        assert.ok(html.includes("expired") && html.includes("10 minutes"));
        const expiredError = await jsonError(second);
        assert.equal(expiredError.code, "signin_state_expired");
        assert.ok(html.includes(expiredError.error));
        const href = html.match(/href="([^"]+)">Sign in again<\/a>/)?.[1];
        assert.ok(href);
        const manual = new URL(href, origin);
        assert.ok(manual.href === start.href);
        await complete(await authorize(manual));

        const denied = await authorize(start);
        denied.searchParams.delete("code");
        const count = exchanges.length;
        await checkSignInError(await visit(denied), 400, "signin_response_invalid");
        denied.searchParams.set("error", "access_denied");
        denied.searchParams.set("error_description", "private-diagnostic");
        const cancelled = await checkSignInError(await visit(denied), 400, "provider_error");
        assert.ok(cancelled.includes("access_denied") && cancelled.includes("cancelled"));
        assert.ok(!cancelled.includes("private-diagnostic"));
        const cancellation = await jsonError(denied);
        assert.equal(cancellation.code, "provider_error");
        assert.equal(cancellation.provider_error, "access_denied");
        assert.ok(cancelled.includes(cancellation.error));
        for (const value of ["login_required", "x".repeat(64), "x".repeat(65), "<script>", "BAD"]) {
          denied.searchParams.set("error", value);
          const page = await checkSignInError(await visit(denied), 400, "provider_error");
          assert.equal(page.includes(value), value === "login_required" || value.length === 64);
        }
        denied.searchParams.delete("state");
        assert.equal((await jsonError(denied)).provider_error, undefined);
        await checkSignInError(await visit(denied), 400, "provider_error", false);
        const unconfigured = await worker.fetch(new Request(start), {
          ...oidcEnv,
          OPENCLAW_ID_CLIENT_ID: undefined,
        });
        await checkSignInError(unconfigured, 500, "signin_not_configured");

        const bad = await authorize(start);
        bad.searchParams.set("state", bad.searchParams.get("state") + "x");
        now += 601_000;
        const past = now / 1000 - 1;
        for (const request of [
          new Request(bad),
          oidcRequest({ r: returnTo, exp: String(past) }),
          oidcRequest({ r: returnTo, exp: past, restarted: "true" }),
        ]) {
          await checkSignInError(
            await worker.fetch(request, oidcEnv),
            400,
            "signin_state_invalid",
            false,
          );
        }
        for (const exp of [past, past + 600]) {
          const foreign = oidcRequest({ r: "https://example.test/install", exp });
          await checkSignInError(
            await worker.fetch(foreign, oidcEnv),
            400,
            "signin_response_invalid",
            false,
          );
        }
        assert.equal(exchanges.length, count);
        const session = await visit(new URL("/ask-molty/api/session", origin));
        assert.deepEqual(await session.json(), { authenticated: true, provider: "github" });
      },
    );
  } finally {
    Date.now = originalNow;
  }
  console.log("OIDC recovery ok: one automatic restart, manual retry and invalid states");
}

async function smokeOidcTokenBodyTimeout(): Promise<void> {
  const request = oidcRequest();
  const previousTimeout = oidcTimeouts.requestMs;
  oidcTimeouts.requestMs = 30;
  let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let aborted = false;
  try {
    await withMockNetwork(
      async (_url, init) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              bodyController = controller;
              controller.enqueue(new TextEncoder().encode("{"));
              init?.signal?.addEventListener(
                "abort",
                () => {
                  aborted = true;
                  controller.error(new DOMException("Synthetic abort", "AbortError"));
                },
                { once: true },
              );
            },
          }),
        ),
      async () => {
        const response = await withinDeadline(worker.fetch(request, oidcEnv), "OIDC body");
        const page = await checkSignInError(response, 504, "issuer_timeout");
        assert.match(page, /OpenClaw ID verification timed out/);
        assert.equal(aborted, true);
      },
    );
  } finally {
    bodyController?.error(new Error("test cleanup"));
    oidcTimeouts.requestMs = previousTimeout;
  }
  console.log("OIDC body timeout ok: stalled token body aborts without creating a session");
}

function smokeWorkspaceIdentifiers(): void {
  const files: WorkspaceFile[] = [
    {
      path: "/workspace/github/issue-123.md",
      kind: "github",
      url: "https://github.com/openclaw/openclaw/issues/123",
      content: "Settings regression: preserve this exact issue detail.",
    },
    {
      path: "/workspace/github/pr-456.md",
      kind: "github",
      url: "https://github.com/openclaw/openclaw/pull/456",
      content: "Settings regression: preserve this exact PR detail.",
    },
  ];
  const results = searchWorkspace(files, "settings");
  assert.equal(results.length, 2);
  for (const result of results) {
    const expected = files.find((file) => file.url === result.path);
    assert.ok(expected);
    assert.equal(readWorkspace(files, result.path), expected, "search result must be readable");
    assert.equal(readWorkspace(files, expected.path), expected);
    assert.equal(readWorkspace(files, expected.path.replace("/workspace/", "")), expected);
  }
  assert.equal(readWorkspace(files, "https://example.test/issues/123"), undefined);
  assert.equal(readWorkspace(files, `${files[0]?.url}/extra`), undefined);
  console.log("workspace identifiers ok: GitHub search results can be read directly");
}

async function smokeJsonlChunkBoundaries(): Promise<void> {
  const sourceIndexUrl = "https://example.test/chunks/source-index.jsonl";
  const filler = `${JSON.stringify({ path: "src/filler.ts", search: "unrelated" })}\n`;
  const target = JSON.stringify({ path: "src/needle.ts", search: "chunkneedle" });
  const text = filler.repeat(Math.ceil(1_100_000 / filler.length)) + target;
  const bytes = new TextEncoder().encode(text);
  const limit = 1_048_576;
  const unfinished = (size: number) => new TextEncoder().encode(`${" ".repeat(size)}\n${target}`);
  for (const [input, chunkSize, expected] of [
    [bytes, 4096, true],
    [bytes, 1_100_000, true],
    [bytes, bytes.byteLength, true],
    [unfinished(limit), limit, true],
    [unfinished(limit + 1), limit + 1, false],
  ] as const) {
    await withMockNetwork(
      async (url) => {
        if (url === sourceIndexUrl)
          return new Response(trackedBytes(input, { bytes: 0 }, chunkSize));
        if (url === docsIndexUrl)
          return Response.json({
            entries: [{ url: "/fixture", search: "chunkneedle ".repeat(100) }],
          });
        return new Response(githubIndex);
      },
      async () => {
        const { files } = await buildWorkspace(
          { ...retrievalEnv, SOURCE_INDEX_URL: sourceIndexUrl },
          "chunkneedle",
        );
        assert.equal(
          files.some((file) => file.path === "src/needle.ts"),
          expected,
          `unexpected last JSONL record visibility with ${chunkSize}-byte chunks`,
        );
      },
    );
  }
  console.log("JSONL chunk boundaries ok: large chunks preserve later records and the final line");
}

function smokeAuthRouting(): void {
  const canonical = normalizeDocsReturnTo("https://docs.clawhub.ai/plugins");
  if (canonical !== "https://docs.clawhub.ai/plugins") {
    throw new Error(`auth routing: canonical docs return changed to ${canonical}`);
  }

  const legacy = normalizeDocsReturnTo("https://hub.openclaw.ai/docs/plugins?tab=publish");
  if (legacy !== "https://docs.clawhub.ai/plugins?tab=publish") {
    throw new Error(`auth routing: legacy docs return did not canonicalize: ${legacy}`);
  }

  const docsSite = normalizeDocsReturnTo("https://docs.openclaw.ai/install");
  if (docsSite !== "https://docs.openclaw.ai/install") {
    throw new Error(`auth routing: docs site return changed to ${docsSite}`);
  }

  if (normalizeDocsReturnTo("https://example.com/docs") !== null) {
    throw new Error("auth routing: unrelated docs origin was accepted");
  }

  console.log("auth routing ok: ClawHub docs origins accepted and canonicalized");
}

async function smokeRuntimeRetrieval(): Promise<void> {
  const env = retrievalEnv;
  const emptyIndex = " ".repeat(1000);
  const docsIndex = JSON.stringify({
    version: 1,
    entries: [
      {
        title: "Getting started",
        url: "/start/getting-started",
        snippet: "Install and configure OpenClaw.",
        search: "getting started install configure ".repeat(80),
      },
    ],
  });

  const sourceIndex = `${JSON.stringify({
    path: "src/settings.ts",
    search: "settings implementation issue ".repeat(80),
  })}\n`;
  const docsCorpus = [
    "# Deep fallback page",
    "Source: https://docs.openclaw.ai/deep/fallback",
    "",
    "obscure fallback phrase ".repeat(80),
  ].join("\n");

  const firstCalls: string[] = [];
  const storedCalls: string[] = [];
  await withMockNetwork(
    async (url) => {
      storedCalls.push(url);
      if (url === githubIndexUrl) return new Response(githubIndex);
      return new Response("missing", { status: 522 });
    },
    async () => {
      const { files } = await buildWorkspace(
        {
          ...env,
          DOCS_ARTIFACTS: fakeR2({
            "docs-search.json": docsIndex,
            "source-index.jsonl": sourceIndex,
          }),
        },
        "getting started settings implementation issue",
      );
      if (!files.some((file) => file.path === "/docs/start__getting-started.md")) {
        throw new Error("runtime retrieval: R2 docs index was not mounted");
      }
      if (!files.some((file) => file.kind === "source")) {
        throw new Error("runtime retrieval: R2 source index was not mounted");
      }
    },
  );
  if (storedCalls.includes(docsIndexUrl) || storedCalls.includes(sourceIndexUrl)) {
    throw new Error("runtime retrieval: public docs host used despite usable R2 artifacts");
  }
  console.log("runtime retrieval ok: R2 survives public docs host outage");

  await withMockNetwork(
    async (url) => {
      firstCalls.push(url);
      if (url === docsIndexUrl) return new Response(docsIndex);
      if (url === sourceIndexUrl || url === githubIndexUrl) return new Response(emptyIndex);
      return new Response("missing", { status: 404 });
    },
    async () => {
      const { files } = await buildWorkspace(env, "getting started");
      if (
        !files.some(
          (file) =>
            file.path === "/docs/start__getting-started.md" &&
            file.url === "https://example.test/start/getting-started",
        )
      ) {
        throw new Error("runtime retrieval: docs-search.json record was not mounted");
      }
    },
  );
  if (firstCalls.includes(docsCorpusUrl)) {
    throw new Error("runtime retrieval: docs corpus loaded despite a usable docs index");
  }
  console.log("runtime retrieval ok: docs-search.json mounted without corpus fetch");

  await withMockNetwork(
    async (url) => {
      if (url === docsIndexUrl) return new Response("missing", { status: 503 });
      if (url === docsCorpusUrl) return new Response(docsCorpus);
      if (url === sourceIndexUrl || url === githubIndexUrl) return new Response(emptyIndex);
      return new Response("missing", { status: 404 });
    },
    async () => {
      const { files } = await buildWorkspace(env, "obscure fallback phrase");
      if (!files.some((file) => file.url === "https://docs.openclaw.ai/deep/fallback")) {
        throw new Error("runtime retrieval: docs corpus fallback was not mounted");
      }
    },
  );
  console.log("runtime retrieval ok: docs corpus fallback mounted after index failure");

  await withMockNetwork(
    async (url) => {
      if (url === sourceIndexUrl) return new Response(sourceIndex);
      if (url === githubIndexUrl) return new Response(githubIndex);
      return new Response("missing", { status: 522 });
    },
    async () => {
      const { files } = await buildWorkspace(env, "settings implementation issue");
      if (!files.some((file) => file.path === "/workspace/docs/unavailable.md")) {
        throw new Error("runtime retrieval: missing docs unavailable workspace note");
      }
      if (!files.some((file) => file.kind === "source")) {
        throw new Error("runtime retrieval: source context was blocked by docs outage");
      }
      if (!files.some((file) => file.kind === "github")) {
        throw new Error("runtime retrieval: GitHub context was blocked by docs outage");
      }
    },
  );
  console.log("runtime retrieval ok: docs outage keeps source and GitHub context");
}

async function smokeSnapshot() {
  const stamp = "2026-05-06T04:00:00Z";
  const boundary = Date.parse(stamp) + 7 * 86400000;
  assert.doesNotMatch(githubGrounding(stamp, boundary), /more than 7/);
  assert.match(githubGrounding(stamp, boundary + 1), /more than 7 days old/);
  for (const invalid of [undefined, "not a date", "2099-01-01T00:00:00Z"])
    assert.match(githubGrounding(invalid, boundary), /outdated.*Do not report any state or count/);

  const live = artifactUrls["/ask-molty/github-search.jsonl"]!;
  for (const slot of ["live", "previous", "legacy"]) {
    const url = slot === "legacy" ? live.replace("-live", "") : live.replace("-live", "-" + slot);
    const text =
      slot === "legacy"
        ? githubIndex
        : JSON.stringify({
            ...JSON.parse(githubIndex),
            dataAsOf: stamp,
            state: "closed",
            mergedAt: stamp,
            url: "https://github.com/openclaw/openclaw/pull/123",
          }) + "\n";
    await withMockNetwork(
      async (input, init) => {
        if (input === url) return new Response(text);
        if (input.startsWith("https://github.com/")) return new Response(null, { status: 404 });
        if (input.endsWith("docs-search.json"))
          return Response.json({ entries: [{ url: "/fixture", search: "fixture ".repeat(150) }] });
        if (input.endsWith("/chat/completions")) {
          const body: ChatBody = JSON.parse(String(init?.body));
          const prompt = body.messages[0]!.content!;
          assert.match(prompt, /Never present GitHub states or counts as current/);
          assert.match(prompt, /pulls\?q=is%3Apr/);
          assert.match(prompt, /issues\?q=is%3Aissue/);
          if (slot === "legacy") assert.match(prompt, /outdated and has no reliable timestamp/);
          else {
            assert.ok(prompt.includes(stamp));
            assert.match(prompt, /as of 2026-05-06/);
            assert.match(body.messages[1]!.content!, /merged_at: 2026-05-06/);
          }
          return Response.json({
            choices: [{ finish_reason: "stop", message: { role: "assistant", content: "OK" } }],
          });
        }
        return Response.json({ path: "unrelated", search: "unrelated" });
      },
      async () => {
        const secret = "fixture";
        const env = { OPENAI_API_KEY: "test", ASK_MOLTY_AUTH_SECRET: secret };
        const chat = await worker.fetch(chatRequest(secret, "GitHub issue settings #123"), env);
        assert.equal(await chat.text(), "OK");
        const proxy = await worker.fetch(
          new Request("https://docs.openclaw.ai/ask-molty/github-search.jsonl"),
          env,
        );
        assert.equal(await proxy.text(), text);
      },
    );
  }
}

async function smokeOpenPullRequestSummary(): Promise<void> {
  const records = [
    ...Array.from({ length: 101 }, (_, i) => [100 + i, "pull", "open"]),
    [10, "pull", "open"],
    [11, "pull", "closed"],
    [12, "issues", "open"],
    [13, "pull", "open"],
  ];
  const index = records
    .map(([number, kind, state]) =>
      JSON.stringify({
        path: `github/${number}`,
        search: "open requests",
        number,
        state,
        url: `https://github.com/openclaw/openclaw/${kind}/${number}`,
      }),
    )
    .join("\n");
  await withMockNetwork(
    async (url) => {
      if (url === githubIndexUrl) return new Response(index);
      if (url === docsIndexUrl)
        return Response.json({ entries: [{ url: "/guide", search: "guide ".repeat(200) }] });
      return Response.json({ path: "unrelated", search: "unrelated" });
    },
    async () => {
      const { files } = await buildWorkspace(retrievalEnv, "list open pull requests");
      const summary = files.find((file) => file.path === "/workspace/github/open-pull-requests.md");
      assert.ok(summary);
      assert.match(summary.content, /Total open pull requests in indexed GitHub data: 103/);
      const pulls = summary.content.match(/PR #\d+/g);
      assert.equal(pulls?.length, 100);
      assert.equal(pulls[0], "PR #200");
      assert.equal(pulls.at(-1), "PR #101");
    },
  );
}

async function smokeRetrievalFetchTimeout(): Promise<void> {
  const env = retrievalEnv;
  const rawUrl = "https://example.test/raw/settings.ts";
  const docsIndex = JSON.stringify({
    version: 1,
    entries: [
      {
        title: "Settings",
        url: "/settings",
        snippet: "Settings implementation.",
        search: "settings implementation issue ".repeat(80),
      },
    ],
  });
  const sourceIndex = `${JSON.stringify({
    path: "src/settings.ts",
    search: "settings implementation issue ".repeat(80),
    rawUrl,
    url: "https://github.com/openclaw/openclaw/blob/main/src/settings.ts",
  })}\n`;
  const signals = new Map<string, AbortSignal | undefined>();

  await withMockNetwork(
    async (url, init) => {
      signals.set(url, init?.signal ?? undefined);
      if (url === docsIndexUrl) return new Response(docsIndex);
      if (url === sourceIndexUrl) return new Response(sourceIndex);
      if (url === githubIndexUrl) return new Response(githubIndex);
      if (url === rawUrl) return new Response("export const settings = 1;\n");
      return new Response("missing", { status: 404 });
    },
    async () => {
      await buildWorkspace(env, "settings implementation issue");
    },
  );

  for (const url of [docsIndexUrl, sourceIndexUrl, githubIndexUrl, rawUrl]) {
    if (!(signals.get(url) instanceof AbortSignal)) {
      throw new Error(`retrieval fetch timeout: ${url} has no AbortSignal`);
    }
  }
  if (signals.has(docsCorpusUrl)) {
    throw new Error("retrieval fetch timeout: docs corpus fetched despite a usable index");
  }
  console.log("retrieval fetch timeout ok: corpus, index, and rawUrl fetches pass AbortSignal");

  const previousHeaderMs = retrievalTimeouts.headerMs;
  retrievalTimeouts.headerMs = 20;
  try {
    await withMockNetwork(
      async (_url, init) => hangUntilAborted(init),
      async () => {
        const { files } = await withinDeadline(
          buildWorkspace(env, "settings implementation issue"),
          "retrieval",
        );
        if (!files.some((file) => file.path === "/workspace/docs/unavailable.md")) {
          throw new Error("retrieval fetch timeout: hung indexes did not fail closed");
        }
        if (files.some((file) => file.kind === "source" || file.kind === "github")) {
          throw new Error("retrieval fetch timeout: hung indexes still mounted source or GitHub");
        }
      },
    );
  } finally {
    retrievalTimeouts.headerMs = previousHeaderMs;
  }
  console.log("retrieval fetch timeout ok: hung corpus and index fetches abort");

  retrievalTimeouts.headerMs = 20;
  try {
    let rawHung = false;
    await withMockNetwork(
      async (url, init) => {
        if (url === docsIndexUrl) return new Response(docsIndex);
        if (url === sourceIndexUrl) return new Response(sourceIndex);
        if (url === githubIndexUrl) return new Response(githubIndex);
        if (url === rawUrl) {
          rawHung = true;
          return hangUntilAborted(init);
        }
        return new Response("missing", { status: 404 });
      },
      async () => {
        const { files } = await withinDeadline(
          buildWorkspace(env, "settings implementation issue"),
          "source rawUrl",
        );
        assert.ok(rawHung, "source rawUrl was not fetched");
        if (!files.some((file) => file.kind === "source")) {
          throw new Error("retrieval fetch timeout: hung rawUrl blocked source context");
        }
      },
    );
  } finally {
    retrievalTimeouts.headerMs = previousHeaderMs;
  }
  console.log(
    "retrieval fetch timeout ok: hung source rawUrl fetch aborts without blocking the mount",
  );
}

async function withinDeadline<T>(operation: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not finish within 500 ms`)), 500);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function hangUntilAborted(init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const signal = init?.signal;
    if (!signal) return;
    const fail = () => {
      const error = new Error("The operation was aborted due to timeout");
      error.name = "TimeoutError";
      reject(error);
    };
    if (signal.aborted) fail();
    else signal.addEventListener("abort", fail, { once: true });
  });
}

async function smokeOpenAIFetchTimeout(): Promise<void> {
  const env: Env = { OPENAI_API_KEY: "test" };
  const messages = [{ role: "user" as const, content: "ping" }];
  const signals: Array<AbortSignal | undefined> = [];

  await withMockNetwork(
    async (url, init) => {
      if (!url.includes("api.openai.com/v1/chat/completions")) {
        return new Response("missing", { status: 404 });
      }
      signals.push(init?.signal ?? undefined);
      if (init?.body && String(init.body).includes('"stream":true')) {
        return new Response("data: [DONE]\n\n", {
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      return Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] });
    },
    async () => {
      await openAI(env, messages, false);
      const stream = await streamAnswer(env, messages);
      await stream.pipeTo(new WritableStream());
    },
  );

  if (signals.length !== 2) {
    throw new Error(`OpenAI fetch timeout: expected 2 chat fetches, got ${signals.length}`);
  }
  for (const [index, signal] of signals.entries()) {
    if (!(signal instanceof AbortSignal)) {
      throw new Error(`OpenAI fetch timeout: fetch ${index + 1} has no AbortSignal`);
    }
  }
  console.log("openai fetch timeout ok: chat and tool fetches pass AbortSignal");

  const previousHeaderMs = openAITimeouts.headerMs;
  const previousIdleMs = openAITimeouts.bodyIdleMs;
  openAITimeouts.headerMs = 20;
  try {
    await withMockNetwork(
      async (url, init) => {
        if (!url.includes("api.openai.com/v1/chat/completions")) {
          return new Response("missing", { status: 404 });
        }
        return hangUntilAborted(init);
      },
      async () => {
        await assert.rejects(
          withinDeadline(openAI(env, messages, true), "tool fetch"),
          /OpenAI request timed out/,
        );
        await assert.rejects(
          withinDeadline(streamAnswer(env, messages), "stream fetch"),
          /OpenAI request timed out/,
        );
      },
    );
  } finally {
    openAITimeouts.headerMs = previousHeaderMs;
  }
  console.log("openai fetch timeout ok: hung chat and tool fetches abort");

  openAITimeouts.headerMs = 30;
  openAITimeouts.bodyIdleMs = 80;
  try {
    let toolBodyCancelled = false;
    await withMockNetwork(
      async (url) => {
        if (!url.includes("api.openai.com/v1/chat/completions")) {
          return new Response("missing", { status: 404 });
        }
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"choices":['));
            },
            cancel() {
              toolBodyCancelled = true;
            },
          }),
          { headers: { "Content-Type": "application/json" } },
        );
      },
      async () => {
        await assert.rejects(
          withinDeadline(openAI(env, messages, true), "tool response"),
          /idle timed out/,
        );
      },
    );
    if (!toolBodyCancelled) throw new Error("OpenAI timed-out tool response was not cancelled");

    await withMockNetwork(
      async (url) => {
        if (!url.includes("api.openai.com/v1/chat/completions")) {
          return new Response("missing", { status: 404 });
        }
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              const encoder = new TextEncoder();
              controller.enqueue(
                encoder.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'),
              );
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      },
      async () => {
        const stream = await streamAnswer(env, messages);
        await assert.rejects(
          withinDeadline(stream.pipeTo(new WritableStream()), "stream response"),
          /idle timed out/,
        );
      },
    );

    openAITimeouts.headerMs = 40;
    openAITimeouts.bodyIdleMs = 200;
    await withMockNetwork(
      async (url) => {
        if (!url.includes("api.openai.com/v1/chat/completions")) {
          return new Response("missing", { status: 404 });
        }
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              const encoder = new TextEncoder();
              controller.enqueue(
                encoder.encode('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'),
              );
              setTimeout(() => {
                controller.enqueue(
                  encoder.encode('data: {"choices":[{"delta":{"content":"b"}}]}\n\n'),
                );
                controller.enqueue(encoder.encode("data: [DONE]\n\n"));
                controller.close();
              }, 80);
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      },
      async () => {
        const stream = await streamAnswer(env, messages);
        assert.equal(await withinDeadline(new Response(stream).text(), "healthy stream"), "ab");
      },
    );
  } finally {
    openAITimeouts.headerMs = previousHeaderMs;
    openAITimeouts.bodyIdleMs = previousIdleMs;
  }
  console.log(
    "openai fetch timeout ok: response bodies are idle-bounded without cutting a healthy stream",
  );
}

async function smokeOidcTokenJsonParse(): Promise<void> {
  const env = oidcEnv;
  const request = oidcRequest();
  const cases: Array<{ label: string; body: string; contentType: string }> = [
    { label: "HTML", body: "<!doctype html><title>OpenClaw ID</title>", contentType: "text/html" },
    { label: "empty", body: "", contentType: "application/json" },
    { label: "null", body: "null", contentType: "application/json" },
    { label: "primitive", body: "42", contentType: "application/json" },
    { label: "missing id_token", body: "{}", contentType: "application/json" },
    { label: "non-string id_token", body: '{"id_token":42}', contentType: "application/json" },
  ];

  for (const tokenCase of cases) {
    await withMockNetwork(
      async (url) => {
        if (url !== tokenUrl) return new Response("missing", { status: 404 });
        return new Response(tokenCase.body, {
          status: 200,
          headers: { "Content-Type": tokenCase.contentType },
        });
      },
      async () => {
        const response = await worker.fetch(request, env);
        const body = await checkSignInError(response, 401, "token_exchange_failed");
        assert.match(body, /OpenClaw ID verification failed/, tokenCase.label);
        assert.match(body, /<title>Ask Molty verification failed<\/title>/, tokenCase.label);
      },
    );
  }
  console.log("oidc token json parse ok: invalid JSON and token shapes fail verification");
}

async function smokeOidcTokenFetchTimeout(): Promise<void> {
  const env = oidcEnv;
  const request = oidcRequest();

  await withMockNetwork(
    async (url) => {
      if (url !== tokenUrl) return new Response("missing", { status: 404 });
      throw new TypeError("TLS failure with synthetic-private-diagnostic");
    },
    async () => {
      const response = await worker.fetch(request, env);
      const body = await checkSignInError(response, 502, "issuer_unreachable");
      assert.match(body, /Ask Molty verification failed/);
      assert.match(body, /try again/);
      assert.match(body, /docs operator/);
      assert.match(body, /certificate chain/);
      assert.doesNotMatch(body, /synthetic-private-diagnostic/);
    },
  );
  console.log("oidc token transport failure ok: actionable page without creating a session");

  const signals: Array<AbortSignal | undefined> = [];
  await withMockNetwork(
    async (url, init) => {
      if (url !== tokenUrl) return new Response("missing", { status: 404 });
      signals.push(init?.signal ?? undefined);
      return Response.json({ id_token: fakeIdToken("user@example.com") });
    },
    async () => {
      const response = await worker.fetch(request, env);
      if (response.status !== 302) {
        throw new Error(
          `OIDC token fetch: expected 302 after token exchange, got ${response.status}`,
        );
      }
    },
  );
  if (signals.length !== 1) {
    throw new Error(`OIDC token fetch: expected 1 token fetch, got ${signals.length}`);
  }
  if (!(signals[0] instanceof AbortSignal)) {
    throw new Error("OIDC token fetch: token exchange has no AbortSignal");
  }
  console.log("oidc token fetch timeout ok: token exchange passes AbortSignal");

  const previousRequestMs = oidcTimeouts.requestMs;
  oidcTimeouts.requestMs = 20;
  try {
    await withMockNetwork(
      async (url, init) => {
        if (url !== tokenUrl) return new Response("missing", { status: 404 });
        return hangUntilAborted(init);
      },
      async () => {
        const response = await withinDeadline(worker.fetch(request, env), "OIDC token");
        assert.equal(response.status, 504);
        assert.match(await response.text(), /OpenClaw ID verification timed out/);
        assert.equal(response.headers.get("set-cookie"), null);
      },
    );
  } finally {
    oidcTimeouts.requestMs = previousRequestMs;
  }
  console.log("oidc token fetch timeout ok: hung token exchange aborts to the retry page");
}

async function smokeArtifactFetchTimeout(): Promise<void> {
  const env: Env = { OPENAI_API_KEY: "test" };
  const artifactPath = "/ask-molty/github-search.jsonl";
  const artifactUrl = artifactUrls[artifactPath] ?? "";
  const request = new Request(`https://docs.openclaw.ai${artifactPath}`);

  const signals: Array<AbortSignal | undefined> = [];
  await withMockNetwork(
    async (url, init) => {
      if (url !== artifactUrl) return new Response("missing", { status: 404 });
      signals.push(init?.signal ?? undefined);
      return new Response('{"ok":true}\n', {
        headers: { "Content-Type": "application/x-ndjson" },
      });
    },
    async () => {
      const methods = ["HEAD", "GET", "GET", "GET"];
      const results = await Promise.all(
        methods.map((method) => worker.fetch(new Request(request, { method }), env)),
      );
      for (const [i, response] of results.entries()) {
        assert.equal(response.status, 200);
        assert.equal(await response.text(), methods[i] === "HEAD" ? "" : '{"ok":true}\n');
      }
    },
  );
  if (signals.length !== 1) {
    throw new Error(`artifact fetch: expected 1 upstream fetch, got ${signals.length}`);
  }
  if (!(signals[0] instanceof AbortSignal)) {
    throw new Error("artifact fetch: upstream fetch has no AbortSignal");
  }
  console.log("artifact fetch timeout ok: proxy fetch passes AbortSignal");

  const previousHeaderMs = artifactTimeouts.headerMs;
  artifactTimeouts.headerMs = 20;
  try {
    await withMockNetwork(
      async (url, init) => {
        if (url !== artifactUrl) return new Response("missing", { status: 404 });
        return hangUntilAborted(init);
      },
      async () => {
        for (const method of ["GET", "HEAD"]) {
          const response = await withinDeadline(
            worker.fetch(new Request(request, { method }), env),
            "artifact",
          );
          assert.equal(response.status, 504);
          assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
          const body = await response.text();
          if (method === "HEAD") assert.equal(body, "");
          else assert.match(body, /timed out/);
        }
      },
    );

    await withMockNetwork(
      async (url, init) => {
        if (url === artifactUrl) return hangUntilAborted(init);
        if (url.includes("-previous")) throw new TypeError("previous unavailable");
        return new Response(githubIndex);
      },
      async () => {
        const response = await withinDeadline(worker.fetch(request, env), "legacy fallback");
        assert.equal(await response.text(), githubIndex);
      },
    );

    const oldDeadline = retrievalTimeouts.headerMs;
    retrievalTimeouts.headerMs = 180;
    try {
      for (const stall of [false, true]) {
        await withMockNetwork(
          async (url) => {
            if (url === artifactUrl)
              return stall
                ? new Response(new ReadableStream())
                : new Response(githubIndex + "invalid");
            if (url.includes("-previous"))
              return new Response(
                new ReadableStream({
                  start(controller) {
                    controller.error(new Error("body failed"));
                  },
                }),
              );
            if (url.endsWith("/github-search.jsonl")) return new Response(githubIndex);
            if (url === docsIndexUrl)
              return Response.json({
                entries: [{ url: "/fixture", search: "fixture ".repeat(150) }],
              });
            return Response.json({ path: "unrelated", search: "unrelated" });
          },
          async () => {
            const { files } = await withinDeadline(
              buildWorkspace({ ...retrievalEnv, GITHUB_INDEX_URL: artifactUrl }, "settings"),
              "body fallback",
            );
            assert.ok(files.some((file) => file.kind === "github" && file.url?.endsWith("/123")));
          },
        );
      }
    } finally {
      retrievalTimeouts.headerMs = oldDeadline;
    }
    const oldBody = artifactTimeouts.bodyMs;
    artifactTimeouts.bodyMs = 30;
    try {
      await withMockNetwork(
        async (url) => {
          if (url === artifactUrl) return new Response(new ReadableStream());
          if (url.includes("-previous"))
            return new Response("partial", { headers: { "Content-Length": "1024" } });
          return new Response(githubIndex);
        },
        async () => {
          Object.defineProperty(caches.default, "put", { value: async () => undefined });
          const response = await withinDeadline(worker.fetch(request, env), "public body fallback");
          assert.equal(await response.text(), githubIndex);
        },
      );
    } finally {
      artifactTimeouts.bodyMs = oldBody;
    }
    let slowBodySignal: AbortSignal | null | undefined;
    await withMockNetwork(
      async (_, init) => {
        slowBodySignal = init?.signal;
        return new Response(
          new ReadableStream({
            start(controller) {
              setTimeout(() => {
                controller.enqueue(new TextEncoder().encode('{"slow":true}\n'));
                controller.close();
              }, 60);
            },
          }),
        );
      },
      async () => {
        const response = await worker.fetch(request, env);
        assert.equal(await response.text(), '{"slow":true}\n');
        assert.ok(slowBodySignal);
        assert.equal(slowBodySignal.aborted, false, "header timer aborted a healthy body");
      },
    );

    let failedSignal: AbortSignal | null | undefined;
    const failure = new TypeError("artifact network failure");
    await withMockNetwork(
      async (_, init) => {
        failedSignal = init?.signal;
        throw failure;
      },
      async () => {
        await assert.rejects(worker.fetch(request, env), (error) => error === failure);
        await new Promise((resolve) => setTimeout(resolve, 60));
        assert.ok(failedSignal);
        assert.equal(failedSignal.aborted, false, "header timer leaked after fetch failure");
      },
    );
  } finally {
    artifactTimeouts.headerMs = previousHeaderMs;
  }
  console.log("artifact fetch timeout ok: hung proxy fetch aborts to 504");
}

function signedFixture(payload: unknown) {
  const encoded = base64UrlEncode(JSON.stringify(payload));
  const signature = createHmac("sha256", oidcEnv.ASK_MOLTY_AUTH_SECRET)
    .update(encoded)
    .digest("base64url");
  return `${encoded}.${signature}`;
}

function oidcRequest(
  payload: unknown = {
    r: "https://docs.openclaw.ai/install",
    exp: Math.floor(Date.now() / 1000) + 600,
  },
): Request {
  const url = new URL("https://docs.openclaw.ai/ask-molty/auth/oidc-callback");
  url.searchParams.set("state", signedFixture(payload));
  url.searchParams.set("code", crypto.randomUUID());
  return new Request(url);
}

function fakeIdToken(email: string): string {
  return `hdr.${base64UrlEncode(JSON.stringify({ email, sub: email }))}.sig`;
}

function base64UrlEncode(value: string): string {
  return Buffer.from(value).toString("base64url");
}

function deltaEvent(content: string): string {
  return JSON.stringify({ choices: [{ delta: { content } }] });
}

async function assertStreamText(events: string[], expected: string): Promise<void> {
  await withMockNetwork(
    async (url) => {
      assert.equal(url, "https://api.openai.com/v1/chat/completions");
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const event of [...events, "[DONE]"]) {
            controller.enqueue(encoder.encode(`data: ${event}\n\n`));
          }
          controller.close();
        },
      });
      return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
    },
    async () => {
      const stream = await streamAnswer({ OPENAI_API_KEY: "test" }, [
        { role: "user", content: "ping" },
      ]);
      assert.equal(await new Response(stream).text(), expected);
    },
  );
}

async function smokeMalformedOpenAISse(): Promise<void> {
  await assertStreamText(
    [
      deltaEvent("Hello"),
      "{not-valid-json",
      "null",
      "false",
      "42",
      '"not a chunk"',
      JSON.stringify({ choices: [{ delta: { content: { text: "not text" } } }] }),
      deltaEvent(" world"),
    ],
    "Hello world",
  );
}

async function smokeMalformedGithubBlobPercent(): Promise<void> {
  const truncated = "https://github.com/openclaw/openclaw/blob/abc1234/src/foo%";
  const invalidHex = "https://github.com/openclaw/openclaw/blob/abc1234/src/%ZZ";
  const invalidUtf8 = "https://github.com/openclaw/openclaw/blob/abc1234/src/%E0%A4#L2-L4";
  const encoded = "https://github.com/openclaw/openclaw/blob/abc1234/src/foo%20bar.ts#L3";

  const expected =
    "Hello [src/foo%](https://github.com/openclaw/openclaw/blob/abc1234/src/foo%) " +
    "[src/%ZZ](https://github.com/openclaw/openclaw/blob/abc1234/src/%ZZ) " +
    "[src/%E0%A4:L2-L4](https://github.com/openclaw/openclaw/blob/abc1234/src/%E0%A4#L2-L4) " +
    "[src/foo bar.ts:L3](https://github.com/openclaw/openclaw/blob/abc1234/src/foo%20bar.ts#L3) done";
  await assertStreamText(
    [deltaEvent("Hello "), deltaEvent(`${truncated} ${invalidHex} ${invalidUtf8} ${encoded} done`)],
    expected,
  );
}

async function smokeRetrievalBodyCaps(): Promise<void> {
  const env = retrievalEnv;
  const withDocs = {
    ...env,
    DOCS_ARTIFACTS: fakeR2({
      "docs-search.json": JSON.stringify({
        entries: [{ url: "/fixture", search: "huge source ".repeat(100) }],
      }),
    }),
  };
  const rawUrl = "https://example.test/raw/huge.ts";
  const sourceIndex = `${JSON.stringify({
    path: "src/huge.ts",
    search: "huge source implementation file ".repeat(80),
    rawUrl,
    url: "https://github.com/openclaw/openclaw/blob/main/src/huge.ts",
  })}\n`;

  const corpusPulled = { bytes: 0 };
  const corpusTotal = maxWorkspaceTextBytes + 2_000_000;
  await withMockNetwork(
    async (url) => {
      if (url === docsCorpusUrl) return new Response(trackedStream(corpusTotal, corpusPulled));
      return new Response("missing", { status: 404 });
    },
    async () => {
      await buildWorkspace(env, "obscure fallback phrase");
    },
  );
  assertCappedRead("docs corpus loadText", corpusPulled.bytes, corpusTotal, maxWorkspaceTextBytes);

  const jsonlPulled = { bytes: 0 };
  const jsonlTotal = maxJsonlStreamBytes + 2_000_000;
  await withMockNetwork(
    async (url) => {
      if (url === sourceIndexUrl) {
        return new Response(trackedStream(jsonlTotal, jsonlPulled, 65_536, true));
      }
      return new Response("missing", { status: 404 });
    },
    async () => {
      await buildWorkspace(withDocs, "huge source implementation");
    },
  );
  assertCappedRead("source JSONL stream", jsonlPulled.bytes, jsonlTotal, maxJsonlStreamBytes);

  const rawText = "漢".repeat(maxSourceRawChars + 4096);
  const rawBytes = new TextEncoder().encode(rawText);
  const rawPulled = { bytes: 0 };
  let sourceContent = "";
  await withMockNetwork(
    async (url) => {
      if (url === sourceIndexUrl) return new Response(sourceIndex);
      if (url === rawUrl) return new Response(trackedBytes(rawBytes, rawPulled, 4096));
      return new Response("missing", { status: 404 });
    },
    async () => {
      const { files } = await buildWorkspace(withDocs, "huge source implementation");
      const source = files.find((file) => file.kind === "source");
      if (!source) {
        throw new Error("retrieval body cap: source file was not mounted");
      }
      sourceContent = source.content;
    },
  );
  assertCappedRead(
    "source rawUrl loadText",
    rawPulled.bytes,
    rawBytes.byteLength,
    maxSourceRawBytes,
  );
  if (!sourceContent.includes("漢".repeat(maxSourceRawChars))) {
    throw new Error("retrieval body cap: multibyte source lost part of the context window");
  }
  console.log("retrieval body cap ok: corpus, JSONL, and rawUrl reads stay under caps");
}

function assertCappedRead(label: string, pulled: number, total: number, cap: number): void {
  if (pulled >= total) {
    throw new Error(`${label}: read entire ${total} byte body; expected stop near ${cap}`);
  }
  if (pulled > cap + 131_072) {
    throw new Error(`${label}: read ${pulled} bytes, far past cap ${cap}`);
  }
  if (pulled < 1) {
    throw new Error(`${label}: read no bytes`);
  }
}

function trackedStream(
  totalBytes: number,
  counter: { bytes: number },
  chunkSize = 65_536,
  lineDelimited = false,
): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream({
    pull(controller) {
      if (sent >= totalBytes) {
        controller.close();
        return;
      }
      const n = Math.min(chunkSize, totalBytes - sent);
      counter.bytes += n;
      sent += n;
      const chunk = new Uint8Array(n).fill(65);
      if (lineDelimited) chunk[n - 1] = 10;
      controller.enqueue(chunk);
    },
  });
}

function trackedBytes(
  bytes: Uint8Array,
  counter: { bytes: number },
  chunkSize: number,
): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(offset + chunkSize, bytes.byteLength);
      const chunk = bytes.subarray(offset, end);
      counter.bytes += chunk.byteLength;
      offset = end;
      controller.enqueue(chunk);
    },
  });
}

function fakeR2(objects: Record<string, string>): R2Bucket {
  return {
    get: async (key: string) => {
      const value = objects[key];
      return value === undefined
        ? null
        : {
            body: new Response(value).body,
            size: new TextEncoder().encode(value).byteLength,
            text: async () => value,
          };
    },
  } as unknown as R2Bucket;
}

async function withMockNetwork(
  fetchText: (url: string, init?: RequestInit) => Promise<Response>,
  run: () => Promise<void>,
): Promise<void> {
  const originalFetch = globalThis.fetch;
  const originalCaches = (globalThis as unknown as { caches?: CacheStorage }).caches;
  const cache = new Map<string, string>();
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return fetchText(url, init);
    },
  });
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    value: {
      default: {
        match: async (request: Request) => {
          const text = cache.get(request.url);
          return text === undefined ? undefined : new Response(text);
        },
        put: async (request: Request, response: Response) => {
          cache.set(request.url, await response.clone().text());
        },
      },
    },
  });
  try {
    await run();
  } finally {
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: originalFetch,
    });
    Object.defineProperty(globalThis, "caches", {
      configurable: true,
      value: originalCaches,
    });
  }
}
