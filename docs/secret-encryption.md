# Secret encryption

Fastly API responses can contain credentials, keys, or other sensitive values.
In local mode, the server returns API output to the MCP client as it came back from Fastly by default.

Remote mode always encrypts recognized secrets with a key derived from the caller's token, as described in the [remote HTTP guide](remote-http.md#connect-your-client).

## How encryption works

If you want an additional layer of protection before tool output reaches the model, enable secret encryption.

When encryption is enabled, each recognized token is replaced with an encrypted value that looks like `{ENCRYPTED:...}` before it reaches the assistant.
The same token always gets the same encrypted value, so the assistant can refer to it in later calls.

When the assistant sends an encrypted value back, the server decrypts it before the tool runs.
If the value was changed, cut short, or made with a different key, the server returns an error instead of guessing.

If a result can't be encrypted safely, the whole result is withheld.
This happens when it contains a token longer than 512 characters, or text that already looks like an encrypted value.

## Enable encryption

To enable encryption in an MCP configuration that uses `bunx`, add `--encrypt-secrets` after the binary name:

```json
{
  "mcpServers": {
    "fastly": {
      "command": "bunx",
      "args": ["-p", "@fastly/mcp", "fastly-mcp", "--encrypt-secrets"],
      "env": {
        "FASTLY_API_TOKEN": "your-token-here"
      }
    }
  }
}
```

You can also enable it with an environment variable:

```json
{
  "mcpServers": {
    "fastly": {
      "command": "bunx",
      "args": ["-p", "@fastly/mcp", "fastly-mcp"],
      "env": {
        "FASTLY_API_TOKEN": "your-token-here",
        "FASTLY_MCP_ENCRYPT_SECRETS": "true"
      }
    }
  }
}
```

## Keys and limitations

For local encryption, a new key is generated each time the server starts, so encrypted values stop working after a restart.

Setting `FASTLY_MCP_ENCRYPT_KEY` to exactly 32 hex characters (a 16-byte key) keeps the same key across restarts, so older encrypted values keep working.

You can also set `FASTLY_MCP_ENCRYPT_TWEAK` if you want a separate tweak value for domain separation.
Encrypted values only work with the tweak they were made with.

Secret encryption is a safety feature, not a complete data classification system.
It only encrypts values that match known token patterns.

You should still use least-privilege Fastly tokens and avoid asking the assistant to retrieve secrets unless the task requires it.
For cryptographic details and threat-model notes, see [SECURITY.md](../SECURITY.md#secret-encryption).
