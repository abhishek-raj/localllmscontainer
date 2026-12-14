import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Backend, Config } from "./config.js";

type LogEvent = Record<string, string | number | boolean>;
export type Logger = (event: LogEvent) => void;

class RequestError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage, config: Config): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => fail(
      new RequestError(408, "body_timeout", "Request body timed out"),
    ), config.bodyTimeoutMs);
    timer.unref();

    function clean(): void {
      clearTimeout(timer);
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", fail);
      req.off("aborted", onAborted);
    }
    function fail(error: Error): void {
      clean();
      req.pause();
      reject(error);
    }
    function onData(chunk: Buffer): void {
      size += chunk.length;
      if (size > config.maxBodyBytes) {
        fail(new RequestError(413, "body_too_large", "Request body exceeds the configured limit"));
        return;
      }
      chunks.push(chunk);
    }
    function onEnd(): void {
      clean();
      resolve(Buffer.concat(chunks));
    }
    function onAborted(): void {
      fail(new RequestError(400, "client_disconnected", "Client disconnected while uploading"));
    }
    req.on("data", onData);
    req.once("end", onEnd);
    req.once("error", fail);
    req.once("aborted", onAborted);
  });
}

function parseBody(raw: Buffer): object {
  let body: unknown;
  try {
    body = JSON.parse(raw.toString("utf8"));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new RequestError(400, "invalid_json", "Request body must be valid JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new RequestError(400, "invalid_body", "Request body must be a JSON object");
  }
  return body;
}

function findBackend(config: Config, model: unknown): Backend {
  const backend = config.backends.find((candidate) => candidate.alias === model);
  if (!backend) {
    throw new RequestError(400, "invalid_model", `Use one of: ${config.backends.map((entry) => entry.alias).join(", ")}`);
  }
  return backend;
}

function validateWarmup(raw: Buffer, config: Config): Backend {
  const body = parseBody(raw) as Record<string, unknown>;
  const keys = Object.keys(body);
  if (keys.length === 0) return config.backends[0]!;
  if (keys.length !== 1 || keys[0] !== "model") {
    throw new RequestError(400, "invalid_body", "Warmup accepts only an empty object or {\"model\": \"<alias>\"}");
  }
  return findBackend(config, body.model);
}

function validateBody(raw: Buffer, config: Config): { body: string; backend: Backend } {
  const body = parseBody(raw);
  const backend = findBackend(config, "model" in body ? body.model : undefined);
  if ("stream" in body && typeof body.stream !== "boolean") {
    throw new RequestError(400, "invalid_stream", "stream must be a boolean");
  }
  if ("n" in body && body.n !== 1) {
    throw new RequestError(400, "invalid_n", "Only n=1 is supported");
  }
  if ("max_tokens" in body && "max_completion_tokens" in body) {
    throw new RequestError(400, "invalid_token_limit", "Specify only one output token limit");
  }
  const limit = "max_completion_tokens" in body ? body.max_completion_tokens
    : "max_tokens" in body ? body.max_tokens : config.maxOutputTokens;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > config.maxOutputTokens) {
    throw new RequestError(400, "invalid_token_limit", `Output token limit must be between 1 and ${config.maxOutputTokens}`);
  }
  // Normalize the OpenAI alias to llama.cpp's max_tokens and prohibit its native override.
  if ("n_predict" in body) {
    throw new RequestError(400, "invalid_token_limit", "Use max_tokens instead of n_predict");
  }
  const normalized = { ...body, max_tokens: limit };
  if ("max_completion_tokens" in normalized) delete normalized.max_completion_tokens;
  return { body: JSON.stringify(normalized), backend };
}

