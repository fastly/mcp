// Makes the Fastly API calls that a snippet asks for, so that the snippet never sees the token.

import Fastly from "fastly";
import { COMPRESSION_ADVISOR_API_CLASSES } from "./compression-advisor.js";
import { describeThrown } from "./errors.js";
import { API_RESPONSE_BYTES, SANDBOX_MAX_DEPTH } from "./limits.js";
import {
  LOG_EXPLORER_API_CLASSES,
  REPLACED_SDK_CLASSES as LOG_EXPLORER_REPLACEMENTS,
} from "./log-explorer.js";
import { operationsOf, remoteDenial } from "./method-policy.js";
import { NGWAF_API_CLASSES } from "./ngwaf.js";
import {
  OBJECT_STORAGE_KEY_CLASSES,
  REPLACED_SDK_CLASSES as OBJECT_STORAGE_REPLACEMENTS,
  ObjectStorageApi,
} from "./object-storage.js";
import {
  OBSERVABILITY_TIMESERIES_API_CLASSES,
  REPLACED_SDK_CLASSES as TIMESERIES_REPLACEMENTS,
} from "./observability-timeseries.js";
import { serializeResult } from "./serializer.js";

const REPLACED_SDK_CLASSES = [
  ...LOG_EXPLORER_REPLACEMENTS,
  ...TIMESERIES_REPLACEMENTS,
  ...OBJECT_STORAGE_REPLACEMENTS,
];

// The SDK drops fields from these responses, so we return them untouched.
const RAW_RESPONSE_CLASSES = ["DmRoutingConfigsApi", "DomainOwnershipsApi"];

const FASTLY_ORIGINS = new Set([
  "https://api.fastly.com",
  "https://rt.fastly.com",
]);

const PER_EXECUTION_API_CLASSES = {
  ...COMPRESSION_ADVISOR_API_CLASSES,
  ObjectStorageApi,
};

const OWNED_API_CLASSES = {
  ...NGWAF_API_CLASSES,
  ...LOG_EXPLORER_API_CLASSES,
  ...OBSERVABILITY_TIMESERIES_API_CLASSES,
  ...OBJECT_STORAGE_KEY_CLASSES,
};

// Classes that a new version of the SDK added, while this server already has its own.
const SDK_COLLISIONS = Object.keys({
  ...OWNED_API_CLASSES,
  ...PER_EXECUTION_API_CLASSES,
}).filter(
  (name) => Object.hasOwn(Fastly, name) && !REPLACED_SDK_CLASSES.includes(name),
);

const rawClient = Object.create(Fastly.ApiClient.instance, {
  deserialize: {
    value: (response) =>
      Fastly.ApiClient.instance.deserialize(response, Object),
  },
});

const API_INSTANCES = new Map();
for (const name of Object.keys(Fastly)) {
  if (!/Api$/.test(name)) continue;
  if (REPLACED_SDK_CLASSES.includes(name)) continue;
  const Ctor = Fastly[name];
  if (typeof Ctor !== "function") continue;
  try {
    API_INSTANCES.set(name, {
      instance: new Ctor(
        RAW_RESPONSE_CLASSES.includes(name) ? rawClient : undefined,
      ),
      operations: operationsOf(Ctor),
    });
  } catch {
    // Snippets just don't get a class that can't be used.
  }
}
for (const [name, Ctor] of Object.entries(OWNED_API_CLASSES)) {
  API_INSTANCES.set(name, {
    instance: new Ctor(Fastly.ApiClient.instance),
    operations: operationsOf(Ctor),
  });
}

export const API_CLASSES = [
  ...API_INSTANCES.keys(),
  ...Object.keys(PER_EXECUTION_API_CLASSES),
];

/** Fails when the installed SDK and this server both implement a class. */
export function assertNoSdkCollisions() {
  if (SDK_COLLISIONS.length > 0) {
    throw new Error(
      `The installed fastly SDK exports ${SDK_COLLISIONS.join(", ")}, which this server also implements. Install the SDK version pinned in package.json.`,
    );
  }
}

const FETCH_LESS =
  "Use the method's paging or filtering parameters to fetch less at a time.";

function responseTooLarge(apiClass, method, bytes) {
  const size = bytes === undefined ? "" : `${bytes} bytes, `;
  return `The response from ${apiClass}.${method} is ${size}more than the ${API_RESPONSE_BYTES} bytes a snippet can receive from one call. ${FETCH_LESS}`;
}

