# Fastly MCP Server

An MCP server that connects AI assistants (such as Claude Desktop, Claude Code, Codex, Gemini CLI, Opencode, Qwen Code, Cline, and Swival) to the Fastly API.

With a Fastly API token, the MCP server can look up services, inspect TLS settings, check traffic and usage, manage domains, dictionaries, and ACLs, purge content, and make configuration changes when you ask it to.
If you give it an [Object Storage key](https://github.com/fastly/mcp/blob/HEAD/docs/clients.md#object-storage-keys), it can also manage your buckets and files.

This project is actively developed and has Tier 1 Fastly open-source support, as described in Fastly's [open-source documentation](https://www.fastly.com/documentation/developers/community/open-source/#understanding-topics-and-support-levels).
Questions and feedback are welcome on the [Fastly developer tools community forum](https://community.fastly.com/c/developer-tools/25).

## Tools

Rather than exposing one MCP tool per API endpoint, the server keeps the tool list small with three tools that cover the entire bundled Fastly API surface:

1. `search` finds API methods by keyword, method name, API class, or HTTP path.
2. `inspect` returns a method's parameters, return type, and example usage.
3. `execute` runs a short JavaScript snippet with the `Fastly` client already configured with your API token.

## Quick start

You need either [Bun](https://bun.sh/) or Node.js 24.12.0 or newer, plus a [Fastly API token](https://docs.fastly.com/en/guides/using-api-tokens).
Start with a read-only token for investigation and reporting, and grant write access only when you want the assistant to make changes.

Add the server to your MCP client configuration:

```json
{
  "mcpServers": {
    "fastly": {
      "command": "bunx",
      "args": ["-p", "@fastly/mcp", "fastly-mcp"],
      "env": {
        "FASTLY_API_TOKEN": "your-token-here"
      }
    }
  }
}
```

Use `npx` instead of `bunx` with Node.js, or add `--bun` before `-p` to run explicitly with Bun.
If `FASTLY_API_TOKEN` is already exported in your shell environment, most clients let you omit the `env` block.

See [Client setup](https://github.com/fastly/mcp/blob/HEAD/docs/clients.md) for instructions tailored to Codex, Claude Code, Claude Desktop, Gemini CLI, Opencode, Qwen Code, Cline, and Swival.

## Documentation

Browse the full documentation in [docs/](https://github.com/fastly/mcp/tree/HEAD/docs):

| Guide                                                                                  | What it covers                                                                               |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| [Client setup](https://github.com/fastly/mcp/blob/HEAD/docs/clients.md)                | Runtime options, API tokens, and per-client configuration                                    |
| [Using the server](https://github.com/fastly/mcp/blob/HEAD/docs/usage.md)              | Safe workflows, example prompts, NGWAF, insights, domains, Object Storage, and large results |
| [Secret encryption](https://github.com/fastly/mcp/blob/HEAD/docs/secret-encryption.md) | Encrypting recognized tokens in tool output with `--encrypt-secrets`                         |
| [Local HTTP transport](https://github.com/fastly/mcp/blob/HEAD/docs/http.md)           | Running over `--transport http`, Bearer auth, and CLI flags                                  |
| [Remote HTTP service](https://github.com/fastly/mcp/blob/HEAD/docs/remote-http.md)     | Multi-user `--remote-http` deployment with Docker, systemd, and nginx                        |
| [Fastly Compute](https://github.com/fastly/mcp/tree/HEAD/compute)                      | Serverless remote deployment on Fastly Compute                                               |
| [Troubleshooting](https://github.com/fastly/mcp/blob/HEAD/docs/troubleshooting.md)     | Auth errors, missing methods, result previews, and timeouts                                  |
| [Local development](https://github.com/fastly/mcp/blob/HEAD/docs/development.md)       | Running from source, tests, linting, and updating `sdk-docs/`                                |
| [Style guide](https://github.com/fastly/mcp/blob/HEAD/docs/style-guide.md)             | Coding conventions and Biome rules                                                           |

## Security

Please report security issues through Fastly's [security issue reporting process](https://www.fastly.com/security/report-security-issue).
See [SECURITY.md](https://github.com/fastly/mcp/blob/HEAD/SECURITY.md) for the trust boundary, remote hardening details, and reporting guidelines.

## License

MIT. See [LICENSE](https://github.com/fastly/mcp/blob/HEAD/LICENSE) for details.
