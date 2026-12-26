// Answers one HTTP request.
// The checks are the ones of `admitRemoteRequest` in `src/http.js`, and have to stay in the same order.

import index from "compute:api-index";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  createMcpHandler,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import pkg from "../../package.json" with { type: "json" };
import { createAuditLog, describeRequest } from "../../src/audit.js";
import { rateLimitKey } from "../../src/budgets.js";
import { identifyCaller, RemoteAuthError } from "../../src/fastly-identity.js";
import {
  authErrorHeaders,
  corsHeaders,
  describeMcpBody,
  jsonRpcError,
  MAX_BODY_BYTES,
  MCP_PATH,
  NO_STORE,
  parseCsv,
  TOO_LARGE,
} from "../../src/http-policy.js";
import { SecretShield } from "../../src/secrets.js";
import { createMcpServer } from "../../src/server.js";
import { readBounded } from "../../src/streams.js";
import { budgets } from "./budgets.js";
import { execute } from "./execute.js";
import { host } from "./host.js";
import { validator } from "./validator.js";
import { flatten, unflatten, wholeBody } from "./web.js";

/** The name of both the config store and the secret store. */
const STORE = "fastly_mcp";

const audit = createAuditLog({
  sink: {
    write: (line) =>
      host.log(host.config(STORE, "audit_log_endpoint"), line.trimEnd()),
  },
});

const services = {
  audit,
  validator,
  // Every request has its own instance, so there is no queue.
  admission: { acquire: async () => () => {} },
  executionProfile: { name: "quickjs", version: "quickjs-ng" },
};

// This can be global, since an instance only serves one request.
let context;

const mcpHandler = createMcpHandler(
  ({ era }) => {
    context.trace.era = era;
    return createMcpServer({
      version: pkg.version,
      index,
      execute,
      apiToken: context.apiToken,
      remote: { context, services },
    });
  },
  {
    legacy: "stateless",
    onerror: (error) =>
      audit.emit("internal_error", {
        requestId: context?.requestId,
        name: error?.name,
        code: error?.code,
      }),
  },
);

const jsonError = (status, message, headers = {}) =>
  Response.json(jsonRpcError(status, message), { status, headers });

function hasDeploymentToken(authorization) {
  // Secrets that were piped to the CLI often end with a newline.
  const expected = host.secret(STORE, "auth_token")?.trim();
  if (expected === undefined) return true;
  const [, token] = /^Bearer\s+(.+)$/i.exec(authorization ?? "") ?? [];
  return token !== undefined && host.equal(token, expected);
}

async function answerMcp({ incoming, path, headers, requestId }) {
  const { address: sourceIp } = incoming;
  let rateLimiting;
  const refuse = (status, category, message, extra) => {
    audit.emit("request_rejected", {
      requestId,
      sourceIp,
      status,
      category,
      rateLimiting,
    });
    return jsonError(status, message, extra);
  };
  const source = rateLimitKey(incoming);

  const budget = budgets.admitRequest(source);
  // Nobody would notice without this in the log.
  if (budget.unlimited) rateLimiting = "unavailable";
  if (!budget.ok) {
    return refuse(
      429,
      "request_budget_exhausted",
      "Too many requests. Try again later.",
      { "Retry-After": String(budget.retryAfter) },
    );
  }
  if (!hasDeploymentToken(headers.get("authorization"))) {
    return refuse(401, "deployment_token_rejected", "Unauthorized", {
      "WWW-Authenticate": "Bearer",
    });
  }
  if (path !== MCP_PATH) return refuse(404, "not_found", "Not found");

  try {
    const caller = await identifyCaller(incoming.headers, {
      validator,
      budgets,
      source,
    });
    context = {
      apiToken: caller.apiToken,
      identity: caller.identity,
      requestId,
      sourceIp,
      validationCache: caller.cache,
      rateLimiting,
      trace: {},
    };
  } catch (error) {
    if (!(error instanceof RemoteAuthError)) throw error;
    return refuse(
      error.status,
      error.category,
      error.message,
      authErrorHeaders(error),
    );
  }

  const { method, url } = incoming;
  let parsedBody;
  if (method === "POST") {
    const bytes = host.readBody(MAX_BODY_BYTES);
    if (!bytes) return jsonError(413, TOO_LARGE);
    if (bytes.length > 0) {
      try {
        parsedBody = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        return jsonError(400, "Invalid JSON body");
      }
      Object.assign(context.trace, describeMcpBody(parsedBody));
    }
  }
  return mcpHandler.fetch(new Request(url, { method, headers }), {
    parsedBody,
  });
}

