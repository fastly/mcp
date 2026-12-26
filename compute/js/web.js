// The web APIs that QuickJS doesn't have, limited to what the server and the MCP SDK need.

import { host } from "./host.js";

const define = (values) => {
  for (const [name, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, name, {
      value,
      writable: true,
      configurable: true,
    });
  }
};

const toBytes = (data) => {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  throw new TypeError("Expected an ArrayBuffer or an ArrayBuffer view");
};

class TextDecoder {
  constructor(label = "utf-8", { fatal = false, ignoreBOM = false } = {}) {
    if (!/^utf-?8$/i.test(label)) {
      throw new RangeError(`Unsupported text encoding: ${label}`);
    }
    this.fatal = fatal;
    this.ignoreBOM = ignoreBOM;
  }
  decode(data, { stream = false } = {}) {
    if (stream) throw new Error("Streaming decoding is not supported");
    if (data === undefined) return "";
    const text = host.decode(toBytes(data), this.fatal);
    return !this.ignoreBOM && text.startsWith("\ufeff") ? text.slice(1) : text;
  }
}

const timers = new Map();
let nextTimerId = 1;

function addTimer(callback, delay, repeat) {
  const id = nextTimerId++;
  const ms = Math.max(0, Number(delay) || 0);
  timers.set(id, {
    due: host.now() + ms,
    run: callback,
    // With an interval of zero, nothing else would ever run.
    every: repeat ? Math.max(1, ms) : undefined,
  });
  return id;
}

/** Runs the timers that are due, and returns the milliseconds left until the next one. */
export function runTimers() {
  const now = host.now();
  const due = [...timers]
    .filter(([, timer]) => timer.due <= now)
    .sort(([, a], [, b]) => a.due - b.due);
  for (const [id, timer] of due) {
    // An earlier timer may have cancelled this one.
    if (!timers.has(id)) continue;
    if (timer.every === undefined) timers.delete(id);
    else timer.due = now + timer.every;
    timer.run();
  }
  let next;
  for (const { due } of timers.values()) {
    if (next === undefined || due < next) next = due;
  }
  return next === undefined ? undefined : Math.max(0, next - host.now());
}

let abortSignal;

class AbortSignal {
  aborted = false;
  reason = undefined;
  #listeners = [];

  static {
    abortSignal = (signal, reason) => {
      if (signal.aborted) return;
      signal.aborted = true;
      signal.reason =
        reason ?? new DOMException("This operation was aborted", "AbortError");
      const event = { type: "abort", target: signal };
      const listeners = signal.#listeners;
      signal.#listeners = [];
      for (const listener of listeners) listener.call(signal, event);
    };
  }

  static any(signals) {
    const controller = new AbortController();
    for (const signal of signals) {
      if (signal.aborted) {
        controller.abort(signal.reason);
        break;
      }
      signal.addEventListener("abort", () => controller.abort(signal.reason));
    }
    return controller.signal;
  }

  static timeout(ms) {
    const controller = new AbortController();
    setTimeout(
      () =>
        controller.abort(
          new DOMException(
            "The operation was aborted due to timeout",
            "TimeoutError",
          ),
        ),
      ms,
    );
    return controller.signal;
  }

  throwIfAborted() {
    if (this.aborted) throw this.reason;
  }

  addEventListener(type, listener) {
    if (type === "abort" && !this.#listeners.includes(listener)) {
      this.#listeners.push(listener);
    }
  }

  removeEventListener(type, listener) {
    if (type !== "abort") return;
    this.#listeners = this.#listeners.filter((known) => known !== listener);
  }
}

class AbortController {
  signal = new AbortSignal();
  abort(reason) {
    abortSignal(this.signal, reason);
  }
}

class ReadableStream {
  #source;
  #chunks = [];
  #waiting = [];
  #state = "readable";
  #error;

