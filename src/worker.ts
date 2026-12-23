import { allowedOrigins, normalizeDocsReturnTo } from "./auth";
import {
  buildWorkspace,
  displayPath,
  fetchArtifact,
  maxJsonlStreamBytes,
  githubIndexUrl,
  isTimeoutError,
  readWorkspace,
  searchWorkspace,
  workspaceContext,
} from "./retrieval";
import { systemPrompt } from "./prompt";
import type {
  Env,
  OpenAIChatResponse,
  OpenAIMessage,
  OpenAIStreamChunk,
  WorkspaceFile,
} from "./types";

const maxMessageLength = 2000;
const maxToolRounds = 4;
const maxShellOutput = 16_000;
export const openAITimeouts = {
  headerMs: 60_000,
  bodyIdleMs: 60_000,
};
export const oidcTimeouts = {
  requestMs: 60_000,
};
export const artifactTimeouts = {
  headerMs: 60_000,
  bodyMs: 60_000,
};
const authCookieName = "ask_molty_session";
const authCookieMaxAgeSeconds = 60 * 60 * 24 * 7;
export const artifactUrls: Record<string, string> = {
  "/ask-molty/github-search.jsonl": githubIndexUrl,
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS")
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    const pathname = new URL(request.url).pathname;
    if (pathname in artifactUrls) return serveArtifact(request, artifactUrls[pathname] ?? "");
    if (pathname === "/ask-molty/auth/oidc-callback" && request.method === "GET")
      return oidcCallback(request, env);
    if (request.method === "GET" || request.method === "HEAD") {
      if (isChatPath(pathname) || pathname === "/ask-molty/api/session")
        return sessionResponse(request, env);
      if (pathname === "/ask-molty/sign-in") return signInPage(request, env);
    }
    if (!isChatPath(pathname) || request.method !== "POST")
      return new Response("Not found", { status: 404 });
    if (!isAllowedChatOrigin(request))
      return json(request, { code: "origin_not_allowed", error: "origin not allowed" }, 403);
    const session = await readSession(request, env);
    if (session instanceof Response) return session;
    if (!env.OPENAI_API_KEY)
      return json(request, { code: "chat_not_configured", error: "OPENAI_API_KEY missing" }, 500);

    let message = "";
    try {
      const body = await request.json<{ message?: unknown }>();
      message = typeof body.message === "string" ? body.message.trim() : "";
    } catch {
      return json(request, { code: "invalid_json", error: "Invalid JSON" }, 400);
    }
    if (!message)
      return json(request, { code: "message_required", error: "message required" }, 400);
    if (message.length > maxMessageLength)
      return json(request, { code: "message_too_long", error: "message too long" }, 400);

    try {
      const { files: workspace, dataAsOf } = await buildWorkspace(env, message);
      const answer = await answerWithTools(env, message, workspace, dataAsOf);
      const headers = corsHeaders(request);
      headers.set("Content-Type", "text/plain; charset=utf-8");
      headers.set("Cache-Control", "no-store");
      headers.set("X-Content-Type-Options", "nosniff");
      headers.set("X-Workspace-File-Count", String(workspace.length));
      headers.set("X-Strategy", "workspace-tools-rag");
      return new Response(answer, { headers });
    } catch (error) {
      const message = publicErrorMessage(error);
      console.error("ask-molty chat failed", { error: message });
      return json(request, { code: "chat_failed", error: message }, 502);
    }
  },
};

type Artifact = { body: Blob | string; headers: Headers; status: number };
const downloads = new Map<string, Promise<Artifact>>();

async function serveArtifact(request: Request, url: string): Promise<Response> {
  if (!["GET", "HEAD"].includes(request.method))
    return new Response("Method not allowed", { status: 405 });
  const cache = caches.default;
  const cacheUrl = new URL(request.url);
  cacheUrl.search = "";
  const cacheKey = new Request(cacheUrl);
  const cached = await cache.match(cacheKey);
  if (cached) return request.method === "HEAD" ? new Response(null, cached) : cached;

  try {
    let download = downloads.get(url);
    if (!download) {
      download = downloadArtifact(url, cacheKey).finally(() => downloads.delete(url));
      downloads.set(url, download);
    }
    const { body, headers, status } = await download;
    return new Response(request.method === "HEAD" ? null : body, { headers, status });
  } catch (error) {
    if (isTimeoutError(error)) {
      return new Response(request.method === "HEAD" ? null : "Artifact unavailable: timed out", {
        status: 504,
        headers: { "Access-Control-Allow-Origin": "*" },
      });
    }
    throw error;
  }
}

