// Turns the output of an execution into the tool result that the model gets.

import { INLINE_RESULT_BYTES, OUTPUT_BYTES, PREVIEW_BYTES } from "../limits.js";
import { shieldJson, WITHHELD, WRAPPER_OPENER } from "../secrets.js";
import { setKey } from "../serializer.js";
import { sliceWhole, utf8Length } from "../text.js";

const MAX_CONSOLE = 100_000;

const ARRAY_PREVIEW_ITEMS = 10;
const OBJECT_PREVIEW_KEYS = 30;
const SMALL_CONTAINER_ENTRIES = 5;
const KEY_PREVIEW_BYTES = 200;
// With less room than this, opening a container would mostly show truncation notes.
const MIN_CONTAINER_BYTES = 128;

function jsonBytes(value) {
  return utf8Length(JSON.stringify(value) ?? "null");
}

// Half of an encrypted value can't be decrypted, so leave it out.
function withoutPartialWrapper(head) {
  const open = head.lastIndexOf(WRAPPER_OPENER);
  if (open !== -1 && !head.includes("}", open)) return head.slice(0, open);
  for (let n = Math.min(WRAPPER_OPENER.length - 1, head.length); n > 0; n--) {
    if (head.endsWith(WRAPPER_OPENER.slice(0, n))) return head.slice(0, -n);
  }
  return head;
}

// Cuts a string down to about `budget` bytes of JSON, note included.
function clipString(text, budget) {
  if (text.length + 2 <= budget && jsonBytes(text) <= budget) return text;
  const note = ` [${text.length} chars, truncated]`;
  const room = Math.max(0, budget - note.length);
  let head = text.slice(0, room);
  while (head.length) {
    const size = jsonBytes(head);
    const excess = size - room;
    if (excess <= 0) break;
    const perUnit = Math.max(1, size / head.length);
    head = head.slice(0, head.length - Math.ceil(excess / perUnit));
  }
  return withoutPartialWrapper(sliceWhole(head, head.length)) + note;
}

function describe(value, budget) {
  if (Array.isArray(value)) return `[Array: ${value.length} items]`;
  const keys = Object.keys(value);
  if (budget < MIN_CONTAINER_BYTES * 3) return `{Object: ${keys.length} keys}`;
  const shown = keys
    .slice(0, SMALL_CONTAINER_ENTRIES)
    .map((k) => clipString(k, 64));
  return `{Object: keys=${shown.join(", ")}... (${keys.length} total)}`;
}

// Returns the property name to show, and how much room it leaves for the value.
function previewKey(key, share) {
  const name = clipString(key, Math.min(share, KEY_PREVIEW_BYTES));
  return [name, Math.max(0, share - jsonBytes(name) - 1)];
}

// Copies up to `limit` clipped entries of `value`, and stops early when the budget runs out.
// There is always at least one entry.
function clipEntries(value, budget, limit) {
  const isArray = Array.isArray(value);
  const keys = isArray ? null : Object.keys(value);
  const count = Math.min(isArray ? value.length : keys.length, limit);
  // Leaves room for the brackets and commas.
  const share = Math.floor(
    (budget - 2 - Math.max(0, count - 1)) / Math.max(1, count),
  );
  const out = isArray ? [] : {};
  let used = 2;
  for (let i = 0; i < count; i++) {
    const key = isArray ? i : keys[i];
    const [name, room] = isArray ? [null, share] : previewKey(key, share);
    const clipped = clip(value[key], room);
    let cost = jsonBytes(clipped) + (i ? 1 : 0);
    if (!isArray) cost += jsonBytes(name) + 1;
    if (used + cost > budget && i) break;
    used += cost;
    if (isArray) out.push(clipped);
    else setKey(out, name, clipped);
  }
  return out;
}

