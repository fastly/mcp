// Tests compute/bin/main.wasm in an emulator, with a fake Fastly API.
// `bun run build:compute` has to run first.
// Set COMPUTE_EMULATOR to choose between fastlike and viceroy.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { SecretShield, shieldJson } from "../src/secrets.js";
import { startLocalServer, tempDir } from "./helpers.js";
import {
  callTool,
  modernRpc,
  rawRequest,
  readResult,
  rpc,
  TOKEN_A,
  TOKEN_B,
  UPSTREAM_SECRET,
  until,
} from "./remote-helpers.js";

const WASM = join(import.meta.dir, "../compute/bin/main.wasm");
const ORIGIN = "https://client.example";
const IDENTITIES = {
  [TOKEN_A]: { id: "tokenA", customer_id: "customerA" },
  [TOKEN_B]: { id: "tokenB", customer_id: "customerB" },
  "synthetic-token-expired": {
    id: "tokenE",
    customer_id: "customerE",
    expires_at: "2020-01-01T00:00:00Z",
  },
};

const wanted = process.env.COMPUTE_EMULATOR;
const emulator = (wanted ? [wanted] : ["fastlike", "viceroy"]).find((name) =>
  Bun.which(name),
);
const isFastlike = emulator && basename(emulator) === "fastlike";

async function freePort() {
  const { url, close } = await startLocalServer();
  await close();
  return new URL(url).port;
}

async function startFastlyApi() {
  const calls = [];
  const server = await startLocalServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const token = req.headers["fastly-key"];
    calls.push({ method: req.method, path: req.url, token, body });
    const reply = (status, value) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (token === "synthetic-token-slow") return;
    if (!IDENTITIES[token]) return reply(401, { msg: "bad credentials" });
    if (req.url === "/tokens/self") return reply(200, IDENTITIES[token]);
    if (req.url.includes("revoked")) return reply(401, { msg: "revoked" });
    if (req.url.includes("hang")) return;
    if (req.url.includes("stall")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.write("[");
      return;
    }
    if (req.url.includes("binary")) {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(Buffer.from([0xff, 0xfe, 0, 1, 2]));
      return;
    }
    if (req.url.includes("/keys/")) {
      res.writeHead(200, { "content-type": "text/plain", generation: "42" });
      res.end("caf\u00e9");
      return;
    }
    const [, megabytes] = /size-(\d+)/.exec(req.url) ?? [];
    if (megabytes) return reply(200, { comment: "x".repeat(megabytes * 1e6) });
    if (req.url.includes("deny")) return reply(403, { msg: "synthetic 403" });
    if (req.url.startsWith("/service/")) {
      return reply(200, {
        id: "service-1",
        comment: `token: ${UPSTREAM_SECRET}`,
        created_at: "2020-01-02T03:04:05-03:30",
      });
    }
    reply(200, [{ id: "service-1", name: "synthetic", method: req.method }]);
  });
  return { ...server, calls };
}