function downloadArtifact(url: string, cacheKey: Request) {
  return fetchArtifact<Artifact>(
    url,
    artifactTimeouts.headerMs,
    3600,
    async (upstream, signal) => {
      if (!upstream.ok || !upstream.body)
        return {
          body: `Artifact unavailable: ${upstream.status}`,
          headers: new Headers({ "Access-Control-Allow-Origin": "*" }),
          status: 502,
        };
      const headers = new Headers(upstream.headers);
      headers.set("Access-Control-Allow-Origin", "*");
      headers.set("Cache-Control", "public, max-age=300, s-maxage=3600");
      headers.set("Content-Type", "application/x-ndjson; charset=utf-8");
      headers.delete("Content-Disposition");
      const reader = upstream.body.getReader();
      let bytes = 0;
      const cancel = () => {
        void reader.cancel().catch(() => undefined);
      };
      signal.addEventListener("abort", cancel, { once: true });
      const chunks: Uint8Array[] = [];
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (signal.aborted) throw new Error("Artifact timed out");
          if (done) break;
          bytes += value.byteLength;
          if (bytes > maxJsonlStreamBytes) throw new Error("Oversize artifact");
          chunks.push(value);
        }
        if (
          !bytes ||
          (!headers.has("Content-Encoding") &&
            headers.has("Content-Length") &&
            bytes !== Number(headers.get("Content-Length")))
        )
          throw new Error("Incomplete artifact");
        headers.delete("Content-Encoding");
        headers.set("Content-Length", String(bytes));
        const body = new Blob(chunks);
        chunks.length = 0;
        await caches.default.put(cacheKey, new Response(body, { headers })).catch(() => undefined);
        return { body, headers, status: 200 };
      } finally {
        signal.removeEventListener("abort", cancel);
        cancel();
      }
    },
    artifactTimeouts.bodyMs,
  );
}

async function answerWithTools(
  env: Env,
  question: string,
  workspace: WorkspaceFile[],
  dataAsOf?: string,
): Promise<string | ReadableStream<Uint8Array>> {
  const messages: OpenAIMessage[] = [
    { role: "system", content: systemPrompt(dataAsOf) },
    {
      role: "user",
      content: `Question: ${question}

Mounted read-only workspace:
${workspaceContext(workspace)}

Use workspace tools if you need to search or read exact files before answering.`,
    },
  ];

  for (let round = 0; round < maxToolRounds; round += 1) {
    const response = await openAI(env, messages, true);
    const choice = response.choices?.[0];
    const assistant = choice?.message;
    if (assistant?.refusal?.trim()) return compactGithubLinks(assistant.refusal);
    if (choice?.finish_reason === "content_filter")
      throw new Error("OpenAI response was blocked by content filtering");
    if (!assistant) break;
    const calls = assistant.tool_calls ?? [];
    if (!calls.length) {
      if (choice?.finish_reason === "stop" && assistant.content?.trim())
        return compactGithubLinks(assistant.content);
      break;
    }
    messages.push(assistant);
    for (const call of calls) {
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: JSON.stringify(runTool(workspace, call.function.name, call.function.arguments)),
      });
    }
  }

  return streamAnswer(env, messages);
}

function runTool(workspace: WorkspaceFile[], name: string, rawArgs: string): unknown {
  let args: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(rawArgs);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return { error: "tool arguments must be a JSON object" };
    args = parsed as Record<string, unknown>;
  } catch {
    return { error: "invalid JSON arguments" };
  }
  if (name === "search_workspace") {
    const { query, kind } = args;
    if (typeof query !== "string" || !query.trim()) return { error: "search query required" };
    if (kind !== undefined && kind !== "docs" && kind !== "source" && kind !== "github")
      return { error: "kind must be docs, source or github" };
    const { limit = 8 } = args;
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1)
      return { error: "limit must be a positive integer" };
    return { results: searchWorkspace(workspace, query, kind, limit) };
  }
  if (name === "read_workspace") {
    const path = typeof args.path === "string" ? args.path : "";
    if (!path.trim()) return { error: "workspace path required" };
    const file = readWorkspace(workspace, path);
    if (!file) return { error: `file not mounted: ${path}` };
    return {
      path: displayPath(file),
      kind: file.kind,
      url: file.url,
      content: file.content.slice(0, 12_000),
    };
  }
  if (name === "list_workspace") {
    if (args.prefix !== undefined && (typeof args.prefix !== "string" || !args.prefix.trim()))
      return { error: "prefix must be a nonblank path" };
    const prefix = args.prefix?.replace(/^\/+/, "") ?? "";
    return {
      files: workspace
        .filter((file) => !prefix || file.path.replace(/^\/+/, "").startsWith(prefix))
        .map((file) => ({ path: displayPath(file), kind: file.kind, url: file.url })),
    };
  }
  if (name === "run_shell") {
    const command = typeof args.command === "string" ? args.command : "";
    return runReadOnlyShell(workspace, command);
  }
  return { error: `unknown tool: ${name}` };
}