function clip(value, budget) {
  if (typeof value === "string") return clipString(value, budget);
  if (value === null || typeof value !== "object") return value;
  if (jsonBytes(value) <= budget) return value;
  const entries = Array.isArray(value)
    ? value.length
    : Object.keys(value).length;
  if (budget < MIN_CONTAINER_BYTES || entries > SMALL_CONTAINER_ENTRIES) {
    return describe(value, budget);
  }
  return clipEntries(value, budget, entries);
}

/** What the model sees of a result that is too large to send. */
function previewOf(value, hint) {
  if (value === null || value === undefined || typeof value !== "object") {
    const text = typeof value === "string" ? value : String(value);
    return {
      _type: typeof value,
      _length: text.length,
      _hint: hint,
      head: clipString(text, PREVIEW_BYTES),
    };
  }

  if (Array.isArray(value)) {
    const items = clipEntries(value, PREVIEW_BYTES, ARRAY_PREVIEW_ITEMS);
    return {
      _type: "array",
      _total: value.length,
      _showing: items.length,
      _hint: hint,
      items,
    };
  }

  const preview = clipEntries(value, PREVIEW_BYTES, OBJECT_PREVIEW_KEYS);
  return {
    _type: "object",
    _totalKeys: Object.keys(value).length,
    _showing: Object.keys(preview).length,
    _hint: hint,
    preview,
  };
}

function withConsole(response, logs) {
  return logs.length > 0 ? { ...response, console: logs } : response;
}

// Drops the console output, and says so, when that makes the response fit.
function fitResponse(response, logs) {
  const complete = withConsole(response, logs);
  if (jsonBytes(complete) <= INLINE_RESULT_BYTES) return complete;
  if (logs.length === 0) return undefined;

  const notice =
    `Console output was omitted because its ${jsonBytes(logs)}-byte serialized form would make this response exceed ` +
    `the ${INLINE_RESULT_BYTES}-byte inline limit.`;
  const withoutLogs = {
    ...response,
    hint: response.hint ? `${response.hint} ${notice}` : notice,
  };
  return jsonBytes(withoutLogs) <= INLINE_RESULT_BYTES
    ? withoutLogs
    : undefined;
}

function fitOrRefuse(response, logs, what, advice) {
  return (
    fitResponse(response, logs) ??
    tooLarge(
      what,
      jsonBytes(withConsole(response, logs)),
      INLINE_RESULT_BYTES,
      advice,
    )
  );
}

const RETURN_LESS =
  "Return less data from your code, for example by selecting only the fields you need or by paginating.";

const tooLargeError = (bytes) =>
  tooLarge(
    "error details",
    bytes,
    INLINE_RESULT_BYTES,
    "The snippet threw, and the error was too large to return. Catch the error and return a shorter description of it.",
  );

function tooLarge(what, bytes, max, advice) {
  return {
    error: `Output too large (${bytes} bytes of ${what}, max ${max}). ${advice}`,
    outcome: "output_too_large",
  };
}

export const outputTooLarge = (bytes) =>
  tooLarge("output", bytes, OUTPUT_BYTES, "Reduce scope of your query.");

export const cancelled = () => ({
  error: "Execution cancelled",
  outcome: "cancelled",
});

export const timedOut = (timeoutMs) => ({
  error: `Execution timed out after ${timeoutMs / 1000}s`,
  outcome: "timeout",
});

export const outOfMemory = () => ({
  error:
    "Execution ran out of memory. Process less data at a time, for example by filtering or paginating API results.",
  outcome: "oom",
});

const withheld = () => ({ error: WITHHELD, outcome: "withheld" });

// Doesn't quote the output, which could hold part of a secret.
const unreadable = () => ({
  error: "The subprocess returned output this server could not read",
  outcome: "crashed",
});

const CONSOLE_LEVELS = new Set(["log", "info", "warn", "error", "debug"]);
const SUCCESS_FIELDS = new Set(["ok", "result", "reduced", "console"]);
const FAILURE_FIELDS = new Set([
  "ok",
  "error",
  "status",
  "statusText",
  "body",
  "hint",
  "stack",
  "line",
  "console",
]);

