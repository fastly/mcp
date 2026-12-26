# Fastly MCP on Fastly Compute

This is the remote mode of the server, as a WebAssembly module for [Fastly Compute](https://www.fastly.com/products/edge-compute).

It has the same tools as `--remote-http` and takes the same `Fastly-Key` header, but there is no machine to look after.

## Deploy it

You only need the [Fastly CLI](https://www.fastly.com/documentation/reference/tools/cli/).
Every release comes with a package that is ready to use:

```sh
curl -LO https://github.com/fastly/mcp/releases/latest/download/fastly-mcp-compute.tar.gz
fastly compute deploy --package fastly-mcp-compute.tar.gz
```

This creates a service, with the two backends it needs.
Keep their names, `fastly_api` and `fastly_rt`.

Then give people the `https://` address of the service, with `/mcp` at the end, and [show them how to connect](../REMOTE-HTTP.md#connect-your-client).
Don't use plain HTTP, since anyone on the way could read the tokens.

To update the server, download the new package and add the ID of your service:

```sh
fastly compute deploy --package fastly-mcp-compute.tar.gz --service-id YOUR_SERVICE_ID
```

A new version can take a minute to be live everywhere.

## Settings

They are all optional.

Settings are kept in a secret store and a config store, which have to be linked to the service under the name `fastly_mcp`.

| Store        | Key                  | What it does                                                                                              |
| ------------ | -------------------- | --------------------------------------------------------------------------------------------------------- |
| Secret store | `auth_token`         | A password for the server. Clients send it as `Authorization: Bearer ...`, along with their `Fastly-Key`. |
| Config store | `allowed_origins`    | Web pages that can use the server, separated by commas, like `https://app.example.com`.                   |
| Config store | `audit_log_endpoint` | Name of the log endpoint for the request log. Without it, use `fastly log-tail` to see the log.           |

For example, this sets a password:

```sh
fastly secret-store create --name fastly_mcp
fastly secret-store-entry create --store-id STORE_ID --name auth_token
fastly service resource-link create --resource-id STORE_ID --name fastly_mcp \
  --service-id YOUR_SERVICE_ID --version latest --autoclone
fastly service version activate --service-id YOUR_SERVICE_ID --version latest
```

Check that a request without the password gets a 401.
If the store is missing or has another name, there is no password, and anyone with a valid Fastly token can use the server.

## Rate limits

The server limits requests and bad tokens per client address with [Edge Rate Limiting](https://docs.fastly.com/products/edge-rate-limiting), if your account has it.

Otherwise there are no limits, and the request log says `"rateLimiting":"unavailable"`.

Each Fastly location counts on its own, and IPv6 addresses from the same /64 network count as one.

## Build it yourself

You need Bun, Rust (with `rustup`) and [Wasmtime](https://wasmtime.dev) 52 or newer.
From the top of the repository:

```sh
bun install --frozen-lockfile
bun run build:compute
```

This makes `compute/bin/main.wasm`, and the package in `compute/pkg/fastly-mcp-compute.tar.gz`.

To try it on your machine, with the real Fastly API, run `fastly compute serve` in this directory.
The server is then at `http://127.0.0.1:7676/mcp`.

The tests use a fake API and don't need a token.
They run in [Fastlike](https://github.com/avidal/fastlike) 0.5.11 or [Viceroy](https://github.com/fastly/Viceroy) 0.23, or newer versions, and you can set `COMPUTE_EMULATOR` to choose one:

```sh
bun test ./test/compute.test.js
```
