import { safeSerialize } from "./serializer.js";
import { truncateOutsideSecrets } from "./truncate.js";

const MAX_BODY = 2000;

function firstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value) return value;
  }
  return undefined;
}

function firstNumber(...values) {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function truncate(text) {
  if (!/\S/.test(text)) return undefined;
  return truncateOutsideSecrets(text, MAX_BODY, "…");
}

function dump(value) {
  return JSON.stringify(safeSerialize(value)) ?? "";
}

/** `value[key]`, or undefined when a getter or a proxy trap throws. */
function read(value, key) {
  if (value === null || value === undefined) return undefined;
  try {
    return value[key];
  } catch {
    return undefined;
  }
}

// Raw payloads are reported as they arrived, even a literal "{}".
function rawBody(value) {
  if (typeof value !== "string") return undefined;
  return truncate(value);
}

// Parsed payloads go through a filter instead: superagent leaves `body` as an
// empty object when it could not parse the response, and reporting that as the
// body is what made a perfectly descriptive 401 look empty.
function parsedBody(value) {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string") return truncate(value);
  const text = dump(value);
  if (text === "{}" || text === "[]" || text === "null") return undefined;
  return truncate(text);
}

// The Fastly client rejects with a bare object rather than an Error:
// `{ status, statusText, body, response, error }`, where `body` is `{}` unless the
// response was JSON and `response.text` holds what the API actually said.
function pickBody(err) {
  const response = read(err, "response");
  return (
    parsedBody(read(err, "body")) ??
    rawBody(read(response, "text")) ??
    parsedBody(read(response, "body"))
  );
}

function describeOpaque(err) {
  const text = dump(err);
  if (!text || text === "{}") return "Unknown error (empty object thrown)";
  return truncate(text) ?? "Unknown error (empty object thrown)";
}

/**
 * Turn anything that was thrown into a flat, JSON-safe description.
 *
 * Returns `{ error }` plus `status`, `statusText`, `body` and `hint` when the
 * thrown value carries them.
 */
export function describeThrown(err) {
  if (err === null) return { error: "null was thrown" };
  if (err === undefined) return { error: "undefined was thrown" };
  if (typeof err === "string") return { error: err };
  if (typeof err !== "object" && typeof err !== "function") {
    return { error: String(err) };
  }

  const out = {};
  const response = read(err, "response");
  const status = firstNumber(
    read(err, "status"),
    read(err, "statusCode"),
    read(response, "status"),
  );
  const statusText = firstString(
    read(err, "statusText"),
    read(response, "statusText"),
  );
  // Superagent sets the callback error's message to the reason phrase, which is
  // the only place a Fastly failure spells out "Unauthorized" or "Not Found".
  const reason = statusText ?? firstString(read(read(err, "error"), "message"));
  const message = firstString(read(err, "message"));
  const constructorName = firstString(read(read(err, "constructor"), "name"));

  if (message) {
    out.error = message;
  } else if (status !== undefined) {
    out.error = reason ? `HTTP ${status} ${reason}` : `HTTP ${status}`;
  } else if (reason) {
    out.error = reason;
  } else if (constructorName && constructorName !== "Object") {
    out.error = `${constructorName} (no message)`;
  } else {
    out.error = describeOpaque(err);
  }

  const cause = firstString(read(read(err, "cause"), "message"));
  if (cause && !out.error.includes(cause)) out.error = `${out.error}: ${cause}`;

  if (status !== undefined) out.status = status;
  if (statusText) out.statusText = statusText;
  const body = pickBody(err);
  if (body !== undefined) out.body = body;
  const hint = firstString(read(err, "hint"));
  if (hint) out.hint = hint;

  return out;
}

/**
 * The source line a stack frame points at, for the `line` field of a snippet error.
 * Arguments are decrypted before the code runs, so the line can hold a secret the model only saw encrypted, and the cut keeps tokens whole.
 */
function snippetLine(source, { number, column }) {
  const line = source.split("\n")[number - 1];
  if (line === undefined) return undefined;
  return { number, column, source: truncateOutsideSecrets(line, 200, "…") };
}

/**
 * Lets a snippet use `await` and `return`.
 * This moves its code down by one line, which `describeSnippetError` takes into account.
 */
export const wrapSnippet = (code) => `(async () => {\n${code}\n})()`;

/**
 * Describes what a snippet threw, with line numbers that match the code its author wrote.
 * Stack frames from the sandbox itself are left out.
 */
export function describeSnippetError(err, source) {
  const out = describeThrown(err);
  const stack = read(err, "stack");
  if (typeof stack !== "string") return out;

  const frameRe = /user-code:(\d+):(\d+)/;
  const lines = stack.split("\n");
  // QuickJS leaves out the message that V8 puts on the first line.
  if (/^\s*at /.test(lines[0])) {
    lines.unshift(`${firstString(read(err, "name")) ?? "Error"}: ${out.error}`);
  }
  const kept = [lines[0]];
  let firstUserFrame = null;

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(frameRe);
    if (m) {
      const rawLine = parseInt(m[1], 10);
      const col = parseInt(m[2], 10);
      const userLine = Math.max(1, rawLine - 1);
      kept.push(line.replace(frameRe, `user-code:${userLine}:${col}`));
      if (!firstUserFrame) firstUserFrame = { number: userLine, column: col };
      continue;
    }
    if (
      line.includes("/sandbox.js") ||
      line.includes("sandbox-facade") ||
      line.includes("evalmachine.<anonymous>") ||
      line.includes("node:internal") ||
      line.includes("node:vm") ||
      line.includes("native:") ||
      line.includes("(unknown)") ||
      /bunx-\d+/.test(line)
    ) {
      continue;
    }
    kept.push(line);
  }

  if (kept.length > 1) out.stack = kept.join("\n");

  const line = firstUserFrame && snippetLine(source, firstUserFrame);
  if (line) out.line = line;

  return out;
}