const isRecord = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const hasOnly = (value, fields) =>
  Object.keys(value).every((key) => fields.has(key));
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const isOptionalString = (value) =>
  value === undefined || typeof value === "string";

function isConsoleEntry(entry) {
  return (
    isRecord(entry) &&
    hasOnly(entry, new Set(["level", "text"])) &&
    CONSOLE_LEVELS.has(entry.level) &&
    typeof entry.text === "string"
  );
}

function isReduced(reduced) {
  return (
    isRecord(reduced) &&
    hasOnly(reduced, new Set(["bytes", "depth", "cappedDepth"])) &&
    isCount(reduced.bytes) &&
    isCount(reduced.depth) &&
    (reduced.cappedDepth === undefined || isCount(reduced.cappedDepth))
  );
}

function isSourceLine(line) {
  return (
    isRecord(line) &&
    hasOnly(line, new Set(["number", "column", "source"])) &&
    Number.isSafeInteger(line.number) &&
    line.number >= 1 &&
    // A snippet can change its own stack, so the column can be anything.
    (line.column === null ||
      (Number.isInteger(line.column) && line.column >= 0)) &&
    typeof line.source === "string"
  );
}

/** Whether the output looks right, since a snippet may have tampered with it. */
function isValidOutput(raw) {
  if (!isRecord(raw)) return false;
  const logs = raw.console;
  if (
    logs !== undefined &&
    !(Array.isArray(logs) && logs.every(isConsoleEntry))
  ) {
    return false;
  }
  if (raw.ok === true) {
    return (
      hasOnly(raw, SUCCESS_FIELDS) &&
      Object.hasOwn(raw, "result") &&
      (raw.reduced === undefined || isReduced(raw.reduced))
    );
  }
  return (
    raw.ok === false &&
    hasOnly(raw, FAILURE_FIELDS) &&
    typeof raw.error === "string" &&
    (raw.status === undefined || Number.isFinite(raw.status)) &&
    (raw.statusText === undefined ||
      (typeof raw.statusText === "string" && raw.statusText.length > 0)) &&
    isOptionalString(raw.body) &&
    isOptionalString(raw.hint) &&
    isOptionalString(raw.stack) &&
    (raw.line === undefined || isSourceLine(raw.line))
  );
}

// Has to run before anything gets stored or cut, because half of a secret no longer looks like one.
// Returns undefined when a secret can't be encrypted.
function protect(value, shield) {
  if (!shield) return value;
  try {
    return shieldJson(value, shield);
  } catch {
    return undefined;
  }
}

export const shieldFailure = (failure, shield) =>
  protect(failure, shield) ?? withheld();

/**
 * Sends a result as it is when it fits, however many records it has.
 * Otherwise, saves it to a file and sends a preview.
 */
