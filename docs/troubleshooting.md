# Troubleshooting

## API calls fail

For a local server, check that `FASTLY_API_TOKEN` is set in the environment seen by the MCP server.
`search` and `inspect` still work without a token because they use bundled documentation, but real API calls need one.

A failed call reports what the API said, so the answer is usually in the tool output itself:

```json
{
  "error": "HTTP 401 Unauthorized",
  "status": 401,
  "body": "{\"msg\":\"Provided credentials are missing or invalid\"}",
  "hint": "Fastly rejected the API token. Check that FASTLY_API_TOKEN is current and has not been revoked."
}
```

The hint on a 401 or 403 distinguishes the three cases that need different fixes:

- No token reached the server.
- Fastly refused the token it got.
- The token is valid but not allowed to perform that operation.

These fields are also available inside `execute`, so a snippet can catch a failure and read `e.status` or `e.body` itself.

If only Object Storage buckets and files fail, check your [Object Storage key](clients.md#object-storage-keys) instead of the API token.

## Cannot find a method

If the assistant cannot find the right method, ask it to use broader search terms such as `service`, `domain`, `backend`, `purge`, `tls`, `logging`, `dictionary`, `acl`, `vcl`, `stats`, or a fragment of the HTTP path from Fastly's API docs.

## Unexpectedly empty results

If a result is unexpectedly empty, ask the assistant to return the raw API response first.
Fastly client methods return values directly, not inside a `.result` wrapper.

## Preview instead of complete data

If a response contains a preview instead of the full data, look for a `resultFile` path in the same response: the complete result was written there because it did not fit in one response.

Ask the assistant to read that file, or to filter, page, or select fields in the JavaScript code it runs.

If `resultFile` is missing, result files are either disabled (`--result-dir off`) or the server could not write one, and the `hint` field says which.
See [Large results](usage.md#large-results) for limits and retention rules.

## Execution times out

Since each `execute` call has a 30-second limit, split the work into smaller calls if it times out.