function compactGithubLinks(text: string): string {
  return text
    .replace(
      /(^|[\s>])https:\/\/github\.com\/openclaw\/openclaw\/issues\/(\d+)\/?(?=[\s).,;!?]|$)/g,
      (_match, prefix: string, number: string) =>
        `${prefix}[Issue #${number}](https://github.com/openclaw/openclaw/issues/${number})`,
    )
    .replace(
      /(^|[\s>])https:\/\/github\.com\/openclaw\/openclaw\/pull\/(\d+)\/?(?=[\s).,;!?]|$)/g,
      (_match, prefix: string, number: string) =>
        `${prefix}[PR #${number}](https://github.com/openclaw/openclaw/pull/${number})`,
    )
    .replace(
      /(^|[\s>])https:\/\/github\.com\/openclaw\/openclaw\/commit\/([0-9a-f]{7,40})\/?(?=[\s).,;!?]|$)/gi,
      (_match, prefix: string, sha: string) =>
        `${prefix}[commit ${sha.slice(0, 7)}](https://github.com/openclaw/openclaw/commit/${sha})`,
    )
    .replace(
      /(^|[\s>])https:\/\/github\.com\/openclaw\/openclaw\/blob\/([0-9a-f]{7,40})\/([^\s)]+)/gi,
      (_match, prefix: string, sha: string, path: string) => {
        const cleanPath = path.replace(/[.,;!?]+$/, "");
        const suffix = path.slice(cleanPath.length);
        let label = cleanPath;
        try {
          label = decodeURIComponent(cleanPath);
        } catch (error) {
          if (!(error instanceof URIError)) throw error;
        }
        label = label.replace(/#L(\d+)(?:-L(\d+))?$/, (_line, from, to) =>
          to ? `:L${from}-L${to}` : `:L${from}`,
        );
        return `${prefix}[${label}](https://github.com/openclaw/openclaw/blob/${sha}/${cleanPath})${suffix}`;
      },
    );
}

type ShellResult = { command: string; output: string } | { error: string };

const shellUsage = new Map([
  ["rg", "rg <query> [path-prefix]"],
  ["grep", "grep <query> [path-prefix]"],
  ["cat", "cat <path>"],
  ["head", "head [-n count] <path>"],
  ["ls", "ls [path-prefix]"],
  ["find", "find [path-prefix]"],
]);

function runReadOnlyShell(workspace: WorkspaceFile[], command: string): ShellResult {
  const argv = parseShell(command);
  const executable = argv[0];
  if (!executable) return { error: "command required" };
  const usage = shellUsage.get(executable);
  if (usage && argv.includes("--help")) return { command, output: "usage: " + usage };
  if (argv.some((arg) => !arg.trim())) return { error: "command arguments must not be blank" };
  if (["rg", "grep"].includes(executable)) return runRg(workspace, command, argv);
  if (executable === "cat" || executable === "head") {
    const countFlag = executable === "head" && argv[1] === "-n";
    const target = argv[countFlag ? 3 : 1] ?? "";
    if (!target || (countFlag && !/^\d+$/.test(argv[2] ?? ""))) return { error: "usage: " + usage };
    const file = readWorkspace(workspace, target);
    if (!file) return { error: `file not mounted: ${target}` };
    if (executable === "cat") return { command, output: truncateShell(file.content) };
    const count = countFlag ? Math.max(1, Math.min(Number(argv[2] ?? 80), 300)) : 80;
    return { command, output: truncateShell(file.content.split("\n").slice(0, count).join("\n")) };
  }
  if (executable === "ls" || executable === "find") return runFind(workspace, command, argv);
  return {
    error:
      "unsupported readonly command. Supported: rg, grep, cat, head, ls, find. Pipes, redirects, writes, and network commands are disabled.",
  };
}

