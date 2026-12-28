# Local development

## Run the server

The server entry point is `src/index.js`.
Bun is the primary development runtime:

```sh
bun run src/index.js
```

## Run the checks

The main checks are:

```sh
bun test
bun run lint
```

Install both Bun and Node.js 24.12.0 or newer to run the full test suite.

The known Bun 1.3.11 bug is marked as an expected failure so fixes in future versions get noticed.

See the [style guide](style-guide.md) for coding conventions and Biome linting rules.

## Update the API documentation

The generated API documentation in `sdk-docs/` comes from the Fastly JavaScript client.
The server uses it to build the search index at startup.

`package.json` pins that client to an exact version so the docs always describe the code that runs.

Regenerate them with:

```sh
bun run update-docs
```

Without an argument, the script fetches the `release/v<version>` tag matching the pinned version.

Pass a branch or tag to fetch something else, for instance while upgrading the client.
An upgrade changes the pin in `package.json`, `package-lock.json`, and `bun.lock` together.
