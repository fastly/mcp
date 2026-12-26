// Runs a snippet in its own QuickJS runtime, like `src/sandbox.js` does in a child process.

// This has to come first, because the other modules need it.
import "./host.js";

import apiClasses from "compute:api-classes";
import { describeSnippetError, wrapSnippet } from "../../src/errors.js";
import { INLINE_RESULT_BYTES, SANDBOX_MAX_DEPTH } from "../../src/limits.js";
import {
  FACADE_SOURCE,
  REMOTE_FETCH_MESSAGE,
} from "../../src/sandbox-facade.js";
import { serializeResult } from "../../src/serializer.js";
import { host } from "./host.js";

const { InternalError } = globalThis;

const consoleLogs = [];
const waiting = new Map();
let nextId = 1;

async function bridge(kind, payload) {
  if (kind === "console") {
    consoleLogs.push(JSON.parse(payload));
    return '{"ok":true,"value":null}';
  }
  if (kind === "fetch" || kind === "fetch-abort") {
    throw new Error(REMOTE_FETCH_MESSAGE);
  }
  if (kind === "digest") {
    const { algorithm, bytesBase64 } = JSON.parse(payload);
    const hash = host.digest(
      algorithm.name ?? algorithm,
      Uint8Array.fromBase64(bytesBase64),
    );
    return JSON.stringify({ ok: true, value: [...hash] });
  }
  const id = nextId++;
  const { promise, resolve } = Promise.withResolvers();
  host.callApi(id, payload);
  waiting.set(id, resolve);
  return promise;
}

function finish(out) {
  if (consoleLogs.length > 0) out.console = consoleLogs;
  host.finish("result", JSON.stringify(out));
}

const isOutOfMemory = (error) =>
  error instanceof InternalError && error.message === "out of memory";

host.run = async (code) => {
  try {
    const result = await host.evaluate(wrapSnippet(code), "user-code");
    const { value, reduced } = serializeResult(result, {
      maxDepth: SANDBOX_MAX_DEPTH,
      maxSize: INLINE_RESULT_BYTES,
    });
    finish({ ok: true, result: value, reduced });
  } catch (error) {
    if (isOutOfMemory(error)) host.finish("oom", "");
    else finish({ ok: false, ...describeSnippetError(error, code) });
  }
};

host.settle = (id, reply) => {
  const resolve = waiting.get(id);
  waiting.delete(id);
  resolve?.(reply);
};

const installFacade = host.evaluate(FACADE_SOURCE, "sandbox-facade");
installFacade(bridge, apiClasses, { rememberCallSite: true });