function configureClient({ token, remote }) {
  const client = Fastly.ApiClient.instance;
  if (token) client.authenticate(token);

  // Without buffering, superagent ignores the size limit for binary responses.
  client.plugins = [
    (request) => request.buffer(true).maxResponseSize(API_RESPONSE_BYTES),
  ];

  if (remote) {
    // The caller's token must never go anywhere else, not even through a redirect.
    client.plugins.push((request) => {
      if (!FASTLY_ORIGINS.has(new URL(request.url).origin)) {
        throw new Error("Remote executions can only reach the Fastly API");
      }
      request.redirects(0);
    });
  }
}

/**
 * Returns the function that makes one Fastly API call for a snippet.
 * It takes JSON and answers with JSON, even when the call fails.
 *
 * The SDK has a single client, so this can only serve one token at a time.
 */
export function createFastlyBridge({
  token,
  objectStorageKey,
  remote,
  deadlineAt,
}) {
  configureClient({ token, remote });

  const apiInstances = new Map(API_INSTANCES);
  for (const [name, Ctor] of Object.entries(PER_EXECUTION_API_CLASSES)) {
    apiInstances.set(name, {
      instance: new Ctor({
        call: (apiClass, method, options) =>
          operation(
            apiClass,
            method,
          )(options).catch((err) => {
            const failure = describeFailure(err, apiClass, method);
            throw Object.assign(new Error(failure.error), failure);
          }),
        deadline: deadlineAt,
        objectStorageKey,
      }),
      operations: operationsOf(Ctor),
    });
  }

  const NO_TOKEN_HINT = remote
    ? "No Fastly API token reached this execution. Set the Fastly-Key header in your MCP client configuration."
    : "No Fastly API token is configured. Set FASTLY_API_TOKEN in the environment of the MCP server and restart it.";
  const BAD_TOKEN_HINT = remote
    ? "Fastly rejected the API token. Update the Fastly-Key header in your MCP client configuration with a current token."
    : "Fastly rejected the API token. Check that FASTLY_API_TOKEN is current and has not been revoked.";
  const FORBIDDEN_HINT =
    "The API token was accepted but is not allowed to perform this operation. Check its scope and whether it can reach this service or customer account.";

  function authHint(status) {
    if (status !== 401 && status !== 403) return undefined;
    if (!token) return NO_TOKEN_HINT;
    return status === 401 ? BAD_TOKEN_HINT : FORBIDDEN_HINT;
  }

  function operation(apiClass, method) {
    const api = apiInstances.get(apiClass);
    if (!api?.operations.has(method)) {
      throw new Error(`Unknown Fastly API method: ${apiClass}.${method}`);
    }
    const denial = remote ? remoteDenial(apiClass, method) : undefined;
    if (denial) {
      throw new Error(`${apiClass}.${method} is unavailable here. ${denial}`);
    }
    return (...args) => api.instance[method](...args);
  }

  function describeFailure(err, apiClass, method) {
    const failure =
      err?.error?.code === "ETOOLARGE"
        ? { error: responseTooLarge(apiClass, method) }
        : describeThrown(err);
    const hint = authHint(failure.status);
    if (hint) failure.hint ??= hint;
    return failure;
  }

  return async function callFastly(payload) {
    const { apiClass, method, args } = JSON.parse(payload);
    const send = operation(apiClass, method);
    try {
      const result = await send(...args);
      const { value, reduced } = serializeResult(result, {
        maxDepth: SANDBOX_MAX_DEPTH,
        maxSize: API_RESPONSE_BYTES,
        shrink: false,
      });
      // A snippet couldn't tell that parts of the response are missing.
      if (reduced?.cappedDepth !== undefined) {
        throw new Error(
          `The response from ${apiClass}.${method} nested deeper than ${reduced.cappedDepth} levels and cannot be represented completely. ${FETCH_LESS}`,
        );
      }
      if (reduced) {
        throw new Error(responseTooLarge(apiClass, method, reduced.bytes));
      }
      return JSON.stringify({ ok: true, value });
    } catch (err) {
      return JSON.stringify({
        ok: false,
        failure: describeFailure(err, apiClass, method),
      });
    }
  };
}
