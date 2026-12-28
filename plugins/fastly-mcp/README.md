# Fastly MCP plugin

This plugin connects your assistant to the Fastly API through an MCP server running on your computer.
It provides three tools: `search` finds API methods, `inspect` explains a method's parameters, and `execute` runs a short JavaScript snippet with the Fastly client already configured.

Install either [Bun](https://bun.sh/) or Node.js 24.12.0 or newer; you do not need both to run the server.
Node.js is recommended for remote mode, not required for this local plugin.
The bundled launch configuration downloads the pinned `@fastly/mcp@2.5.1` package through `bunx`.
For a Bun-only setup, add `--bun` before `-p` in the MCP launch arguments.
For a Node.js-only setup, change the MCP launch command to `npx` and keep the bundled arguments.
Make sure your chosen launcher is available to your MCP client.
An initial download and Fastly API calls require network access.

## Connect your account

Create a [Fastly API token](https://www.fastly.com/documentation/reference/api/auth-tokens/) with the permissions needed for your work.
A read-only token is a good starting point for investigation and reporting.

Configure `FASTLY_API_TOKEN` in your client's local credential settings or in the environment that starts the client.
To work with Object Storage buckets, also set `FASTLY_OBJECT_STORAGE_ACCESS_KEY` and `FASTLY_OBJECT_STORAGE_SECRET_KEY`.
Codex passes these three variables to the server.
The plugin does not contain a token or run a credential prompt.
Keep your token and keys out of chat, the plugin files, and version control.

Install this directory in a client that supports local Agent Plugins and stdio MCP servers.
For Codex, the repository includes an opt-in `fastly-local` marketplace at `.agents/plugins/marketplace.json`.
Select `fastly-mcp` from that marketplace in your client's plugin installation flow.

With Codex CLI, run these commands from the repository root:

```sh
codex plugin marketplace add "$PWD"
codex plugin add fastly-mcp@fastly-local
```

Restart Codex from an environment where `FASTLY_API_TOKEN` is set.
The local installation and credential forwarding were verified with Codex 0.179.0.

The server starts with stdio transport and secret encryption enabled.
Recognized secrets in tool output are replaced with encrypted values that the server can reuse in later calls.
Encryption does not reduce the permissions of your Fastly token.

## Try it

Ask your assistant to list your Fastly services without making changes.
It can find `ServiceApi.listServices` with `search` and execute:

```javascript
return await serviceApi.listServices();
```

For a configuration change, name the service and version, ask to see the planned method and arguments, and approve the call before execution.
A write-capable token can modify production resources.
The server runs code supplied by your assistant, so use it with a trusted local client.

Large results may be saved as JSON files on your computer.
The tool response includes the path and a preview when that happens.
Clients that cannot read local files should request fewer fields or smaller pages.

Report bugs through the [repository issue tracker](https://github.com/fastly/mcp/issues).
Fastly's [privacy policy](https://www.fastly.com/privacy) and [terms of service](https://www.fastly.com/terms) describe its applicable policies and service terms.
