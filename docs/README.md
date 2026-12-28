# Documentation

Guides for installing, using, deploying, and contributing to the Fastly MCP server.

## Getting started

- [Client setup](clients.md): runtime requirements, API tokens, and configuration for Codex, Claude Code, Claude Desktop, Gemini CLI, Opencode, Qwen Code, Cline, and Swival.
- [Using the server](usage.md): safe workflows, example prompts, built-in read-only APIs, and large result handling.
- [Secret encryption](secret-encryption.md): encrypting recognized tokens in tool output with `--encrypt-secrets`.
- [Troubleshooting](troubleshooting.md): common authentication, discovery, preview, and timeout issues.

## Running over HTTP

- [Local HTTP transport](http.md): running the server over `--transport http` for trusted local clients.
- [Remote HTTP service](remote-http.md): connecting to or hosting a multi-user `--remote-http` deployment with Docker or systemd.
- [Fastly Compute](https://github.com/fastly/mcp/tree/HEAD/compute): deploying remote mode as a serverless Fastly Compute service.

## Security and development

- [Security](../SECURITY.md): execution trust boundary, remote hardening details, and reporting security issues.
- [Local development](development.md): running from source, running checks, and updating the bundled Fastly SDK docs.
- [Style guide](style-guide.md): coding conventions and linting rules.
