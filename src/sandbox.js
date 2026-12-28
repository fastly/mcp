// Entry point of the execution child; nothing else imports it.

import { text } from "node:stream/consumers";
import vm from "node:vm";
import { describeSnippetError, describeThrown, wrapSnippet } from "./errors.js";
import {
  API_CLASSES,
  assertNoSdkCollisions,
  createFastlyBridge,
} from "./fastly-bridge.js";
import {
  API_RESPONSE_BYTES,
  INLINE_RESULT_BYTES,
  SANDBOX_MAX_DEPTH,
} from "./limits.js";
import { FACADE_SOURCE, REMOTE_FETCH_MESSAGE } from "./sandbox-facade.js";
import { serializeResult } from "./serializer.js";

const { code, fastlyApiToken, objectStorageKey, policy } = JSON.parse(
  await text(process.stdin),
);

// Extra time past the parent's deadline, in case the parent is no longer there to kill us.
const CHILD_GRACE_MS = 5_000;

// Only the host decides this; it arrives next to the code, never inside it.
const remote = policy?.remote === true;

// The host says how large a result it can take, since it knows whether it can park one in a file.
// A result cut down to fit is only ever shown inline, so a cut-down one has to fit that smaller budget.
const resultBytes = Number.isFinite(policy?.resultBytes)
  ? policy.resultBytes
  : INLINE_RESULT_BYTES;
const serializeOptions = {
  maxDepth: SANDBOX_MAX_DEPTH,
  maxSize: resultBytes,
  reducedMaxSize: Math.min(resultBytes, INLINE_RESULT_BYTES),
};

// The parent normally kills us at its deadline; if it died first, nothing
// else would stop a snippet parked on a hung request.
if (Number.isFinite(policy?.deadlineAt)) {
  setTimeout(
    () => process.exit(1),
    policy.deadlineAt + CHILD_GRACE_MS - Date.now(),
  ).unref();
}

const callFastly = createFastlyBridge({
  token: fastlyApiToken,
  objectStorageKey,
  remote,
  deadlineAt: policy?.deadlineAt,
});

const consoleLogs = [];
const activeFetches = new Map();

async function readFetchBody(response, abort) {
  const chunks = [];
  let bytes = 0;
  // Leaving the loop early cancels the stream.
  for await (const chunk of response.body ?? []) {
    bytes += chunk.byteLength;
    if (bytes > API_RESPONSE_BYTES) {
      abort();
      throw new Error(
        `Fetch response body exceeds the ${API_RESPONSE_BYTES}-byte limit`,
      );
    }
    chunks.push(chunk);
  }
  // TextDecoder drops a leading byte order mark, like response.text() does.
  return new TextDecoder().decode(Buffer.concat(chunks, bytes));
}

async function hostBridge(kind, payload) {
  try {
    if (kind === "api") return await callFastly(payload);

    if (kind === "console") {
      const { level, text } = JSON.parse(payload);
      consoleLogs.push({ level, text });
      return JSON.stringify({ ok: true, value: null });
    }

    if (remote && (kind === "fetch" || kind === "fetch-abort")) {
      throw new Error(REMOTE_FETCH_MESSAGE);
    }

    if (kind === "fetch") {
      const { url, options, bodyBase64, fetchId } = JSON.parse(payload);
      // An empty binary body encodes to "", so this must not be a truthiness check.
      if (bodyBase64 !== undefined) {
        options.body = Buffer.from(bodyBase64, "base64");
      }
      // A sandbox abort must cancel the real request, or a hung response keeps this process alive until the parent's timeout.
      // Every request gets a controller so an oversized body can be cut off, but only one with a signal is tracked for sandbox aborts.
      const controller = new AbortController();
      options.signal = controller.signal;
      if (fetchId !== undefined) {
        activeFetches.set(fetchId, controller);
      }
      try {
        const response = await fetch(url, options);
        return JSON.stringify({
          ok: true,
          value: {
            body: await readFetchBody(response, () => controller.abort()),
            headers: [...response.headers],
            ok: response.ok,
            status: response.status,
            statusText: response.statusText,
            url: response.url,
          },
        });
      } finally {
        activeFetches.delete(fetchId);
      }
    }

    if (kind === "fetch-abort") {
      const { fetchId } = JSON.parse(payload);
      activeFetches.get(fetchId)?.abort();
      return JSON.stringify({ ok: true, value: null });
    }

    if (kind === "digest") {
      const { algorithm, bytesBase64 } = JSON.parse(payload);
      const digest = await crypto.subtle.digest(
        algorithm,
        Buffer.from(bytesBase64, "base64"),
      );
      return JSON.stringify({ ok: true, value: [...new Uint8Array(digest)] });
    }

    throw new Error(`Unknown sandbox bridge operation: ${kind}`);
  } catch (err) {
    return JSON.stringify({ ok: false, failure: describeThrown(err) });
  }
}

const sandboxGlobals = Object.create(null);
const context = vm.createContext(sandboxGlobals, {
  codeGeneration: { strings: false, wasm: false },
});

const installFacade = vm.runInContext(FACADE_SOURCE, context, {
  filename: "sandbox-facade",
});

// Exit as soon as the result is delivered; pending host work such as an
// unawaited fetch would otherwise hold the event loop open. Exiting from
// the write callback avoids truncating a result beyond the pipe buffer.
function writeResultAndExit(out) {
  if (consoleLogs.length > 0) out.console = consoleLogs;
  // A fatal unhandled rejection between event loop turns would kill the
  // process mid-write; the result is already decided, so nothing may
  // preempt its delivery. Strict mode promotes the rejection to an
  // uncaughtException, hence both listeners.
  process.on("unhandledRejection", () => {});
  process.on("uncaughtException", () => {});
  process.stdout.write(JSON.stringify(out), () => process.exit(0));
}

try {
  if (!process.versions.bun && typeof vm.SourceTextModule !== "function") {
    throw new Error("Node sandbox requires --experimental-vm-modules");
  }
  if (remote && process.versions.bun) {
    throw new Error("Remote executions require Node.js");
  }
  assertNoSdkCollisions();
  const denyImport = installFacade(hostBridge, API_CLASSES, {
    isBun: Boolean(process.versions.bun),
  });
  const result = await vm.runInContext(wrapSnippet(code), context, {
    filename: "user-code",
    importModuleDynamically: denyImport,
  });
  const { value, reduced } = serializeResult(result, serializeOptions);
  // The host decides what to do with a result that had to be cut down.
  writeResultAndExit({ ok: true, result: value, reduced });
} catch (err) {
  writeResultAndExit({ ok: false, ...describeSnippetError(err, code) });
}
