# Running over HTTP

By default, the server speaks MCP over stdio, which is what every desktop and CLI client expects.

To share one Fastly API token across trusted local clients, start the server in HTTP mode:

```sh
bunx -p @fastly/mcp fastly-mcp --transport http
```

That listens on `http://127.0.0.1:8231/mcp`.
It binds to loopback only by default, with no authentication.

Then configure your client with the server's URL:

```json
{
  "mcpServers": {
    "fastly": {
      "type": "streamable-http",
      "url": "http://127.0.0.1:8231/mcp"
    }
  }
}
```

The exact shape varies by client; check your client's documentation for the streamable-http entry format.

Nothing is kept between requests, so the server sits behind a load balancer without any sticky-session configuration.

## `Authorization: Bearer` on loopback

You can set `FASTLY_MCP_HTTP_AUTH_TOKEN` even on a loopback bind.
There is no security harm in doing so, and it makes the configuration portable to a non-loopback deployment later.

## Full flag list

Every HTTP and transport flag shows up in:

```sh
bunx -p @fastly/mcp fastly-mcp --help
```

## Serving multiple users remotely

Use `--remote-http` when each caller should supply their own Fastly API token instead of sharing one.
See the [remote HTTP deployment guide](remote-http.md) for Linux, Docker, and systemd deployments, or the [Fastly Compute guide](https://github.com/fastly/mcp/tree/HEAD/compute) to run it without a machine to manage.