function runRg(workspace: WorkspaceFile[], command: string, argv: string[]): ShellResult {
  const args = argv.slice(1).filter((arg) => !arg.startsWith("-"));
  const query = args[0] ?? "";
  const prefix = normalizeShellPath(args[1] ?? "");
  if (!query) return { error: "usage: " + shellUsage.get(argv[0] ?? "") };
  const needle = query.toLowerCase();
  const lines: string[] = [];
  for (const file of workspace) {
    const normalized = normalizeShellPath(file.path);
    if (prefix && !normalized.startsWith(prefix)) continue;
    const contentLines = file.content.split("\n");
    for (let index = 0; index < contentLines.length; index += 1) {
      const line = contentLines[index] ?? "";
      if (!line.toLowerCase().includes(needle)) continue;
      lines.push(`${file.path}:${index + 1}:${line.slice(0, 500)}`);
      if (lines.length >= 120) return { command, output: truncateShell(lines.join("\n")) };
    }
  }
  return { command, output: lines.length ? truncateShell(lines.join("\n")) : "no matches" };
}

function runFind(
  workspace: WorkspaceFile[],
  command: string,
  argv: string[],
): { command: string; output: string } {
  const prefix = normalizeShellPath(argv[1] ?? "");
  const files = workspace
    .map((file) => file.path)
    .filter((file) => !prefix || normalizeShellPath(file).startsWith(prefix))
    .sort();
  return { command, output: files.join("\n") || "no files" };
}

function parseShell(command: string): string[] {
  const tokens: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const match of command.matchAll(pattern))
    tokens.push(match[1] ?? match[2] ?? match[3] ?? "");
  return tokens;
}

function normalizeShellPath(value: string): string {
  return value
    .replace(/^\.?\//, "")
    .replace(/^workspace\/?/, "")
    .replace(/\/+/g, "/");
}

function truncateShell(value: string): string {
  return value.length > maxShellOutput
    ? `${value.slice(0, maxShellOutput)}\n... truncated ...`
    : value;
}

export async function streamAnswer(
  env: Env,
  messages: OpenAIMessage[],
): Promise<ReadableStream<Uint8Array>> {
  const response = await fetchOpenAI(env, { ...openAIBody(env, messages, false), stream: true });
  if (!response.body) throw new Error("OpenAI stream missing response body");
  return response.body.pipeThrough(openAITextStream());
}

function withBodyIdleTimeout(
  body: ReadableStream<Uint8Array>,
  idleMs: number,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const timeoutError = Object.assign(new Error("OpenAI response body idle timed out"), {
        name: "TimeoutError",
      });
      try {
        const result = await Promise.race([
          reader.read(),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(timeoutError), idleMs);
          }),
        ]);
        clearTimer();
        if (result.done) controller.close();
        else controller.enqueue(result.value);
      } catch (error) {
        clearTimer();
        void reader.cancel(error).catch(() => undefined);
        controller.error(error);
      }
    },
    cancel(reason) {
      clearTimer();
      return reader.cancel(reason);
    },
  });
}

function openAITextStream(): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let sseBuffer = "";
  let textBuffer = "";

  const flushText = (controller: TransformStreamDefaultController<Uint8Array>, force = false) => {
    const flushLength = force ? textBuffer.length : safeFlushLength(textBuffer);
    if (!flushLength) return;
    controller.enqueue(encoder.encode(compactGithubLinks(textBuffer.slice(0, flushLength))));
    textBuffer = textBuffer.slice(flushLength);
  };

  const processEvent = (
    event: string,
    controller: TransformStreamDefaultController<Uint8Array>,
  ) => {
    for (const line of event.split("\n")) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      let parsed: OpenAIStreamChunk;
      try {
        parsed = JSON.parse(data) as OpenAIStreamChunk;
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object") continue;
      const content = parsed.choices?.[0]?.delta?.content;
      if (typeof content !== "string" || !content) continue;
      textBuffer += content;
      flushText(controller);
    }
  };

  return new TransformStream({
    transform(chunk, controller) {
      sseBuffer += decoder.decode(chunk, { stream: true });
      const events = sseBuffer.split(/\r?\n\r?\n/);
      sseBuffer = events.pop() ?? "";
      for (const event of events) processEvent(event, controller);
    },
    flush(controller) {
      const rest = decoder.decode();
      if (rest) sseBuffer += rest;
      if (sseBuffer.trim()) processEvent(sseBuffer, controller);
      flushText(controller, true);
    },
  });
}