async function startEmulator(apiUrl, { config = {}, secrets } = {}) {
  const dir = tempDir("compute");
  const port = await freePort();
  const address = `127.0.0.1:${port}`;
  const file = (name, content) => {
    const path = join(dir, name);
    writeFileSync(path, content);
    return path;
  };

  let args;
  if (isFastlike) {
    const { host } = new URL(apiUrl);
    args = [
      ...["-bind", address],
      ...["-backend", `fastly_api=${host}`],
      ...["-backend", `fastly_rt=${host}`],
      ...[
        "-config-store",
        `fastly_mcp=${file("config.json", JSON.stringify(config))}`,
      ],
    ];
    if (secrets) {
      const path = file("secrets.json", JSON.stringify(secrets));
      args.push("-secret-store", `fastly_mcp=${path}`);
    }
    args.push(WASM);
  } else {
    const lines = [
      "manifest_version = 3",
      'name = "test"',
      'language = "other"',
      "[local_server.backends.fastly_api]",
      `url = "${apiUrl}"`,
      "[local_server.backends.fastly_rt]",
      `url = "${apiUrl}"`,
      "[local_server.config_stores.fastly_mcp]",
      'format = "inline-toml"',
      "[local_server.config_stores.fastly_mcp.contents]",
      ...Object.entries(config).map(
        ([key, value]) => `${key} = ${JSON.stringify(value)}`,
      ),
    ];
    if (secrets) {
      lines.push("[local_server.secret_stores]", "fastly_mcp = [");
      for (const [key, data] of Object.entries(secrets)) {
        lines.push(`{ key = "${key}", data = ${JSON.stringify(data)} },`);
      }
      lines.push("]");
    }
    const manifest = file("fastly.toml", lines.join("\n"));
    args = ["serve", "-C", manifest, "--addr", address, WASM];
  }

  const child = spawn(emulator, args, { cwd: dir });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => {
      output += chunk;
    });
  }
  const base = `http://${address}`;
  try {
    await until(async () => {
      if (child.exitCode !== null) throw new Error(output);
      const res = await fetch(`${base}/healthz`).catch(() => undefined);
      return res?.ok;
    }, 60_000);
  } catch (error) {
    child.kill();
    throw new Error(`${emulator} did not start: ${error.message}\n${output}`);
  }
  return {
    url: `${base}/mcp`,
    base,
    output: () => output,
    async close() {
      child.kill("SIGKILL");
      await once(child, "exit");
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe.skipIf(!emulator || !existsSync(WASM))(
  `Compute (${emulator && basename(emulator)})`,
  () => {
    let api;
    let server;

    beforeAll(async () => {
      api = await startFastlyApi();
      server = await startEmulator(api.url, {
        config: { allowed_origins: ORIGIN },
      });
    }, 90_000);

    afterAll(async () => {
      await server?.close();
      await api?.close();
    });

    const listTools = (token, url = server.url) =>
      modernRpc(url, token, { method: "tools/list" });
    const call = (name, args, token = TOKEN_A) =>
      callTool(server.url, token, name, args);
    const execute = async (code, token) =>
      (await call("execute", { code }, token)).parsed;
    const getService = (id) =>
      `await serviceApi.getServiceDetail({ service_id: '${id}' })`;

    describe("requests", () => {
      test("serves every tool, to new and old clients", async () => {
        const res = await listTools(TOKEN_A);
        expect(res.status).toBe(200);
        expect(res.headers.get("cache-control")).toContain("no-store");
        expect(res.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
        const { tools } = (await readResult(res)).result;
        expect(tools.map(({ name }) => name).sort()).toEqual([
          "execute",
          "inspect",
          "search",
        ]);

        const protocolVersion = "2025-06-18";
        const old = await rpc(
          server.url,
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion,
              capabilities: {},
              clientInfo: { name: "old", version: "1" },
            },
          },
          { "Fastly-Key": TOKEN_A },
        );
        expect((await readResult(old)).result).toMatchObject({
          protocolVersion,
        });

        const found = await call("search", { query: "list services" });
        expect(found.parsed.ok).toBe(true);
        expect(found.text).toContain("listServices");
        const { parsed } = await call("inspect", {
          apiClass: "ServiceApi",
          method: "listServices",
        });
        expect(parsed.ok).toBe(true);
      });

      test("refuses keys that are missing, repeated or not valid", async () => {
        const statusOf = async (token) => (await listTools(token)).status;
        expect(await statusOf(undefined)).toBe(401);
        expect(await statusOf("synthetic-token-unknown")).toBe(401);
        expect(await statusOf("synthetic-token-expired")).toBe(401);
        const twice = [`Fastly-Key: ${TOKEN_A}`, `Fastly-Key: ${TOKEN_B}`];
        expect(await rawRequest(server.url, twice)).toBe(400);
        expect(await statusOf("synthetic-token-slow")).toBe(503);
      }, 15_000);

      test("refuses other origins, other paths and bad bodies", async () => {
        const preflight = (origin) =>
          fetch(server.url, { method: "OPTIONS", headers: { Origin: origin } });
        const allowed = await preflight(ORIGIN);
        expect(allowed.status).toBe(204);
        expect(allowed.headers.get("access-control-allow-origin")).toBe(ORIGIN);
        expect((await preflight("https://evil.example")).status).toBe(403);

        const post = async (url, body) => {
          const headers = { "Fastly-Key": TOKEN_A };
          return (await fetch(url, { method: "POST", headers, body })).status;
        };
        expect(await post(`${server.base}/other`, "{}")).toBe(404);
        expect(await post(server.url, "{")).toBe(400);
        expect(await post(server.url, " ".repeat(5 * 1024 * 1024))).toBe(413);
      });

      test("asks for the server's password when there is one", async () => {
        const guarded = await startEmulator(api.url, {
          secrets: { auth_token: "synthetic-password\n" },
        });
        const statusWith = async (headers) => {
          const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
          const all = { "Fastly-Key": TOKEN_A, ...headers };
          return (await rpc(guarded.url, ping, all)).status;
        };
        try {
          expect(await statusWith({})).toBe(401);
          expect(await statusWith({ Authorization: "Bearer nope" })).toBe(401);
          const Authorization = "Bearer synthetic-password";
          expect(await statusWith({ Authorization })).toBe(200);
        } finally {
          await guarded.close();
        }
      }, 90_000);

      test("remembers a valid token until Fastly refuses it", async () => {
        const run = (id) => execute(`return ${getService(id)}`, TOKEN_B);
        const lookups = () =>
          api.calls.filter(
            ({ token, path }) => token === TOKEN_B && path === "/tokens/self",
          ).length;
        await run("abc");
        await run("abc");
        expect(lookups()).toBe(1);
        const refused = await run("revoked");
        expect(refused.status).toBe(401);
        expect(refused.hint).toContain("Fastly-Key");
        await run("abc");
        expect(lookups()).toBe(2);
      });

      // Viceroy doesn't count anything.
      test.skipIf(!isFastlike)(
        "limits bad tokens per address",
        async () => {
          const own = await startEmulator(api.url);
          try {
            let res = await listTools("synthetic-token-bad", own.url);
            expect(res.status).toBe(401);
            for (let i = 0; i < 80 && res.status !== 429; i++) {
              res = await listTools(`synthetic-token-bad-${i}`, own.url);
            }
            expect(res.status).toBe(429);
            expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
          } finally {
            await own.close();
          }
        },
        90_000,
      );

      test("logs requests without their token", async () => {
        await listTools(TOKEN_A);
        await until(() => server.output().includes('"tokenId":"tokenA"'));
        expect(server.output()).toContain('"mcp_request"');
        expect(server.output()).not.toContain(TOKEN_A);
      });
    });

    describe("execute", () => {
      test("returns values like the native build, and console output", async () => {
        const out = await execute(
          `console.log("hi", 1);
          const fake = Object.create(Date.prototype);
          return ["\ud800", new Date(0), Object.setPrototypeOf(new Date(0), null), fake, /a/g,
            new Map([[1, { a: 2 }]]), new Set([3]), new ArrayBuffer(4), new Uint8Array(5),
            new DataView(new ArrayBuffer(6)), new TypeError("no"), 10n, undefined, NaN]`,
        );
        expect(out.console).toEqual([{ level: "log", text: "hi 1" }]);
        expect(out.result).toEqual([
          "\ufffd",
          "1970-01-01T00:00:00.000Z",
          "1970-01-01T00:00:00.000Z",
          {},
          "/a/g",
          { _type: "Map", entries: [[1, { a: 2 }]] },
          { _type: "Set", values: [3] },
          "[ArrayBuffer: 4 bytes]",
          "[Uint8Array: 5 bytes]",
          "[DataView: 6 bytes]",
          { name: "TypeError", message: "no" },
          "10n",
          null,
          "NaN",
        ]);
      });

      test("hashes data like Node", async () => {
        const { result } = await execute(
          `const hashes = [];
          for (const name of ["SHA-1", "sha-256", "SHA-384", "SHA-512"]) {
            for (const size of [0, 55, 56, 111, 112, 1000]) {
              const hash = await crypto.subtle.digest({ name }, new Uint8Array(size).fill(7));
              hashes.push(new Uint8Array(hash).toHex());
            }
          }
          return hashes;`,
        );
        const expected = ["sha1", "sha256", "sha384", "sha512"].flatMap(
          (name) =>
            [0, 55, 56, 111, 112, 1000].map((size) =>
              createHash(name).update(Buffer.alloc(size, 7)).digest("hex"),
            ),
        );
        expect(result).toEqual(expected);
      });

      test("sends the caller's token, queries and forms to Fastly", async () => {
        // The first answer never ends, which must not block the others.
        const { result } = await execute(
          `serviceApi.getServiceDetail({ service_id: 'stall' }).catch(() => {});
          await backendApi.createBackend({ service_id: 'abc', version_id: 1, name: 'a b', address: 'example.com' });
          return await serviceApi.listServices({ page: 2, sort: 'a&b' });`,
        );
        expect(result[0].id).toBe("service-1");
        const [create, list] = api.calls.slice(-2);
        expect(create).toMatchObject({ method: "POST", token: TOKEN_A });
        expect(Object.fromEntries(new URLSearchParams(create.body))).toEqual({
          name: "a b",
          address: "example.com",
        });
        const { searchParams } = new URL(list.path, api.url);
        expect(searchParams.get("page")).toBe("2");
        expect(searchParams.get("sort")).toBe("a&b");
      });

      test("encrypts secrets, and gives the real ones back to Fastly", async () => {
        const secret = `token: ${UPSTREAM_SECRET}`;
        const encrypted = SecretShield.forCaller(TOKEN_A).encrypt(secret);
        const { result } = await execute(`return ${getService("abc")}`);
        expect(result.comment).toBe(encrypted);
        expect(result.created_at).toBe("2020-01-02T06:34:05.000Z");
        await execute(
          `await serviceApi.updateService({ service_id: 'abc', comment: '${encrypted}' })`,
        );
        const form = new URLSearchParams(api.calls.at(-1).body);
        expect(form.get("comment")).toBe(secret);
      });

      test("finds the same secrets as the native build", async () => {
        const secrets = [
          UPSTREAM_SECRET,
          "AKIAIOSFODNN7EXAMPLE",
          "SK0123456789abcdef0123456789abcdef",
          `SG.${"aB3_".repeat(6).slice(0, 22)}.${"xY9-".repeat(11).slice(0, 43)}`,
          "xoxb-1234567890-1234567890-AbCdEfGhIjKl",
          "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
          "aZ3-kP9_qW7xL2mN8vB4cR6tY1uI5oE0",
          "not-a-secret-but-long-enough-to-be-looked-at-closely",
        ];
        const glue = ["", "\ud800", ...' -_./"=:\u00e9\u{1f600}\nx'];
        const texts = secrets.flatMap((secret, i) =>
          glue.flatMap((before) =>
            glue.map(
              (after) =>
                `\u20ac ${before}${secret}${after}${secrets[(i + 1) % secrets.length]}${before}`,
            ),
          ),
        );
        // There is a limit on how much a single call can encrypt.
        for (let i = 0; i < texts.length; i += 60) {
          const group = texts.slice(i, i + 60);
          const { result } = await execute(`return ${JSON.stringify(group)}`);
          expect(result).toEqual(
            shieldJson(group, SecretShield.forCaller(TOKEN_A)),
          );
        }
      }, 60_000);

      test("handles large answers, and refuses those over the limit", async () => {
        const sizeOf = (megabytes) =>
          execute(`return (${getService(`size-${megabytes}`)}).comment.length`);
        expect((await sizeOf(3)).result).toBe(3e6);
        expect((await sizeOf(5)).error).toContain("more than the");
        const cut = await call("execute", {
          code: `return ${getService("size-3")}`,
        });
        expect(cut.text.length).toBeLessThan(150_000);
      });

      test("returns text and files as they are", async () => {
        const get = async (method, key) =>
          (
            await execute(
              `return await kvStoreItemApi.${method}({ store_id: 's', key: '${key}' })`,
            )
          ).result;
        expect(await get("kvStoreGetItem", "text")).toBe("caf\u00e9");
        expect(await get("kvStoreGetItem", "binary")).toContain("5 bytes");
        const { response } = await get("kvStoreGetItemWithHttpInfo", "text");
        expect(response.headers.generation).toBe("42");
        const errors = await execute(
          "return await loggingEndpointErrorsApi.getLogEndpointErrors({ service_id: 's' })",
        );
        expect(errors.result).toStartWith('[{"id":"service-1"');
      });

      test("explains errors, and says where they come from", async () => {
        const errorOf = async (code) => (await execute(code)).error;
        const denied = await execute(
          `const a = 1;\n${getService("abc")};\nreturn ${getService("deny")};`,
        );
        expect(denied).toMatchObject({ status: 403, line: { number: 3 } });

        const thrown = await execute("const a = 1;\nnull.x;");
        expect(thrown.error).toContain("x");
        expect(thrown.line).toMatchObject({ number: 2, source: "null.x;" });
        expect(thrown.stack).toContain("user-code:2:");

        const noFetch = await execute("\nawait fetch('https://x.example')");
        expect(noFetch.error).toContain("fetch is not available");
        expect(noFetch.line.number).toBe(2);

        const longLine = await execute(`null.x; // ${"long ".repeat(100)}`);
        expect(longLine.line.source).toStartWith("null.x; // long");
        expect(await errorOf("return (")).toBeString();
        expect(
          await errorOf("throw { get message() { throw 1 } }"),
        ).not.toContain("never finished");
        const big = "'a'.repeat(9e6)";
        expect(await errorOf(`console.log(${big})`)).toStartWith(
          "Output too large",
        );
        const upload = await execute(
          `\nawait serviceApi.createService({ comment: ${big} })`,
        );
        expect(upload.error).toContain("Send less data");
        expect(upload.line.number).toBe(2);
      });

      test("creates Object Storage keys, but refuses buckets", async () => {
        await execute(
          "return await objectStorageAccessKeysApi.createAccessKey({ description: 'x', permission: 'read-only-admin' });",
        );
        expect(api.calls.at(-1)).toMatchObject({
          method: "POST",
          body: '{"description":"x","permission":"read-only-admin"}',
        });
        const { error } = await execute(
          "return await objectStorageApi.listBuckets({ region: 'us-east-1' });",
        );
        expect(error).toContain("is unavailable here");
      });

      test("gives every snippet a clean sandbox", async () => {
        const code = `const seen = [typeof host, typeof hooks, typeof classOf, typeof process, typeof require, typeof std, typeof os, typeof leak, typeof [].leak];
          globalThis.leak = Array.prototype.leak = 1;
          return { seen, random: Math.random() }`;
        const { result: first } = await execute(code);
        const { result: second } = await execute(code);
        expect(new Set([...first.seen, ...second.seen])).toEqual(
          new Set(["undefined"]),
        );
        expect(first.random).not.toBe(second.random);
      });

      test("stops code that never ends or uses too much", async () => {
        const cases = {
          "const f = () => f() + 1; return f()": "call stack",
          "const a = []; for (;;) a.push(new Array(1e5).fill(a.length))":
            "memory",
          "await new Promise(() => {})": "never finished",
          "for (;;);": "30",
          [getService("hang")]: "30",
        };
        const outputs = await Promise.all(
          Object.keys(cases).map((code) => execute(code)),
        );
        Object.values(cases).forEach((reason, i) => {
          expect(outputs[i].error).toContain(reason);
        });
      }, 60_000);
    });
  },
);
