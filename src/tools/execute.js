import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import {
  getExecutionRuntime,
  launchCommand,
  SANDBOX_PATH,
} from "../execution-runtime.js";

export { SANDBOX_PATH };

import {
  EXECUTION_TIMEOUT_MS,
  INLINE_RESULT_BYTES,
  OUTPUT_BYTES,
  RESULT_FILE_BYTES,
} from "../limits.js";
import { truncateOutsideSecrets } from "../truncate.js";
import {
  cancelled,
  deliverOutput,
  outOfMemory,
  outputTooLarge,
  shieldFailure,
  timedOut,
} from "./execution-output.js";

const MAX_STDERR = 100_000;
const CRASH_OUTPUT_SHOWN = 2000;

// The shield only sees this after it was cut, so it is cut outside secrets.
// That takes the whole output: a blind cut at the capture limit may already have gone through a token.
function crashOutput(stderr) {
  if (stderr.length > MAX_STDERR) {
    return `[error output omitted: more than ${MAX_STDERR} characters, too long to check for secrets]`;
  }
  return truncateOutsideSecrets(stderr, CRASH_OUTPUT_SHOWN);
}

const activeChildren = new Set();

function killTree(child) {
  // The child leads its own process group, so this also reaches anything a
  // launcher such as prlimit left behind.
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

export function killAllExecutions() {
  for (const child of activeChildren) killTree(child);
}

const OUT_OF_MEMORY = /out of memory|allocation failed|cannot allocate/i;

/**
 * Runs a snippet in a fresh child process.
 *
 * The credentials and the policy only come from the caller, and `code` can't change them.
 *
 * A failed result carries an `outcome` label for the audit log, not for the model.
 */
export async function execute(
  code,
  {
    apiToken,
    objectStorageKey,
    remote = false,
    signal,
    profile,
    resultStore,
    shield,
  } = {},
) {
  if (typeof code !== "string" || !code.trim()) {
    return { error: "code must be a non-empty string" };
  }
  if (signal?.aborted) {
    return cancelled();
  }

  if (remote && !profile) {
    return {
      error: "Remote executions need a launch profile",
      outcome: "launch_failed",
    };
  }
  let runtime = profile;
  try {
    runtime ??= getExecutionRuntime();
  } catch (error) {
    return { error: error.message, outcome: "launch_failed" };
  }

  // A local result may be as large as a file, whether or not one gets written: the parent can still preview it.
  // A remote caller only ever sees what fits inline.
  const resultBytes = remote ? INLINE_RESULT_BYTES : RESULT_FILE_BYTES;

  return new Promise((resolve) => {
    const [command, args] = launchCommand(runtime);
    const timeoutMs = runtime.timeoutMs ?? EXECUTION_TIMEOUT_MS;
    // The child takes a while to start, so it gets the time our timer fires rather than a duration.
    const deadlineAt = Date.now() + timeoutMs;
    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: runtime.env,
      cwd: runtime.cwd,
      detached: process.platform !== "win32",
    });
    activeChildren.add(child);

    let stdout = "";
    let stdoutBytes = 0;
    let stderr = "";
    let killed = null;

    // Pipe chunks can split a multibyte character; the decoders carry the
    // partial sequence across chunks.
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");

    const kill = (result) => {
      if (killed) return;
      killed = result;
      killTree(child);
    };
    const onAbort = () => kill(cancelled());
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => kill(timedOut(timeoutMs)), timeoutMs);

    let settled = false;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      activeChildren.delete(child);
      resolve(result);
    };

    child.stdout.on("data", (chunk) => {
      // The cap is a byte budget, so count raw chunk bytes, not decoded
      // string length.
      stdoutBytes += chunk.length;
      // Every kill path discards stdout, so decoding after one is wasted work.
      if (killed) return;
      stdout += stdoutDecoder.write(chunk);
      if (stdoutBytes > OUTPUT_BYTES) {
        kill(outputTooLarge(stdoutBytes));
      }
    });

    // One character past the limit is kept, which is how crashOutput tells that the output didn't fit.
    child.stderr.on("data", (chunk) => {
      if (stderr.length > MAX_STDERR) return;
      stderr += stderrDecoder
        .write(chunk)
        .slice(0, MAX_STDERR + 1 - stderr.length);
    });

    child.on("close", function onChildClose(exitCode, exitSignal) {
      stdout += stdoutDecoder.end();
      if (stderr.length <= MAX_STDERR) {
        stderr += stderrDecoder.end().slice(0, MAX_STDERR + 1 - stderr.length);
      }

      if (killed) return settle(killed);

      if (!stdout) {
        // A SIGKILL we did not send is the kernel's OOM killer; the runtime
        // aborts on its own when its heap or an allocation limit runs out.
        if (exitSignal === "SIGKILL" || OUT_OF_MEMORY.test(stderr)) {
          return settle(outOfMemory());
        }
        if (exitSignal === "SIGXCPU") {
          return settle({
            error: "Execution used too much CPU time",
            outcome: "cpu_limit",
          });
        }
        const crash = {
          error: stderr
            ? `Subprocess error: ${crashOutput(stderr)}`
            : `Subprocess exited with code ${exitCode} and no output`,
          outcome: "crashed",
        };
        return settle(shieldFailure(crash, shield));
      }

      return settle(
        deliverOutput(stdout, { shield, resultStore, resultBytes }),
      );
    });

    child.on("error", (err) => {
      settle({
        error: `Failed to spawn subprocess: ${err.message}`,
        outcome: "launch_failed",
      });
    });

    // The code and the token only go to a child that was first marked as the
    // preferred OOM victim.
    if (runtime.oomVictim && child.pid !== undefined) {
      try {
        runtime.oomVictim(child.pid);
      } catch {
        kill({
          error: "Failed to prepare the execution process",
          outcome: "launch_failed",
        });
        return;
      }
    }

    // A child that dies early closes its stdin under us.
    child.stdin.on("error", () => {});
    child.stdin.end(
      JSON.stringify({
        code,
        fastlyApiToken: apiToken,
        objectStorageKey,
        policy: {
          remote,
          resultBytes,
          deadlineAt,
        },
      }),
    );
  });
}