export function createGateway(
  config: Config,
  log: Logger = (event) => console.log(JSON.stringify(event)),
) {
  const keyHash = digest(config.gatewayApiKey);
  // Uploads count against a total of one model's limit per backend before the target is
  // known; each backend's own limit is enforced once the body names the model.
  const maxActive = config.maxConcurrentRequests * config.backends.length;
  let active = 0;
  const activeByModel = new Map<string, number>();
  let remaining = config.requestsPerMinute;
  let windowStart = Date.now();

  const server = createServer({
    maxHeaderSize: 8192,
    requestTimeout: config.bodyTimeoutMs + 5000,
    headersTimeout: Math.min(10000, config.bodyTimeoutMs + 5000),
    keepAliveTimeout: 5000,
  }, (req, res) => {
    void handle(req, res);
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const requestId = randomUUID();
    res.setHeader("x-request-id", requestId);
    let acquired = false;
    let backend: Backend | undefined;
    const tag = (): LogEvent => backend ? { model: backend.alias } : {};
    let timeout: NodeJS.Timeout | undefined;
    let idleTimeout: NodeJS.Timeout | undefined;
    const controller = new AbortController();
    const started = Date.now();
    let timedOut = false;
    let isWarmup = false;
    const warming = () => {
      res.setHeader("retry-after", "5");
      reply(res, 202, { status: "warming" });
    };
    let clientGone = false;
    // "close" also fires once a response completes normally, so only a premature
    // close means the client went away; aborting on success would cancel the pipeline.
    const onClose = () => {
      if (res.writableFinished) return;
      clientGone = true;
      controller.abort();
    };
    res.once("close", onClose);
    try {
      if (req.method === "GET" && ["/healthz", "/readyz"].includes(req.url ?? "")) {
        reply(res, 200, { status: "ok" });
        return;
      }
      const authorization = req.headers.authorization;
      const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
      if (!token || !timingSafeEqual(digest(token), keyHash)) {
        res.setHeader("www-authenticate", "Bearer");
        throw new RequestError(401, "unauthorized", "A valid bearer API key is required");
      }
      if (req.method === "GET" && req.url === "/v1/models") {
        reply(res, 200, {
          object: "list",
          data: config.backends.map((entry) => ({ id: entry.alias, object: "model", created: 0, owned_by: "local" })),
        });
        return;
      }
      isWarmup = req.method === "POST" && req.url === "/warmup";
      if (!isWarmup && (req.method !== "POST" || !["/v1/chat/completions", "/v1/completions"].includes(req.url ?? ""))) {
        throw new RequestError(404, "not_found", "Endpoint not supported");
      }
      if (req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
        throw new RequestError(415, "unsupported_media_type", "Use Content-Type: application/json");
      }
      if (req.headers["content-encoding"] && req.headers["content-encoding"] !== "identity") {
        throw new RequestError(415, "unsupported_encoding", "Compressed request bodies are not supported");
      }
      if (Number(req.headers["content-length"] ?? 0) > config.maxBodyBytes) {
        throw new RequestError(413, "body_too_large", "Request body exceeds the configured limit");
      }
      const now = Date.now();
      if (now - windowStart >= 60000) {
        windowStart = now;
        remaining = config.requestsPerMinute;
      }
      if (remaining <= 0) {
        res.setHeader("retry-after", String(Math.max(1, Math.ceil((60000 - (now - windowStart)) / 1000))));
        throw new RequestError(429, "rate_limit", "Gateway request rate limit exceeded");
      }
      remaining--;
      if (active >= maxActive) {
        res.setHeader("retry-after", "5");
        throw new RequestError(429, "busy", "Model is busy; retry later");
      }
      active++;
      acquired = true;
      const raw = await readBody(req, config);
      let body: string | null = null;
      let target: Backend;
      if (isWarmup) {
        target = validateWarmup(raw, config);
      } else {
        ({ body, backend: target } = validateBody(raw, config));
      }
      if ((activeByModel.get(target.alias) ?? 0) >= config.maxConcurrentRequests) {
        res.setHeader("retry-after", "5");
        throw new RequestError(429, "busy", "Model is busy; retry later");
      }
      activeByModel.set(target.alias, (activeByModel.get(target.alias) ?? 0) + 1);
      backend = target;
      if (res.destroyed) throw new RequestError(400, "client_disconnected", "Client disconnected");
      const expire = () => {
        timedOut = true;
        controller.abort();
      };
      // Rearmed on every chunk, so a long response is bounded by silence rather than by
      // total duration. Generation that keeps emitting tokens is never interrupted.
      const armIdle = () => {
        clearTimeout(idleTimeout);
        idleTimeout = setTimeout(expire, isWarmup
          ? Math.min(10000, config.upstreamIdleTimeoutMs)
          : config.upstreamIdleTimeoutMs);
        idleTimeout.unref();
      };
      timeout = setTimeout(expire, isWarmup ? Math.min(10000, config.upstreamTimeoutMs) : config.upstreamTimeoutMs);
      timeout.unref();
      armIdle();
      const upstream = await fetch(new URL(isWarmup ? "/health" : req.url!, target.url), {
        method: isWarmup ? "GET" : "POST",
        headers: {
          "authorization": `Bearer ${config.backendApiKey}`,
          "content-type": "application/json",
          "accept": "application/json, text/event-stream",
          "accept-encoding": "identity",
        },
        body,
        signal: controller.signal,
        redirect: "manual",
      });
      if (isWarmup) {
        await upstream.body?.cancel();
        log({ event: "warmup_checked", requestId, ...tag(), status: upstream.status, durationMs: Date.now() - started });
        if (upstream.status === 200) {
          reply(res, 200, { status: "ready" });
        } else if ([502, 503, 504].includes(upstream.status)) {
          warming();
        } else {
          throw new RequestError(502, "warmup_failed", "Model health check failed; inspect model server logs");
        }
        return;
      }
      if (!upstream.ok || !upstream.body) {
        await upstream.body?.cancel();
        log({ event: "upstream_rejected", requestId, ...tag(), status: upstream.status });
        throw new RequestError(
          upstream.status >= 400 && upstream.status < 500 ? upstream.status : 502,
          "upstream_error",
          "Model server rejected the request or is not ready; check model server logs",
        );
      }
      res.writeHead(upstream.status, {
        "content-type": upstream.headers.get("content-type") ?? "application/json",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      res.flushHeaders();
      const ticking = async function* (): AsyncGenerator<Uint8Array> {
        for await (const chunk of upstream.body!) {
          armIdle();
          yield chunk;
        }
      };
      await pipeline(Readable.from(ticking()), res, { signal: controller.signal });
      log({ event: "inference_complete", requestId, ...tag(), status: upstream.status, durationMs: Date.now() - started });
    } catch (error) {
      if (isWarmup && timedOut && !res.destroyed && !res.headersSent) {
        log({ event: "warmup_pending", requestId, ...tag(), reason: "health_timeout", durationMs: Date.now() - started });
        warming();
        return;
      }
      // A client that hangs up is not an upstream failure and has nothing to receive.
      // A gateway-initiated timeout also destroys the response, so it must not count here.
      if (clientGone && !timedOut && !(error instanceof RequestError)) {
        log({ event: "client_disconnected", requestId, ...tag(), durationMs: Date.now() - started });
        return;
      }
      const failure = error instanceof RequestError ? error
        : timedOut ? new RequestError(504, "upstream_timeout", "Model response timed out; use the authenticated /warmup endpoint before retrying after a cold start")
        : new RequestError(502, "upstream_unavailable", "Model connection failed or was interrupted");
      log({
        event: "request_failed", requestId, ...tag(), status: failure.status, code: failure.code,
        durationMs: Date.now() - started,
      });
      if (!res.destroyed && !res.headersSent) {
        // Close rejected uploads rather than draining an unbounded untrusted body.
        res.setHeader("connection", "close");
        reply(res, failure.status, { error: { message: failure.message, type: failure.code, code: failure.code } });
      } else if (!res.destroyed) {
        res.destroy();
      }
    } finally {
      clearTimeout(timeout);
      clearTimeout(idleTimeout);
      res.off("close", onClose);
      controller.abort();
      if (acquired) active--;
      if (backend) activeByModel.set(backend.alias, activeByModel.get(backend.alias)! - 1);
    }
  }

  return server;
}
