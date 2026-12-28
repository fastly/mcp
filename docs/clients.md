# Client setup

## Requirements

### Runtime

Install either [Bun](https://bun.sh/) or Node.js 24.12.0 or newer; you do not need both to run the server.
Node.js is recommended for [remote mode](remote-http.md).

The examples below use `bunx`, which downloads and runs the package without a global install.
With Node.js, use `npx` instead.

Use the full package and command names so you do not pick up an unrelated `mcp` binary on your `PATH`:

- **With `bunx`:** `bunx -p @fastly/mcp fastly-mcp`
- **With `npx`:** `npx -p @fastly/mcp fastly-mcp`
- **Explicitly using Bun:** `bunx --bun -p @fastly/mcp fastly-mcp`

The `--bun` option runs the package with Bun rather than following its Node.js shebang.

### Fastly API token

You also need a [Fastly API token](https://docs.fastly.com/en/guides/using-api-tokens).
For everyday use, create the narrowest token that fits the work you expect the assistant to do:

- Start with a read-only token for investigation and reporting.
- Use a token with write access only when you actually want the assistant to make changes.

Keep the token in your MCP client configuration or shell environment as `FASTLY_API_TOKEN`.

**Do not paste production tokens into prompts or commit them into a repository.**

## Generic MCP configuration

Most MCP clients accept a JSON block that describes how to start a stdio server.
This configuration runs the server with `bunx` and passes the API token through the environment:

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

If you already export `FASTLY_API_TOKEN` in the shell that starts your MCP client, you can generally omit the `env` block, though some agents still require it.

Keeping the token in the client configuration is often simpler for desktop apps, while shell environment variables are often cleaner for terminal tools.

## Object Storage keys

You only need this to manage your Fastly Object Storage buckets with the MCP server.

Create an access key in the Fastly control panel.
The access it needs depends on what you want to do:

- List buckets: read-only access to all buckets.
- Read files: read-only access, to all buckets or only some of them.
- Upload and delete files: read and write access, to all buckets or only some of them.
- Create and delete buckets: read and write access to all buckets.

Then add it next to your API token:

```json
"env": {
  "FASTLY_API_TOKEN": "your-token-here",
  "FASTLY_OBJECT_STORAGE_ACCESS_KEY": "your-access-key",
  "FASTLY_OBJECT_STORAGE_SECRET_KEY": "your-secret-key"
}
```

The MCP server can also create a key for you with your API token.
Its secret will then be visible in the conversation, even with [secret encryption](secret-encryption.md) turned on.

## Client instructions

Jump to your client:
[Codex](#codex) | [Claude Code](#claude-code) | [Claude Desktop](#claude-desktop) | [Gemini CLI](#gemini-cli) | [Opencode](#opencode) | [Qwen Code](#qwen-code) | [Cline](#cline) | [Swival](#swival)

### Codex

Either runtime works for the local server.
The bundled plugin launches through `bunx`:

- **Node.js-only setup:** use `npx` as the MCP launch command with the same arguments.
- **Bun-only setup:** add `--bun` before `-p` in the launch arguments.

Make sure your chosen launcher is available on Codex's `PATH`.

Add the repository as a plugin marketplace, then install the plugin:

```sh
codex plugin marketplace add https://github.com/fastly/mcp
codex plugin add fastly-mcp@fastly-local
```

The `add` command installs and enables the plugin.

Set `FASTLY_API_TOKEN` in the environment that starts Codex, then restart Codex so the local server receives it.
The two variables of an [Object Storage key](#object-storage-keys) can be set the same way.

The plugin runs over stdio with secret encryption enabled; it does not require OAuth or a hosted MCP endpoint.

Check that the plugin is installed and enabled:

```sh
codex plugin list --marketplace fastly-local
```

### Claude Code

Run the server through `bunx`:

```sh
claude mcp add fastly -- bunx -p @fastly/mcp fastly-mcp
```

Then make sure `FASTLY_API_TOKEN` is available in the environment where Claude Code starts, or configure the token through your normal Claude Code MCP settings.

### Claude Desktop

Add the generic JSON block above to Claude Desktop's configuration file:

- On macOS, the file is usually `~/Library/Application Support/Claude/claude_desktop_config.json`.
- On Windows, it is usually `%APPDATA%\Claude\claude_desktop_config.json`.
- On Linux, it is usually `~/.config/Claude/claude_desktop_config.json`.

Restart Claude Desktop after changing the file.

### Gemini CLI

Add the generic JSON block to `~/.gemini/settings.json`.

If Gemini CLI is started from a shell that already exports `FASTLY_API_TOKEN`, you can leave the token out of the JSON.

### Opencode

Opencode uses a slightly different shape.
Put this in `opencode.json` in your project, or in `~/.config/opencode/opencode.json` for a global server:

```json
{
  "mcp": {
    "fastly": {
      "type": "local",
      "command": ["bunx", "-p", "@fastly/mcp", "fastly-mcp"],
      "environment": {
        "FASTLY_API_TOKEN": "your-token-here"
      }
    }
  }
}
```

### Qwen Code

Add the generic JSON block to `~/.qwen/settings.json`, or to `.qwen/settings.json` in a specific project.

### Cline

Open Cline MCP settings, choose the global or project MCP configuration, and paste the generic JSON block.

### Swival

Add this to `swival.toml` in your project:

```toml
[mcp_servers.fastly]
command = "bunx"
args = ["-p", "@fastly/mcp", "fastly-mcp"]
env = { FASTLY_API_TOKEN = "your-token-here" }
```

If `FASTLY_API_TOKEN` is already set in the environment where Swival runs, the `env` line is optional.

Swival can also read the generic JSON block from `.swival/mcp.json`.
