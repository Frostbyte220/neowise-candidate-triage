import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { classify } from "./mock-ai.mjs";

const html = await readFile(new URL("./index.html", import.meta.url));

const ALLOWED_TOPICS = new Set(["delivery", "pricing", "other"]);
const DEFAULT_TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS) || 300;

function json(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

async function readJsonBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  try {
    return { ok: true, data: JSON.parse(raw) };
  } catch {
    return { ok: false, error: "Некорректный JSON в теле запроса." };
  }
}

function validateInput(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Тело запроса должно быть JSON-объектом." };
  }
  if (typeof body.text !== "string") {
    return { ok: false, error: "Поле text обязательно и должно быть строкой." };
  }
  if (body.text.trim().length === 0) {
    return { ok: false, error: "Текст заявки не может быть пустым или состоять только из пробелов." };
  }
  return { ok: true, text: body.text };
}

function validateAiOutput(rawOutput) {
  let parsed;
  try {
    parsed = typeof rawOutput === "string" ? JSON.parse(rawOutput) : rawOutput;
  } catch {
    return { ok: false, reason: "invalid_json" };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "invalid_json" };
  }

  if (typeof parsed.topic !== "string" || !ALLOWED_TOPICS.has(parsed.topic)) {
    return { ok: false, reason: "invalid_topic" };
  }

  if (typeof parsed.draft !== "string" || parsed.draft.trim().length === 0) {
    return { ok: false, reason: "empty_draft" };
  }

  return { ok: true, topic: parsed.topic, draft: parsed.draft };
}

async function classifyWithTimeout(classifyFn, text, timeoutMs) {
  const controller = new AbortController();
  let timer;

  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const timeoutError = new Error("AI request timed out");
      timeoutError.name = "TimeoutError";
      controller.abort(timeoutError);
      reject(timeoutError);
    }, timeoutMs);
  });

  try {
    const raw = await Promise.race([
      Promise.resolve().then(() => classifyFn(text, { signal: controller.signal })),
      timeoutPromise,
    ]);
    return { ok: true, raw };
  } catch (error) {
    if (controller.signal.aborted || error?.name === "TimeoutError" || error?.name === "AbortError") {
      return { ok: false, reason: "timeout" };
    }
    return { ok: false, reason: "ai_error" };
  } finally {
    clearTimeout(timer);
  }
}

export async function handleTriage(request, response, options = {}) {
  const classifyFn = options.classifyFn ?? classify;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) {
    return json(response, 400, { status: "invalid_input", error: parsedBody.error });
  }

  const input = validateInput(parsedBody.data);
  if (!input.ok) {
    return json(response, 400, { status: "invalid_input", error: input.error });
  }

  const aiResult = await classifyWithTimeout(classifyFn, input.text, timeoutMs);
  if (!aiResult.ok) {
    return json(response, 200, {
      status: "manual_review",
      topic: null,
      draft: null,
      reason: aiResult.reason,
    });
  }

  const validated = validateAiOutput(aiResult.raw);
  if (!validated.ok) {
    return json(response, 200, {
      status: "manual_review",
      topic: null,
      draft: null,
      reason: validated.reason,
    });
  }

  return json(response, 200, {
    status: "ready",
    topic: validated.topic,
    draft: validated.draft,
  });
}

export function createTriageServer(options = {}) {
  return createServer(async (request, response) => {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;

    if (request.method === "GET" && pathname === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(html);
      return;
    }

    if (request.method !== "POST" || pathname !== "/api/triage") {
      return json(response, 404, { status: "not_found" });
    }

    try {
      await handleTriage(request, response, options);
    } catch {
      json(response, 500, { status: "server_error" });
    }
  });
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const port = Number(process.env.PORT || 3000);
  createTriageServer().listen(port, "127.0.0.1");
}
