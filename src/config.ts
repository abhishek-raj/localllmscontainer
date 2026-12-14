export interface Backend {
  alias: string;
  url: string;
}

export interface Config {
  port: number;
  /** Routing table in catalog order; the first entry is the default warmup target. */
  backends: Backend[];
  gatewayApiKey: string;
  backendApiKey: string;
  maxBodyBytes: number;
  /** Concurrent requests allowed per model backend. */
  maxConcurrentRequests: number;
  requestsPerMinute: number;
  maxOutputTokens: number;
  bodyTimeoutMs: number;
  upstreamTimeoutMs: number;
  upstreamIdleTimeoutMs: number;
}

function integer(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  maximum: number,
): number {
  const text = env[name] ?? String(fallback);
  const value = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error(`${name} must be an integer between 1 and ${maximum}`);
  }
  return value;
}

function secret(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value || value.length < 32 || /\s/.test(value) || value.startsWith("replace-with-")) {
    throw new Error(`${name} must be a non-placeholder key of at least 32 characters without whitespace`);
  }
  return value;
}

function origin(text: string, name: string): string {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`${name} must be an HTTP(S) origin`);
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username || url.password || url.search || url.hash || url.pathname !== "/"
  ) {
    throw new Error(`${name} must be an HTTP(S) origin without credentials, path, query, or fragment`);
  }
  return url.origin;
}

function alias(text: string, name: string): string {
  if (!/^[a-zA-Z0-9._-]{1,100}$/.test(text)) {
    throw new Error(`${name} must be 1-100 letters, digits, dots, underscores, or hyphens`);
  }
  return text;
}

// MODEL_BACKENDS ("alias=https://host,alias=https://host") serves several models;
// BACKEND_URL with MODEL_ALIAS remains the single-model form for local development.
function backends(env: NodeJS.ProcessEnv): Backend[] {
  if (env.MODEL_BACKENDS && env.BACKEND_URL) {
    throw new Error("Set MODEL_BACKENDS or BACKEND_URL, not both");
  }
  if (env.MODEL_BACKENDS) {
    const list = env.MODEL_BACKENDS.split(",").map((entry) => {
      const separator = entry.indexOf("=");
      if (separator < 1) throw new Error("MODEL_BACKENDS entries must be alias=origin");
      return {
        alias: alias(entry.slice(0, separator).trim(), "MODEL_BACKENDS alias"),
        url: origin(entry.slice(separator + 1).trim(), "MODEL_BACKENDS origin"),
      };
    });
    if (new Set(list.map((backend) => backend.alias)).size !== list.length) {
      throw new Error("MODEL_BACKENDS aliases must be unique");
    }
    return list;
  }
  if (!env.BACKEND_URL) throw new Error("MODEL_BACKENDS or BACKEND_URL is required");
  return [{
    alias: alias(env.MODEL_ALIAS ?? "qwen3.8-27b", "MODEL_ALIAS"),
    url: origin(env.BACKEND_URL, "BACKEND_URL"),
  }];
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const gatewayApiKey = secret(env, "GATEWAY_API_KEY");
  const backendApiKey = secret(env, "BACKEND_API_KEY");
  if (gatewayApiKey === backendApiKey) {
    throw new Error("GATEWAY_API_KEY and BACKEND_API_KEY must differ");
  }
  // Container Apps ingress times out a request after 240s of *silence*, not of total
  // duration, so a steadily streaming response may run far longer. The idle limit stays
  // below 240s to return a clean 504 instead of letting ingress sever the connection,
  // while the total limit only guards against a stream that never ends.
  const upstreamTimeoutMs = integer(env, "UPSTREAM_TIMEOUT_MS", 1_800_000, 3_600_000);
  const upstreamIdleTimeoutMs = integer(env, "UPSTREAM_IDLE_TIMEOUT_MS", 210_000, 230_000);
  if (upstreamIdleTimeoutMs > upstreamTimeoutMs) {
    throw new Error("UPSTREAM_IDLE_TIMEOUT_MS must not exceed UPSTREAM_TIMEOUT_MS");
  }
  return {
    port: integer(env, "PORT", 8080, 65535),
    backends: backends(env),
    gatewayApiKey,
    backendApiKey,
    maxBodyBytes: integer(env, "MAX_BODY_BYTES", 1_048_576, 16_777_216),
    maxConcurrentRequests: integer(env, "MAX_CONCURRENT_REQUESTS", 1, 100),
    requestsPerMinute: integer(env, "REQUESTS_PER_MINUTE", 30, 10000),
    maxOutputTokens: integer(env, "MAX_OUTPUT_TOKENS", 4096, 32768),
    bodyTimeoutMs: integer(env, "BODY_TIMEOUT_MS", 15000, 60000),
    upstreamTimeoutMs,
    upstreamIdleTimeoutMs,
  };
}