function safeFlushLength(text: string): number {
  const prefix = "https://github.com/openclaw/openclaw/";
  const markdownTargetStart = text.lastIndexOf("](");
  if (markdownTargetStart >= 0) {
    const markdownTarget = text.slice(markdownTargetStart + 2);
    if (
      !markdownTarget.includes(")") &&
      (!markdownTarget || prefix.startsWith(markdownTarget) || markdownTarget.startsWith(prefix))
    )
      return markdownTargetStart;
  }

  const rawUrlStart = text.lastIndexOf(prefix);
  if (rawUrlStart >= 0 && !/[\s)]/.test(text.slice(rawUrlStart))) return rawUrlStart;

  for (let length = Math.min(prefix.length - 1, text.length); length > 0; length -= 1)
    if (prefix.startsWith(text.slice(-length))) return text.length - length;

  return text.length;
}

export async function openAI(
  env: Env,
  messages: OpenAIMessage[],
  withTools: boolean,
): Promise<OpenAIChatResponse> {
  const response = await fetchOpenAI(env, openAIBody(env, messages, withTools));
  return response.json<OpenAIChatResponse>();
}

async function fetchOpenAI(env: Env, body: Record<string, unknown>): Promise<Response> {
  const controller = new AbortController();
  const headerTimer = setTimeout(() => controller.abort(), openAITimeouts.headerMs);
  let response: Response;
  try {
    response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.OPENAI_API_KEY}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (error) {
    if (isTimeoutError(error)) throw new Error("OpenAI request timed out");
    throw error;
  } finally {
    clearTimeout(headerTimer);
  }
  if (response.body) {
    response = new Response(
      withBodyIdleTimeout(response.body, openAITimeouts.bodyIdleMs),
      response,
    );
  }
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`OpenAI error ${response.status}: ${text.slice(0, 300)}`);
  }
  return response;
}