async function answer(incoming, requestId) {
  const { method } = incoming;
  const headers = unflatten(incoming.headers);
  const path = new URL(incoming.url).pathname;

  const origin = headers.get("origin");
  let cors = {};
  if (origin !== null) {
    const allowed = parseCsv(host.config(STORE, "allowed_origins"));
    if (
      !allowed.some((entry) => entry.toLowerCase() === origin.toLowerCase())
    ) {
      return jsonError(403, "Origin not allowed");
    }
    cors = corsHeaders(origin);
  }

  let response;
  if (method === "OPTIONS") response = new Response(null, { status: 204 });
  else if (method === "GET" && path === "/healthz")
    response = new Response("ok");
  else {
    response = await answerMcp({ incoming, path, headers, requestId });
    response.headers.set("X-Request-Id", requestId);
  }
  for (const [name, value] of Object.entries(cors)) {
    response.headers.set(name, value);
  }
  return response;
}

async function send(response) {
  response.headers.set("Cache-Control", NO_STORE);
  response.headers.delete("connection");
  const headers = flatten(response.headers);
  const whole = wholeBody(response);
  if (whole) {
    host.respond(response.status, headers, whole);
    return;
  }
  host.respond(response.status, headers);
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    host.write(value);
  }
}

export async function serve(incoming) {
  const started = performance.now();
  const requestId = crypto.randomUUID();
  let response;
  try {
    response = await answer(incoming, requestId);
  } catch (error) {
    audit.emit("internal_error", { requestId, name: error?.name });
    response = jsonError(500, "Internal error");
  }
  let outcome = "completed";
  try {
    await send(response);
  } catch {
    outcome = "disconnected";
  }
  if (context) {
    const { status } = response;
    audit.emit(
      "mcp_request",
      describeRequest(context, { status, outcome, started }),
    );
  }
  host.end();
}

const MODERN_VERSION = "2026-07-28";
const CLIENT = { name: "build", version: "1" };
const MODERN_META = {
  [PROTOCOL_VERSION_META_KEY]: MODERN_VERSION,
  [CLIENT_INFO_META_KEY]: CLIENT,
  [CLIENT_CAPABILITIES_META_KEY]: {},
};

async function rehearse(method, params, modern) {
  const headers = new Headers({
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  });
  if (modern) {
    headers.set("Mcp-Method", method);
    headers.set("Mcp-Protocol-Version", MODERN_VERSION);
    if (params.name) headers.set("Mcp-Name", params.name);
  }
  const response = await mcpHandler.fetch(
    new Request("https://build.invalid/mcp", { method: "POST", headers }),
    {
      parsedBody: {
        jsonrpc: "2.0",
        id: 1,
        method,
        params: modern ? { ...params, _meta: MODERN_META } : params,
      },
    },
  );
  await readBounded(response.body, MAX_BODY_BYTES);
  if (response.status !== 200) {
    throw new Error(`${method} got status ${response.status} at build time`);
  }
}

/**
 * Goes through a few dummy requests at build time.
 * Many things are slow the first time only, so real requests don't have to wait for them.
 */
export async function warmUp() {
  services.audit = { emit() {} };
  // Without a customer, `execute` gives up before it starts a sandbox.
  context = { apiToken: "build", identity: { customerId: null }, trace: {} };

  const tool = (name, args) => ["tools/call", { name, arguments: args }];
  const calls = [
    ["tools/list", {}],
    tool("search", { query: "service" }),
    tool("inspect", { apiClass: "ServiceApi", method: "listServices" }),
    tool("execute", { code: "1" }),
  ];
  for (const [method, params] of calls) {
    await rehearse(method, params, true);
    await rehearse(method, params, false);
  }
  await rehearse(
    "initialize",
    { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: CLIENT },
    false,
  );

  SecretShield.forCaller("build").encrypt("AKIAIOSFODNN7EXAMPLE");

  context = undefined;
  services.audit = audit;
}
