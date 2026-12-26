// Same as `src/tools/execute.js`, but runs snippets in their own QuickJS runtime instead of a child process.

import { describeThrown } from "../../src/errors.js";
import { createFastlyBridge } from "../../src/fastly-bridge.js";
import {
  EXECUTION_TIMEOUT_MS,
  INLINE_RESULT_BYTES,
  OUTPUT_BYTES,
} from "../../src/limits.js";
import {
  cancelled,
  deliverOutput,
  outOfMemory,
  outputTooLarge,
  timedOut,
} from "../../src/tools/execution-output.js";
import { host } from "./host.js";

let onMessage = () => {};

export const onSandboxMessage = (kind, id, payload) =>
  onMessage(kind, id, payload);

const OUTCOMES = {
  oom: outOfMemory,
  tooLarge: (bytes) => outputTooLarge(Number(bytes)),
  timeout: () => timedOut(EXECUTION_TIMEOUT_MS),
  stalled: () => ({
    error:
      "The code never finished: it is waiting for a promise that nothing will settle. Await only Fastly API calls or promises your code resolves.",
    outcome: "stalled",
  }),
};

function run(code, { apiToken, signal, shield }) {
  const callFastly = createFastlyBridge({
    token: apiToken,
    remote: true,
    deadlineAt: Date.now() + EXECUTION_TIMEOUT_MS,
  });

  return new Promise((resolve) => {
    let settled = false;
    const settle = (result) => {
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      host.stopSandbox();
      resolve(result);
    };
    const onAbort = () => settle(cancelled());
    signal?.addEventListener("abort", onAbort);

    onMessage = async (kind, id, payload) => {
      if (settled) return;
      if (kind === "result") {
        settle(
          deliverOutput(payload, { shield, resultBytes: INLINE_RESULT_BYTES }),
        );
        return;
      }
      if (OUTCOMES[kind]) {
        settle(OUTCOMES[kind](payload));
        return;
      }
      const reply = await callFastly(payload).catch((error) =>
        JSON.stringify({ ok: false, failure: describeThrown(error) }),
      );
      if (!settled) host.answerSandbox(id, reply);
    };
    host.startSandbox(code, EXECUTION_TIMEOUT_MS, OUTPUT_BYTES);
  });
}

// There is a single SDK client, so the executions of a batch have to take turns.
let previous = Promise.resolve();

export async function execute(code, options) {
  if (typeof code !== "string" || !code.trim()) {
    return { error: "code must be a non-empty string" };
  }
  const turn = previous.then(() =>
    options.signal?.aborted ? cancelled() : run(code, options),
  );
  previous = turn.catch(() => {});
  return turn;
}
