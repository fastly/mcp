#!/usr/bin/env bun
// Builds bin/main.wasm, and a package that `fastly compute deploy` can take.

import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { buildApiIndex } from "../src/api-index.js";
import { API_CLASSES, assertNoSdkCollisions } from "../src/fastly-bridge.js";
import { projectRemoteIndex } from "../src/method-policy.js";

const here = import.meta.dirname;
const TARGET = "wasm32-wasip1";
const HOST_WASM = join(
  here,
  "target",
  TARGET,
  "release/fastly-mcp-compute.wasm",
);
const OUTPUT = join(here, "bin/main.wasm");
const PACKAGE = "pkg/fastly-mcp-compute.tar.gz";

// These modules need Node, or are too slow in QuickJS.
const REPLACEMENTS = {
  "node:crypto": "js/shims/node-crypto.js",
  "node:util": "js/shims/node-util.js",
  "fast-cipher/tokens": "js/shims/fast-cipher-tokens.js",
  "#primitives": "js/shims/fast-cipher-core.js",
  superagent: "js/shims/superagent.js",
};

function run(command, args, options = {}) {
  const { status, error, stdout } = spawnSync(command, args, {
    cwd: here,
    stdio: "inherit",
    ...options,
  });
  if (error?.code === "ENOENT") {
    throw new Error(`${command} is not installed. See compute/README.md.`);
  }
  if (error) throw error;
  if (status !== 0) throw new Error(`${command} exited with code ${status}`);
  return stdout;
}

// Every file of the SDK has a copy of these Babel helpers.
// Sharing them makes the module a lot smaller.
const SDK_FILES = /fastly\/dist\/(api|model)\/\w+\.js$/;
const BABEL_HELPERS = "compute:babel-helpers";

function babelHelpers() {
  const sample = readFileSync(
    join(here, "../node_modules/fastly/dist/model/Backend.js"),
    "utf8",
  );
  return new Map(
    [...sample.matchAll(/^function (_\w+)\(.*\}/gm)].map(([text, name]) => [
      name,
      text,
    ]),
  );
}

const helpers = babelHelpers();
const helperNames = [...helpers.keys()].join(", ");

function shareHelpers(source) {
  let out = source;
  for (const text of helpers.values()) out = out.replace(text, "");
  return `var { ${helperNames} } = require("${BABEL_HELPERS}");\n${out}`;
}

async function bundle(entry, data) {
  const { outputs } = await Bun.build({
    entrypoints: [join(here, entry)],
    format: "esm",
    target: "browser",
    conditions: ["workerd"],
    // Every caller has their own token.
    define: { "process.env.FASTLY_API_TOKEN": "undefined" },
    // Keep the class names, which end up in error messages.
    minify: { whitespace: true, syntax: true, identifiers: false },
    plugins: [
      {
        name: "compute",
        setup(build) {
          build.onResolve({ filter: /./ }, ({ path }) => {
            if (Object.hasOwn(data, path)) return { path, namespace: "data" };
            if (path === BABEL_HELPERS) return { path, namespace: "helpers" };
            const replacement = REPLACEMENTS[path];
            return replacement && { path: join(here, replacement) };
          });
          build.onLoad({ filter: /./, namespace: "data" }, ({ path }) => ({
            contents: JSON.stringify(data[path]),
            loader: "json",
          }));
          build.onLoad({ filter: /./, namespace: "helpers" }, () => ({
            contents: `${[...helpers.values()].join("\n")}\nmodule.exports = { ${helperNames} };`,
          }));
          build.onLoad({ filter: SDK_FILES }, ({ path }) => ({
            contents: shareHelpers(readFileSync(path, "utf8")),
          }));
        },
      },
    ],
  });
  return outputs[0].text();
}

assertNoSdkCollisions();
const [sandbox, server] = await Promise.all([
  bundle("js/sandbox.js", { "compute:api-classes": API_CLASSES }),
  bundle("js/main.js", {
    "compute:api-classes": API_CLASSES,
    "compute:api-index": projectRemoteIndex(await buildApiIndex()),
  }),
]);

run("cargo", [
  "build",
  "--release",
  "--locked",
  ...["--target", TARGET],
  // Someone may have set CARGO_TARGET_DIR to another place.
  ...["--target-dir", "target"],
]);

// Fastly's own functions don't exist at build time, so make the build fail if something calls them.
const UNLINKED = ["-W", "unknown-imports-trap"];

const compile = (source) =>
  run("wasmtime", ["run", ...UNLINKED, "--invoke", "compile", HOST_WASM], {
    input: source,
    stdio: ["pipe", "pipe", "inherit"],
    maxBuffer: 256 * 1024 * 1024,
  });

const [sandboxCode, serverCode] = [sandbox, server].map(compile);
const sandboxLength = Buffer.alloc(4);
sandboxLength.writeUInt32LE(sandboxCode.length);
mkdirSync(join(here, "bin"), { recursive: true });
run("wasmtime", ["wizer", "-S", "cli", ...UNLINKED, "-o", OUTPUT, HOST_WASM], {
  input: Buffer.concat([sandboxLength, sandboxCode, serverCode]),
  stdio: ["pipe", "inherit", "inherit"],
});

const staging = join(here, "pkg/fastly-mcp");
for (const file of ["fastly.toml", "bin/main.wasm"]) {
  cpSync(join(here, file), join(staging, file));
}
run("tar", ["-czf", PACKAGE, "-C", "pkg", "fastly-mcp"], {
  // Without this, macOS adds files that the Fastly CLI doesn't expect.
  env: { ...process.env, COPYFILE_DISABLE: "1" },
});
rmSync(staging, { recursive: true });

const megabytes = (bytes) => (bytes / 1024 / 1024).toFixed(1);
const sizeOf = (file) => megabytes(statSync(join(here, file)).size);
console.log(
  `compute/bin/main.wasm: ${sizeOf("bin/main.wasm")} MB, compute/${PACKAGE}: ${sizeOf(PACKAGE)} MB`,
);
