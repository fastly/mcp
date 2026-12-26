// The part of superagent that the Fastly SDK needs.
// There are no uploads, since a remote server refuses the only method that has them.

import querystring from "node:querystring";
import { fetch, wholeBody } from "../web.js";

const isJson = (type) => /[/+]json($|[^-\w])/i.test(type ?? "");

function textOrBytes(bytes) {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    return bytes;
  }
}

class Response {
  constructor(answer, bytes, responseType) {
    this.status = answer.status;
    this.ok = answer.ok;
    this.headers = Object.fromEntries(answer.headers);
    if (responseType === "blob") {
      this.body = textOrBytes(bytes);
      return;
    }
    this.text = new TextDecoder().decode(bytes);
    if (responseType === "string") {
      this.body = this.text;
      return;
    }
    const type = this.get("content-type");
    this.body = isJson(type) && this.text ? JSON.parse(this.text) : {};
  }

  get(name) {
    return this.headers[name.toLowerCase()];
  }
}

class Request {
  header = {};
  #query = {};
  #body;
  #maxBytes;
  #responseType;

  constructor(method, url) {
    this.method = method;
    this.url = url;
  }

  use(plugin) {
    plugin(this);
    return this;
  }
  set(name, value) {
    if (typeof name === "object") Object.assign(this.header, name);
    else this.header[name] = value;
    return this;
  }
  query(values) {
    Object.assign(this.#query, values);
    return this;
  }
  type(type) {
    return this.set("Content-Type", type);
  }
  accept(type) {
    return this.set("Accept", type);
  }
  send(body) {
    this.#body = body;
    return this;
  }
  responseType(type) {
    this.#responseType = type;
    return this;
  }
  maxResponseSize(bytes) {
    this.#maxBytes = bytes;
    return this;
  }

  // `fetch` already takes care of these.
  buffer() {
    return this;
  }
  redirects() {
    return this;
  }
  timeout() {
    return this;
  }

  #serializedBody() {
    const body = this.#body;
    return typeof body === "string" ? body : JSON.stringify(body);
  }

  async #run() {
    const query = querystring.stringify(this.#query);
    const separator = this.url.includes("?") ? "&" : "?";
    const answer = await fetch(
      query ? `${this.url}${separator}${query}` : this.url,
      {
        method: this.method,
        headers: this.header,
        body: this.#serializedBody(),
        maxBytes: this.#maxBytes,
      },
    );
    const response = new Response(
      answer,
      wholeBody(answer),
      this.#responseType,
    );
    if (response.ok) return response;
    const message = answer.statusText || "Unsuccessful HTTP response";
    throw Object.assign(new Error(message), {
      status: response.status,
      response,
    });
  }

  end(callback) {
    this.#run().then(
      (response) => callback(null, response),
      (error) => callback(error, error.response),
    );
  }
}

const superagent = (method, url) => new Request(method, url);
// Only used for cookies, which this server never turns on.
superagent.agent = class {};

export default superagent;