function deliver(value, { resultStore, resultBytes, reduced, logs }) {
  if (reduced) {
    // Parts of this result are already missing, so it must not be saved as if it were complete.
    const cut =
      reduced.depth > 0
        ? `values nested deeper than ${reduced.depth} level${reduced.depth === 1 ? "" : "s"} were replaced by "[truncated: max depth]"`
        : "only a description of it could be returned";
    const response = { result: value, truncated: true };
    if (reduced.cappedDepth !== undefined) {
      const reason =
        reduced.depth === reduced.cappedDepth
          ? `The result nested deeper than ${reduced.cappedDepth} levels, so ${cut}.`
          : `The result was ${reduced.bytes} bytes after values deeper than ${reduced.cappedDepth} levels were omitted, still above the ${resultBytes}-byte limit, so ${cut}.`;
      response.hint =
        `${reason} Its complete size is unknown, and it was not written to a file because the file would be incomplete. ` +
        "Return fewer fields, or page through the data and process it inside your code.";
    } else {
      response.resultBytes = reduced.bytes;
      response.hint =
        `The result is ${reduced.bytes} bytes at full depth, above the ${resultBytes}-byte limit, ` +
        `so ${cut}. It was not written to a file because the file would be incomplete. ` +
        "Return fewer fields, or page through the data and process it inside your code.";
    }
    return fitOrRefuse(
      response,
      logs,
      "result and console output",
      RETURN_LESS,
    );
  }

  const text = JSON.stringify(value);
  const bytes = text === undefined ? 0 : utf8Length(text);
  if (bytes <= INLINE_RESULT_BYTES) {
    const inline = fitResponse({ result: value }, logs);
    if (inline) return inline;
  }
  const responseBytes = jsonBytes(withConsole({ result: value }, logs));

  const stored = resultStore?.write(text);
  if (stored) {
    const hint =
      "Preview only. The complete result is in the file named by `resultFile`.";
    const response = {
      result: previewOf(value, hint),
      truncated: true,
      resultBytes: bytes,
      resultFile: stored.path,
      hint:
        `The complete response would be ${responseBytes} bytes, above the ${INLINE_RESULT_BYTES}-byte inline limit. ` +
        `The result itself is ${bytes} bytes, so all of it was written to ${stored.path} as JSON. Read that file to get every ` +
        "record; the preview in `result` is the first few entries only. The file is " +
        "temporary and is removed automatically after a few hours.",
    };
    return fitOrRefuse(
      response,
      logs,
      "result metadata and console output",
      "Log less, or return less data.",
    );
  }

  const reason = resultStore
    ? ` and could not be written to a file (${resultStore.lastError ?? "unknown error"})`
    : " and result files are disabled on this server";
  const response = {
    result: previewOf(
      value,
      "Preview only. The rest of the result was not kept.",
    ),
    truncated: true,
    resultBytes: bytes,
    hint:
      `The complete response would be ${responseBytes} bytes, above the ${INLINE_RESULT_BYTES}-byte inline limit. ` +
      `The result itself is ${bytes} bytes${reason}. ${RETURN_LESS}`,
  };
  return fitOrRefuse(
    response,
    logs,
    "result preview and console output",
    "Log less, or return less data.",
  );
}

export function deliverOutput(text, { shield, resultStore, resultBytes }) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {}
  if (!isValidOutput(raw)) return unreadable();

  try {
    const logBytes = jsonBytes(raw.console ?? []);
    if (logBytes > MAX_CONSOLE) {
      return tooLarge(
        "console output",
        logBytes,
        MAX_CONSOLE,
        "Log less, or return the data instead.",
      );
    }
    if (raw.ok) {
      // The sandbox already keeps results under this limit, but it can't be trusted.
      const bytes = jsonBytes(raw.result);
      if (bytes > resultBytes) {
        return tooLarge("result", bytes, resultBytes, RETURN_LESS);
      }
    } else {
      // Encryption is slow, so don't start on something that will be refused anyway.
      const { ok: _ok, console: _console, ...failure } = raw;
      const failureBytes = jsonBytes(failure);
      if (failureBytes > INLINE_RESULT_BYTES) {
        return tooLargeError(failureBytes);
      }
    }

    const payload = protect(raw, shield);
    if (!payload) return withheld();
    const logs = payload.console ?? [];
    if (payload.ok) {
      return deliver(payload.result, {
        resultStore,
        resultBytes,
        reduced: payload.reduced,
        logs,
      });
    }

    const { ok: _ok, console: _logs, ...out } = payload;
    // Encryption makes the error longer.
    const failureBytes = jsonBytes(out);
    if (failureBytes > INLINE_RESULT_BYTES) {
      return tooLargeError(failureBytes);
    }
    return fitOrRefuse(
      out,
      logs,
      "error details and console output",
      "Log less, and return a shorter error description.",
    );
  } catch (e) {
    const failure = {
      error: `Failed to process subprocess output: ${e.message}`,
      outcome: "crashed",
    };
    return shieldFailure(failure, shield);
  }
}
