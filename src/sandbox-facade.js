export const REMOTE_FETCH_MESSAGE =
  "fetch is not available on a remote server. Use the Fastly API globals such as serviceApi instead.";

/**
 * Sets up what a snippet sees: the Fastly globals, and stand-ins for the usual web APIs.
 *
 * This is text because it has to run inside the sandbox.
 * It asks for anything from outside through `bridge(kind, payload)`, which only carries strings.
 */
export const FACADE_SOURCE = `
  (bridge, apiClasses, { isBun, rememberCallSite }) => {
    Object.setPrototypeOf(globalThis, null);
    Object.defineProperty(Error, "prepareStackTrace", {
      value: undefined,
      writable: false,
      configurable: false,
    });
    // In Bun, redefining a locked global throws an error object from outside the sandbox.
    if (!isBun) {
      Object.defineProperty(globalThis, "Error", {
        value: Error,
        writable: false,
        configurable: false,
      });
    }
    const allowedGlobals = new Set([
      "globalThis", "Infinity", "NaN", "undefined",
      "eval", "isFinite", "isNaN", "parseFloat", "parseInt",
      "decodeURI", "decodeURIComponent", "encodeURI", "encodeURIComponent",
      "escape", "unescape", "Object", "Function", "Boolean", "Symbol",
      "Error", "AggregateError", "EvalError", "RangeError", "ReferenceError",
      "SuppressedError", "SyntaxError", "TypeError", "URIError",
      "Number", "BigInt", "Math", "Date", "String", "RegExp", "Array",
      "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array",
      "Int32Array", "Uint32Array", "Float16Array", "Float32Array", "Float64Array",
      "BigInt64Array", "BigUint64Array", "Map", "Set", "WeakMap", "WeakSet",
      "ArrayBuffer", "SharedArrayBuffer", "DataView", "Atomics", "JSON",
      "Promise", "Proxy", "Reflect", "FinalizationRegistry", "WeakRef", "Iterator",
      "DisposableStack", "AsyncDisposableStack", "Intl",
    ]);
    for (const name of Reflect.ownKeys(globalThis)) {
      if (allowedGlobals.has(name)) continue;
      if (!Reflect.deleteProperty(globalThis, name) || Reflect.has(globalThis, name)) {
        throw new Error("Cannot remove unsupported sandbox global: " + String(name));
      }
    }

    let nextFetchId = 1;
    const invoke = async (kind, payload) => {
      // QuickJS no longer knows which line made the call once it has waited.
      const callSite = rememberCallSite ? new Error().stack : undefined;
      const reply = JSON.parse(await bridge(kind, JSON.stringify(payload)));
      if (reply.ok) return reply.value;
      const failure = reply.failure ?? {};
      const error = new Error(failure.error ?? "Unknown sandbox bridge failure");
      for (const field of ["status", "statusText", "body", "hint"]) {
        if (failure[field] !== undefined) error[field] = failure[field];
      }
      if (callSite) error.stack = callSite;
      throw error;
    };

    const makeApi = (apiClass) => new Proxy({}, {
      get(_target, method) {
        if (method === "then" || method === "constructor") return undefined;
        return async (...args) => invoke("api", { apiClass, method: String(method), args });
      },
    });

    const FastlyFacade = new Proxy({}, {
      get(_target, name) {
        if (typeof name !== "string" || !apiClasses.includes(name)) return undefined;
        return new Proxy(function () {}, {
          construct() { return makeApi(name); },
        });
      },
    });

    class HeadersFacade {
      #entries = new Map();
      constructor(init = []) {
        if (init && typeof init[Symbol.iterator] === "function") {
          for (const [name, value] of init) this.append(name, value);
        } else if (init && typeof init === "object") {
          for (const name of Object.keys(init)) this.set(name, init[name]);
        }
      }
      get(name) { return this.#entries.get(String(name).toLowerCase()) ?? null; }
      has(name) { return this.#entries.has(String(name).toLowerCase()); }
      set(name, value) { this.#entries.set(String(name).toLowerCase(), String(value)); }
      append(name, value) {
        const key = String(name).toLowerCase();
        const prev = this.#entries.get(key);
        this.#entries.set(key, prev === undefined ? String(value) : prev + ", " + String(value));
      }
      delete(name) { this.#entries.delete(String(name).toLowerCase()); }
      forEach(fn, thisArg) {
        for (const [name, value] of this.#entries) fn.call(thisArg, value, name, this);
      }
      keys() { return this.#entries.keys(); }
      values() { return this.#entries.values(); }
      entries() { return this.#entries.entries(); }
      [Symbol.iterator]() { return this.#entries[Symbol.iterator](); }
    }

    class ResponseFacade {
      constructor(body = "", init = {}) {
        this._body = body;
        this.headers = new HeadersFacade(init.headers);
        this.status = init.status ?? 200;
        this.ok = this.status >= 200 && this.status < 300;
        this.statusText = init.statusText ?? "";
        this.url = init.url ?? "";
      }
      async text() { return this._body; }
      async json() { return JSON.parse(this._body); }
    }

    const asByteView = (data, what) => {
      if (data instanceof ArrayBuffer) return new Uint8Array(data);
      if (ArrayBuffer.isView(data)) {
        return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      }
      throw new TypeError(what + " expects an ArrayBuffer or an ArrayBuffer view");
    };

    // Base64 is a lot shorter than a JSON array of numbers.
    const BASE64_ALPHABET =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const bytesToBase64 = (bytes) => {
      let out = "";
      for (let i = 0; i < bytes.length; i += 3) {
        const a = bytes[i];
        const b = bytes[i + 1];
        const c = bytes[i + 2];
        out += BASE64_ALPHABET[a >> 2];
        out += BASE64_ALPHABET[((a & 3) << 4) | ((b ?? 0) >> 4)];
        out += b === undefined ? "=" : BASE64_ALPHABET[((b & 15) << 2) | ((c ?? 0) >> 6)];
        out += c === undefined ? "=" : BASE64_ALPHABET[c & 63];
      }
      return out;
    };

    class TextEncoderFacade {
      encoding = "utf-8";
      encode(input = "") {
        const str = String(input);
        let size = 0;
        for (const ch of str) {
          let cp = ch.codePointAt(0);
          if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xfffd;
          size += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
        }
        const out = new Uint8Array(size);
        let i = 0;
        for (const ch of str) {
          let cp = ch.codePointAt(0);
          if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xfffd;
          if (cp < 0x80) {
            out[i++] = cp;
          } else if (cp < 0x800) {
            out[i++] = 0xc0 | (cp >> 6);
            out[i++] = 0x80 | (cp & 0x3f);
          } else if (cp < 0x10000) {
            out[i++] = 0xe0 | (cp >> 12);
            out[i++] = 0x80 | ((cp >> 6) & 0x3f);
            out[i++] = 0x80 | (cp & 0x3f);
          } else {
            out[i++] = 0xf0 | (cp >> 18);
            out[i++] = 0x80 | ((cp >> 12) & 0x3f);
            out[i++] = 0x80 | ((cp >> 6) & 0x3f);
            out[i++] = 0x80 | (cp & 0x3f);
          }
        }
        return out;
      }
    }

    const UTF8_LABELS = [
      "unicode-1-1-utf-8", "unicode11utf8", "unicode20utf8",
      "utf-8", "utf8", "x-unicode20utf8",
    ];

    class TextDecoderFacade {
      constructor(label = "utf-8", options = {}) {
        const normalized = String(label).trim().toLowerCase();
        if (!UTF8_LABELS.includes(normalized)) {
          throw new RangeError(
            "The sandbox TextDecoder only supports UTF-8; unsupported label " +
              JSON.stringify(String(label)),
          );
        }
        this.encoding = "utf-8";
        this.fatal = !!options.fatal;
        this.ignoreBOM = !!options.ignoreBOM;
      }
      #malformed() {
        if (this.fatal) {
          throw new TypeError("The encoded data was not valid UTF-8");
        }
        return "\\ufffd";
      }
      decode(input, options = {}) {
        if (options.stream) {
          throw new Error(
            "The sandbox TextDecoder does not support streaming decode",
          );
        }
        if (input === undefined) return "";
        const bytes = asByteView(input, "TextDecoder.decode");
        let out = "";
        let i =
          !this.ignoreBOM &&
          bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
            ? 3
            : 0;
        while (i < bytes.length) {
          const b = bytes[i];
          let cp;
          let extra;
          if (b < 0x80) {
            cp = b;
            extra = 0;
          } else if (b >= 0xc2 && b <= 0xdf) {
            cp = b & 0x1f;
            extra = 1;
          } else if (b >= 0xe0 && b <= 0xef) {
            cp = b & 0x0f;
            extra = 2;
          } else if (b >= 0xf0 && b <= 0xf4) {
            cp = b & 0x07;
            extra = 3;
          } else {
            out += this.#malformed();
            i++;
            continue;
          }
          // Some first bytes only allow a few values for the second one.
          const contOk = (j, c) => {
            if (c === undefined || c < 0x80 || c > 0xbf) return false;
            if (j === 1) {
              if (b === 0xe0) return c >= 0xa0;
              if (b === 0xed) return c <= 0x9f;
              if (b === 0xf0) return c >= 0x90;
              if (b === 0xf4) return c <= 0x8f;
            }
            return true;
          };
          let valid = 0;
          for (let j = 1; j <= extra; j++) {
            const c = bytes[i + j];
            if (!contOk(j, c)) break;
            valid++;
            cp = (cp << 6) | (c & 0x3f);
          }
          if (valid < extra) {
            // A bad sequence becomes a single replacement character, however long it is.
            out += this.#malformed();
            i += 1 + valid;
            continue;
          }
          out += String.fromCodePoint(cp);
          i += extra + 1;
        }
        return out;
      }
    }

    class DOMExceptionFacade extends Error {
      constructor(message, name = "Error") {
        super(message);
        this.name = name;
      }
    }

    const abortErrorOf = (signal) => signal.reason !== undefined
      ? signal.reason
      : new DOMExceptionFacade("The operation was aborted", "AbortError");

    // Like Node, addEventListener rejects bad options and removeEventListener accepts anything.
    const captureFlag = (options) => {
      if (options === undefined || options === null) return false;
      if (typeof options === "boolean") return options;
      if (typeof options === "object" || typeof options === "function") {
        return !!options.capture;
      }
      throw new TypeError('The "options" argument must be of type object');
    };
    const captureFlagLenient = (options) => {
      if (typeof options === "boolean") return options;
      if (options !== null && (typeof options === "object" || typeof options === "function")) {
        return !!options.capture;
      }
      return false;
    };
    const toEventType = (type) => {
      if (typeof type === "symbol") {
        throw new TypeError("Value is a Symbol and cannot be converted to a string.");
      }
      return String(type);
    };

    let isAbortSignal;
    class AbortSignalFacade {
      aborted = false;
      reason = undefined;
      #listeners = [];
      #removedDuringDispatch = null;
      #onabort = null;
      #onabortRegistered = false;
      // Setting onabort for the first time, even to null, decides when it runs among the other listeners.
      #onabortSlot = (event) => {
        const handler = this.#onabort;
        if (typeof handler === "function") handler.call(this, event);
      };
      // Unlike instanceof, a snippet can't fool this check.
      static {
        isAbortSignal = (value) =>
          typeof value === "object" && value !== null && #listeners in value;
      }
      get onabort() { return this.#onabort; }
      set onabort(handler) {
        if (!this.#onabortRegistered) {
          this.#onabortRegistered = true;
          this.#listeners.push({ listener: this.#onabortSlot, capture: false });
        }
        this.#onabort = handler;
      }
      addEventListener(type, listener, options) {
        // Same order as in Node.
        if (!isAbortSignal(this)) {
          throw new TypeError('Value of "this" must be of type EventTarget');
        }
        const capture = captureFlag(options);
        if (listener === null || listener === undefined) return;
        if (toEventType(type) !== "abort") return;
        const exists = this.#listeners.some(
          (entry) => entry.listener === listener && entry.capture === capture,
        );
        if (!exists) this.#listeners.push({ listener, capture });
      }
      removeEventListener(type, listener, options) {
        // Same order as in Node, which is different here.
        if (!isAbortSignal(this)) {
          throw new TypeError('Value of "this" must be of type EventTarget');
        }
        if (listener === null || listener === undefined) return;
        const eventType = toEventType(type);
        const capture = captureFlagLenient(options);
        if (eventType !== "abort") return;
        this.#listeners = this.#listeners.filter((entry) => {
          if (entry.listener !== listener || entry.capture !== capture) return true;
          this.#removedDuringDispatch?.add(entry);
          return false;
        });
      }
      throwIfAborted() {
        if (this.aborted) throw this.reason;
      }
      _abort(reason) {
        if (this.aborted) return;
        this.aborted = true;
        this.reason = reason !== undefined
          ? reason
          : new DOMExceptionFacade("This operation was aborted", "AbortError");
        const event = { type: "abort", target: this };
        // A listener can remove another one before its turn, but one that gets added now has to wait for the next event.
        this.#removedDuringDispatch = new Set();
        for (const entry of [...this.#listeners]) {
          if (this.#removedDuringDispatch.has(entry)) continue;
          const listener = entry.listener;
          try {
            if (typeof listener === "function") listener.call(this, event);
            else listener.handleEvent(event);
          } catch {}
        }
        this.#removedDuringDispatch = null;
      }
    }
    class AbortControllerFacade {
      signal = new AbortSignalFacade();
      abort(reason) { this.signal._abort(reason); }
    }

    globalThis.Fastly = FastlyFacade;
    for (const apiClass of apiClasses) globalThis[apiClass[0].toLowerCase() + apiClass.slice(1)] = makeApi(apiClass);
    globalThis.console = Object.fromEntries(["log", "info", "warn", "error", "debug"].map((level) => [
      level,
      (...args) => invoke("console", { level, text: args.map(String).join(" ") }),
    ]));
    globalThis.fetch = async (url, options = {}) => {
      const signal = options.signal;
      if (signal !== undefined && signal !== null && !isAbortSignal(signal)) {
        throw new TypeError(
          "The signal option must be an AbortSignal instance",
        );
      }
      if (signal?.aborted) {
        throw abortErrorOf(signal);
      }
      // Neither the signal nor a Headers object would survive JSON.
      const { signal: _dropped, ...bridged } = options;
      const h = bridged.headers;
      if (h && !Array.isArray(h) && typeof h[Symbol.iterator] === "function") {
        bridged.headers = Object.fromEntries(h);
      }
      // Binary bodies need a field of their own to go through JSON.
      let bodyBase64;
      const body = bridged.body;
      if (body !== null && typeof body === "object") {
        if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
          bodyBase64 = bytesToBase64(asByteView(body, "fetch body"));
          delete bridged.body;
        } else {
          throw new TypeError(
            "The sandbox fetch only supports string, ArrayBuffer or ArrayBuffer-view request bodies",
          );
        }
      }
      const fetchId = signal ? nextFetchId++ : undefined;
      const pending = invoke("fetch", { url: String(url), options: bridged, bodyBase64, fetchId });
      if (!signal) {
        const value = await pending;
        return new ResponseFacade(value.body, value);
      }
      // An abort also has to stop the real request, or a response that hangs would keep the sandbox alive.
      pending.catch(() => {});
      let onAbort;
      const aborted = new Promise((_resolve, reject) => {
        onAbort = () => {
          invoke("fetch-abort", { fetchId }).catch(() => {});
          reject(abortErrorOf(signal));
        };
        signal.addEventListener("abort", onAbort);
        // A getter in the options may have aborted since the first check.
        if (signal.aborted) onAbort();
      });
      try {
        const value = await Promise.race([pending, aborted]);
        return new ResponseFacade(value.body, value);
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    };
    globalThis.Headers = HeadersFacade;
    globalThis.Response = ResponseFacade;
    globalThis.Request = class RequestFacade {};
    globalThis.FormData = class FormDataFacade {};
    globalThis.Blob = class BlobFacade {};
    globalThis.File = class FileFacade {};
    globalThis.WebSocket = class WebSocketFacade {};
    globalThis.EventSource = class EventSourceFacade {};
    globalThis.URL = class URLFacade {};
    globalThis.URLSearchParams = class URLSearchParamsFacade {};
    globalThis.AbortController = AbortControllerFacade;
    globalThis.AbortSignal = AbortSignalFacade;
    globalThis.DOMException = DOMExceptionFacade;
    globalThis.ReadableStream = class ReadableStreamFacade {};
    globalThis.WritableStream = class WritableStreamFacade {};
    globalThis.TransformStream = class TransformStreamFacade {};
    globalThis.structuredClone = (value) => JSON.parse(JSON.stringify(value));
    globalThis.TextEncoder = TextEncoderFacade;
    globalThis.TextDecoder = TextDecoderFacade;
    globalThis.crypto = {
      subtle: {
        digest: async (algorithm, data) => Uint8Array.from(
          await invoke("digest", {
            algorithm,
            bytesBase64: bytesToBase64(asByteView(data, "crypto.subtle.digest")),
          }),
        ).buffer,
      },
    };

    const SandboxTypeError = TypeError;
    return () => { throw new SandboxTypeError("import() is not available"); };
  }
`;