  constructor(source = {}) {
    this.#source = source;
    source.start?.(this.#controller);
  }

  #controller = {
    enqueue: (chunk) => {
      if (this.#state !== "readable") throw new TypeError("Stream is closed");
      const reader = this.#waiting.shift();
      if (reader) reader.resolve({ done: false, value: chunk });
      else this.#chunks.push(chunk);
    },
    close: () => {
      if (this.#state !== "readable") throw new TypeError("Stream is closed");
      this.#finish();
    },
    error: (error) => {
      if (this.#state !== "readable") return;
      this.#state = "errored";
      this.#error = error;
      this.#chunks = [];
      for (const reader of this.#waiting.splice(0)) reader.reject(error);
    },
  };

  #finish() {
    this.#state = "closed";
    for (const reader of this.#waiting.splice(0)) {
      reader.resolve({ done: true, value: undefined });
    }
  }

  async #pull() {
    try {
      await this.#source.pull?.(this.#controller);
    } catch (error) {
      this.#controller.error(error);
    }
  }

  async #read() {
    if (this.#chunks.length > 0) {
      return { done: false, value: this.#chunks.shift() };
    }
    if (this.#state === "closed") return { done: true, value: undefined };
    if (this.#state === "errored") throw this.#error;
    const reader = Promise.withResolvers();
    this.#waiting.push(reader);
    this.#pull();
    return reader.promise;
  }

  async cancel(reason) {
    if (this.#state !== "readable") return;
    this.#chunks = [];
    this.#finish();
    await this.#source.cancel?.(reason);
  }

  getReader() {
    return {
      read: () => this.#read(),
      cancel: (reason) => this.cancel(reason),
    };
  }
}

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

class Headers {
  #values = new Map();

  constructor(init) {
    if (init === undefined || init === null) return;
    const pairs =
      typeof init[Symbol.iterator] === "function" ? init : Object.entries(init);
    for (const [name, value] of pairs) this.append(name, value);
  }

  #key(name) {
    const text = String(name);
    if (!HEADER_NAME.test(text)) {
      throw new TypeError(`Invalid header name: ${text}`);
    }
    return text.toLowerCase();
  }

  append(name, value) {
    const known = this.get(name);
    this.set(name, known === null ? value : `${known}, ${value}`);
  }
  set(name, value) {
    this.#values.set(
      this.#key(name),
      String(value).replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, ""),
    );
  }
  get(name) {
    return this.#values.get(this.#key(name)) ?? null;
  }
  has(name) {
    return this.#values.has(this.#key(name));
  }
  delete(name) {
    this.#values.delete(this.#key(name));
  }
  *entries() {
    yield* [...this.#values].sort(([a], [b]) => (a < b ? -1 : 1));
  }
  [Symbol.iterator]() {
    return this.entries();
  }
}

class Request {
  // The server gives the body to the MCP SDK separately.
  body = null;

  constructor(url, { method, headers, signal = new AbortSignal() }) {
    this.url = url;
    this.method = method;
    this.headers = new Headers(headers);
    this.signal = signal;
  }
  clone() {
    return new Request(this.url, this);
  }
}

class Response {
  #bytes = null;
  #stream = null;

  constructor(body, { status = 200, statusText = "", headers } = {}) {
    this.status = status;
    this.statusText = statusText;
    this.ok = status >= 200 && status < 300;
    this.headers = new Headers(headers);
    if (body === undefined || body === null) return;
    if (body instanceof ReadableStream) {
      this.#stream = body;
    } else if (typeof body === "string") {
      this.#bytes = new TextEncoder().encode(body);
      if (!this.headers.has("content-type")) {
        this.headers.set("content-type", "text/plain;charset=UTF-8");
      }
    } else {
      this.#bytes = toBytes(body);
    }
  }

  static json(value, init = {}) {
    const headers = new Headers(init.headers);
    if (!headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    return new Response(JSON.stringify(value), { ...init, headers });
  }

  /** The body when all of it is already in memory, or null. */
  static wholeBody(response) {
    return response.#stream ? null : (response.#bytes ?? new Uint8Array(0));
  }

  get body() {
    const bytes = this.#bytes;
    if (this.#stream === null && bytes !== null) {
      this.#stream = new ReadableStream({
        start(controller) {
          if (bytes.length > 0) controller.enqueue(bytes);
          controller.close();
        },
      });
    }
    return this.#stream;
  }
}

export const { wholeBody } = Response;

const URL_PARTS = [
  "href",
  "origin",
  "protocol",
  "hostname",
  "pathname",
  "hash",
];

class URL {
  constructor(url, base) {
    const parts = host.parseUrl(
      String(url),
      base === undefined ? undefined : String(base),
    );
    if (!parts) throw new TypeError(`Invalid URL: ${url}`);
    URL_PARTS.forEach((name, i) => {
      this[name] = parts[i];
    });
  }
  static canParse(url, base) {
    try {
      return Boolean(new URL(url, base));
    } catch {
      return false;
    }
  }
  toString() {
    return this.href;
  }
}

const ORIGINS = new Map([
  ["https://api.fastly.com", "fastly_api"],
  ["https://rt.fastly.com", "fastly_rt"],
]);
const requests = new Map();
let nextRequestId = 1;

/** The host takes and gives headers as one list, with each name before its value. */
export const flatten = (headers) => [...headers].flat();
export const unflatten = (flat) => {
  const out = new Headers();
  for (let i = 0; i < flat.length; i += 2) out.append(flat[i], flat[i + 1]);
  return out;
};

/**
 * Sends a request to the Fastly API, the only place this service can reach.
 * It doesn't follow redirects, and fails with ETOOLARGE when the response is longer than `maxBytes`.
 */
export async function fetch(
  url,
  { method = "GET", headers, body, signal, maxBytes = 8_000_000 } = {},
) {
  signal?.throwIfAborted();
  const { href, origin } = new URL(url);
  const backend = ORIGINS.get(origin);
  if (!backend) throw new TypeError("Only the Fastly API can be reached");
  const id = nextRequestId++;
  const answer = Promise.withResolvers();
  const bytes =
    typeof body === "string" ? new TextEncoder().encode(body) : body;
  host.send(
    id,
    backend,
    [method, href],
    flatten(new Headers(headers)),
    bytes ?? null,
    maxBytes,
  );
  requests.set(id, answer);
  const onAbort = () => {
    requests.delete(id);
    host.cancel(id);
    answer.reject(signal.reason);
  };
  signal?.addEventListener("abort", onAbort);
  try {
    return await answer.promise;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

function takeRequest(id) {
  const request = requests.get(id);
  requests.delete(id);
  return request;
}

export function onAnswer(id, status, statusText, headers, body) {
  const request = takeRequest(id);
  if (body) {
    request?.resolve(
      new Response(body, { status, statusText, headers: unflatten(headers) }),
    );
  } else {
    request?.reject(
      Object.assign(new Error("Maximum response size reached"), {
        code: "ETOOLARGE",
      }),
    );
  }
}

export function onFailure(id, message) {
  takeRequest(id)?.reject(
    new TypeError(`The Fastly API could not be reached: ${message}`),
  );
}

const randomUUID = () => {
  const bytes = host.random(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return bytes.toHex().replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
};

define({
  AbortController,
  AbortSignal,
  Headers,
  ReadableStream,
  Request,
  Response,
  TextDecoder,
  URL,
  fetch,
  console: Object.fromEntries(
    ["debug", "error", "info", "log", "warn"].map((level) => [
      level,
      (...args) => host.log(null, args.map(String).join(" ")),
    ]),
  ),
  crypto: { randomUUID },
  performance: { now: host.now },
  setTimeout: (callback, ms) => addTimer(callback, ms, false),
  setInterval: (callback, ms) => addTimer(callback, ms, true),
  clearTimeout: (id) => timers.delete(id),
  clearInterval: (id) => timers.delete(id),
});