function openAIBody(
  env: Env,
  messages: OpenAIMessage[],
  withTools: boolean,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: env.OPENAI_MODEL ?? "chat-latest",
    messages,
  };
  if (withTools) {
    body.tools = [
      {
        type: "function",
        function: {
          name: "search_workspace",
          description: "Search the mounted read-only OpenClaw docs/source/GitHub workspace.",
          parameters: {
            type: "object",
            properties: {
              query: { type: "string" },
              kind: { type: "string", enum: ["docs", "source", "github"] },
              limit: { type: "number" },
            },
            required: ["query"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "read_workspace",
          description: "Read one mounted workspace file by path.",
          parameters: {
            type: "object",
            properties: {
              path: { type: "string" },
            },
            required: ["path"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "list_workspace",
          description: "List mounted workspace files, optionally under a path prefix.",
          parameters: {
            type: "object",
            properties: {
              prefix: { type: "string" },
            },
          },
        },
      },
      {
        type: "function",
        function: {
          name: "run_shell",
          description:
            "Run a readonly fake shell against mounted workspace files. Supports rg, grep, cat, head, ls, and find only.",
          parameters: {
            type: "object",
            properties: {
              command: {
                type: "string",
                description:
                  "Readonly command, for example: rg model-selection /workspace/source or cat /workspace/docs/install.md",
              },
            },
            required: ["command"],
          },
        },
      },
    ];
    body.tool_choice = "auto";
  }
  return body;
}

function corsHeaders(request: Request): Headers {
  const headers = new Headers();
  const origin = request.headers.get("Origin") ?? "";
  if (allowedOrigins.has(origin)) headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Content-Type");
  headers.set("Access-Control-Expose-Headers", "X-Workspace-File-Count, X-Strategy");
  headers.set("Vary", "Origin");
  return headers;
}

function isAllowedChatOrigin(request: Request): boolean {
  const origin = request.headers.get("Origin");
  return Boolean(origin && allowedOrigins.has(origin));
}

function isChatPath(pathname: string): boolean {
  return pathname === "/api/chat" || pathname === "/ask-molty/api/chat";
}

function json(request: Request, data: unknown, status: number): Response {
  const headers = corsHeaders(request);
  headers.set("Content-Type", "application/json");
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(request.method === "HEAD" ? null : JSON.stringify(data), { status, headers });
}

type SessionPayload = {
  provider: "github" | "openclaw-id";
  sub: string;
  exp: number;
};

async function readSession(request: Request, env: Env) {
  const cookie = parseCookies(request.headers.get("Cookie")).get(authCookieName);
  const provider = request.method === "POST" ? undefined : null;
  if (cookie && !authSecret(env, request)) {
    const [status, error] = signInErrors.signin_not_configured;
    return json(
      request,
      { authenticated: false, provider, code: "signin_not_configured", error },
      status,
    );
  }
  const payload = cookie ? await verifySessionCookie(env, cookie, request) : null;
  if (payload && payload.exp > Math.floor(Date.now() / 1000)) return payload;
  return json(
    request,
    {
      authenticated: false,
      provider,
      code: payload ? "session_expired" : "signin_required",
      error: "OpenClaw ID verification required",
    },
    401,
  );
}

async function createSessionCookie(env: Env, payload: SessionPayload, request: Request) {
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signature = await signValue(env, encodedPayload, request);
  return `${encodedPayload}.${signature}`;
}

async function verifySessionCookie(
  env: Env,
  cookie: string,
  request: Request,
): Promise<SessionPayload | null> {
  const [payload, signature, extra] = cookie.split(".");
  if (!payload || !signature || extra) return null;
  const expected = await signValue(env, payload, request);
  if (!constantTimeEqual(signature, expected)) return null;
  try {
    const parsed = JSON.parse(base64UrlDecode(payload)) as Partial<SessionPayload>;
    if (parsed.provider !== "github" && parsed.provider !== "openclaw-id") return null;
    if (!parsed.sub || typeof parsed.exp !== "number") return null;
    return parsed as SessionPayload;
  } catch {
    return null;
  }
}

async function signValue(env: Env, value: string, request: Request) {
  const secret = authSecret(env, request);
  if (!secret) throw new Error("ASK_MOLTY_AUTH_SECRET missing");
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  return base64UrlEncodeBytes(new Uint8Array(signature));
}

function authSecret(env: Env, request: Request) {
  if (env.ASK_MOLTY_AUTH_SECRET) return env.ASK_MOLTY_AUTH_SECRET;
  if (isLocalRequest(request)) return env.OPENAI_API_KEY || "ask-molty-local-dev";
  return null;
}

function isLocalRequest(request: Request) {
  const hostname = new URL(request.url).hostname;
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

function publicErrorMessage(error: unknown) {
  if (!(error instanceof Error)) return "Ask Molty failed";
  const openAiStatus = error.message.match(/^OpenAI error (\d+)/)?.[1];
  if (openAiStatus) return `OpenAI error ${openAiStatus}`;
  switch (error.message) {
    case "OpenAI request timed out":
    case "OpenAI response body idle timed out":
    case "OpenAI stream missing response body":
    case "OpenAI response was blocked by content filtering":
    case "Docs corpus is temporarily unavailable. Please retry in a moment.":
      return error.message;
    default:
      return "Ask Molty failed";
  }
}

function parseCookies(header: string | null) {
  const cookies = new Map<string, string>();
  if (!header) return cookies;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key) cookies.set(key, value);
  }
  return cookies;
}

function base64UrlEncode(value: string) {
  return base64UrlEncodeBytes(new TextEncoder().encode(value));
}

function base64UrlEncodeBytes(bytes: Uint8Array) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(value: string) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function constantTimeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function sessionResponse(request: Request, env: Env): Promise<Response> {
  const session = await readSession(request, env);
  if (session instanceof Response) return session;
  return json(request, { authenticated: true, provider: session.provider }, 200);
}

function signInPath(returnTo: string) {
  return `/ask-molty/sign-in?${new URLSearchParams({ return_to: returnTo })}`;
}

function authRedirect(url: URL) {
  return new Response(null, {
    status: 302,
    headers: { Location: url.href, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
}

async function createSignInState(request: Request, env: Env, returnTo: string, restarted?: true) {
  const exp = Math.floor(Date.now() / 1000) + 600;
  const payload = base64UrlEncode(JSON.stringify({ r: returnTo, exp, restarted }));
  return `${payload}.${await signValue(env, payload, request)}`;
}

async function readSignInState(request: Request, env: Env, state: string) {
  const [payload, signature, extra] = state.split(".");
  if (!payload || !signature || extra !== undefined)
    return signInError(request, "signin_state_invalid");
  if (!authSecret(env, request)) return signInError(request, "signin_not_configured");
  if (!constantTimeEqual(signature, await signValue(env, payload, request)))
    return signInError(request, "signin_state_invalid");
  try {
    const { r, exp, restarted } = JSON.parse(base64UrlDecode(payload));
    if (
      typeof r !== "string" ||
      !Number.isSafeInteger(exp) ||
      exp <= 0 ||
      (restarted !== undefined && restarted !== true)
    )
      return signInError(request, "signin_state_invalid");
    const returnTo = normalizeDocsReturnTo(r);
    if (!returnTo) return signInError(request, "signin_response_invalid");
    return {
      returnTo,
      expired: exp < Math.floor(Date.now() / 1000),
      restarted: restarted === true,
    };
  } catch {
    return signInError(request, "signin_state_invalid");
  }
}

async function signInPage(request: Request, env: Env): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const returnTo = normalizeDocsReturnTo(params.get("return_to"));
  if (!env.OPENCLAW_ID_CLIENT_ID || !authSecret(env, request))
    return signInError(request, "signin_not_configured", returnTo);
  let state = params.get("restart");
  if (state !== null) {
    const retry = await readSignInState(request, env, state);
    if (retry instanceof Response) return retry;
    if (!retry.restarted || retry.returnTo !== returnTo)
      return signInError(request, "signin_response_invalid");
    if (retry.expired) return signInError(request, "signin_state_expired", returnTo);
  } else {
    state = await createSignInState(request, env, returnTo ?? "https://docs.clawhub.ai");
  }
  const authUrl = new URL(`${oidcIssuer(env)}/oauth2/authorize`);
  authUrl.searchParams.set("client_id", env.OPENCLAW_ID_CLIENT_ID);
  authUrl.searchParams.set("redirect_uri", oidcRedirectUri(request));
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", "openid profile email");
  authUrl.searchParams.set("state", state);
  return authRedirect(authUrl);
}

function oidcIssuer(env: Env) {
  return env.OPENCLAW_ID_ISSUER ?? "https://id.openclaw.ai/api/auth";
}

// The session cookie is host-scoped, so each docs host has its own registered
// callback; authorize and token exchange must use the same redirect_uri.
function oidcRedirectUri(request: Request) {
  const origin = new URL(request.url).origin;
  const host = allowedOrigins.has(origin) ? origin : "https://docs.openclaw.ai";
  return `${host}/ask-molty/auth/oidc-callback`;
}

async function oidcCallback(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const providerError = url.searchParams.get("error");
  const rawState = url.searchParams.get("state");
  if (rawState === null)
    return providerError === null
      ? signInError(request, "signin_response_invalid")
      : signInError(request, "provider_error", null, providerError);
  const state = await readSignInState(request, env, rawState);
  if (state instanceof Response) return state;
  const { returnTo } = state;
  if (providerError !== null)
    return signInError(request, "provider_error", returnTo, providerError);
  if (!code) return signInError(request, "signin_response_invalid", returnTo);
  if (!env.OPENCLAW_ID_CLIENT_ID || !env.OPENCLAW_ID_CLIENT_SECRET)
    return signInError(request, "signin_not_configured", returnTo);
  if (state.expired) {
    if (state.restarted) return signInError(request, "signin_state_expired", returnTo);
    const restart = new URL(signInPath(returnTo), url);
    restart.searchParams.set("restart", await createSignInState(request, env, returnTo, true));
    return authRedirect(restart);
  }
  const controller = new AbortController();
  const requestTimer = setTimeout(() => controller.abort(), oidcTimeouts.requestMs);
  let tokens: unknown;
  try {
    const tokenResponse = await fetch(`${oidcIssuer(env)}/oauth2/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${btoa(`${env.OPENCLAW_ID_CLIENT_ID}:${env.OPENCLAW_ID_CLIENT_SECRET}`)}`,
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: oidcRedirectUri(request),
      }),
      signal: controller.signal,
    });
    if (!tokenResponse.ok) return signInError(request, "token_exchange_failed", returnTo);
    try {
      tokens = await tokenResponse.json();
    } catch (error) {
      if (controller.signal.aborted) throw error;
      return signInError(request, "token_exchange_failed", returnTo);
    }
  } catch (error) {
    if (controller.signal.aborted || isTimeoutError(error)) {
      return signInError(request, "issuer_timeout", returnTo);
    }
    return signInError(request, "issuer_unreachable", returnTo);
  } finally {
    clearTimeout(requestTimer);
  }
  // The id_token arrives directly from the issuer over TLS on an
  // authenticated confidential-client exchange, so decoding without local
  // signature verification is sufficient here.
  const idToken =
    tokens && typeof tokens === "object" && "id_token" in tokens ? tokens.id_token : undefined;
  const claims = decodeJwtClaims(typeof idToken === "string" ? idToken : "");
  const email = typeof claims?.email === "string" ? claims.email : "";
  const subject = email || (typeof claims?.sub === "string" ? claims.sub : "");
  if (!subject) return signInError(request, "token_exchange_failed", returnTo);
  const cookie = await createSessionCookie(
    env,
    {
      provider: "openclaw-id",
      sub: subject,
      exp: Math.floor(Date.now() / 1000) + authCookieMaxAgeSeconds,
    },
    request,
  );
  const headers = new Headers({
    Location: returnTo,
    "Cache-Control": "no-store",
    "Set-Cookie": `${authCookieName}=${cookie}; Max-Age=${authCookieMaxAgeSeconds}; Path=/ask-molty; HttpOnly; Secure; SameSite=Lax`,
  });
  return new Response(null, { status: 302, headers });
}

function decodeJwtClaims(jwt: string): Record<string, unknown> | null {
  const parts = jwt.split(".");
  const claims = parts.length === 3 ? parts[1] : undefined;
  if (!claims) return null;
  try {
    return JSON.parse(base64UrlDecode(claims)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

const signInErrors = {
  signin_state_expired: [
    400,
    "We restarted sign-in once, but the second attempt also took longer than 10 minutes.",
  ],
  signin_state_invalid: [400, "Invalid sign-in state."],
  signin_response_invalid: [400, "Invalid sign-in response."],
  provider_error: [400, "OpenClaw ID could not complete sign-in."],
  token_exchange_failed: [401, "OpenClaw ID verification failed."],
  issuer_timeout: [504, "OpenClaw ID verification timed out. Please try again."],
  issuer_unreachable: [
    502,
    "OpenClaw ID could not be reached securely. Please try again. If this continues, ask the docs operator to check the issuer configuration, availability, and certificate chain.",
  ],
  signin_not_configured: [500, "Sign-in is not configured."],
} as const;

function signInError(
  request: Request,
  code: keyof typeof signInErrors,
  returnTo?: string | null,
  providerError?: string,
): Response {
  const [status, message] = signInErrors[code];
  const reason =
    providerError && /^[a-z0-9_]{1,64}$/.test(providerError) ? providerError : undefined;
  const cancelled = reason === "access_denied";
  const error = cancelled ? "Sign-in was cancelled at OpenClaw ID." : message;
  if (request.headers.get("Accept") === "application/json")
    return json(request, { error, code, provider_error: reason }, status);

  const heading = cancelled
    ? "Sign-in cancelled"
    : code === "signin_state_expired"
      ? "Sign-in expired"
      : "Verification failed";
  const detail = reason ? ` (OpenClaw ID reported <code>${escapeHtml(reason)}</code>)` : "";
  const retry = returnTo
    ? `<p><a href="${escapeHtml(signInPath(returnTo))}">Sign in again</a></p>`
    : "";
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>Ask Molty ${escapeHtml(heading.toLowerCase())}</title>
<style>html{color-scheme:dark;background:#0b0a0a;color:#f4eeee;font:16px system-ui,sans-serif}main{max-width:520px;margin:16vh auto;padding:0 24px}a{color:#ff875f}code{overflow-wrap:anywhere}</style>
<main><h1>${escapeHtml(heading)}</h1><p>${escapeHtml(error)}</p>
<p>Error code <code>${escapeHtml(code)}</code>${detail}</p>
${retry}<p><a href="/">Back to docs</a></p></main>`,
    {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    },
  );
}
