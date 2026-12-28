# Using the server

A Fastly API token can expose real production configuration, and write-capable tokens can change it.
The server does not guess your intent, so the safest workflow is to be explicit about whether the assistant may change anything.

## Read-only work

For read-only work, say that directly.
For example, ask the assistant to list services, find the active version for a service, summarize backends, check TLS status, inspect logging endpoints, or report recent traffic without making changes.

## Making changes

1. Start by naming the service, domain, version, dictionary, ACL, or backend the assistant should work on.

2. Ask it to show the method it plans to call before making the change.

If the change affects service configuration, it is often better to clone a service version, edit the clone, show you the diff or summary, and activate only after you approve.

## Example prompts

Good first prompts look like this:

> List my Fastly services and show the active version for each one. Do not make changes.

> Find the service serving www.example.com and summarize its domains, backends, and health checks.

> Inspect the API method for purging one URL, then show me the exact call you would make before running it.

> Clone the active version of service ABC123, add a backend named origin-api, and stop before activation.

If an answer looks too broad, ask the assistant to narrow the result in code before returning it.
Targeted calls are easier to review and less likely to leak irrelevant information.

## Additional read-only APIs

Beyond the Fastly JavaScript SDK, the server bundles read-only helpers for several observability and security APIs.

### Next-Gen WAF investigations

The server adds read-only NGWAF methods covering:

- Account and workspace rules, signals, and lists.
- Workspace settings and top attacks.
- Event listing and detail.
- Stored request search and detail.
- Workspace time series.

### Log Explorer and Insights

The server adds read-only Log Explorer & Insights methods covering:

- Request log search, narrowed by status, path, response time, POP, device, or bot.
- Ready-made rankings, such as the busiest URLs or the slowest ones.
- Your own grouped metrics, such as the p95 response time per POP.

The service needs the Log Explorer & Insights product enabled.

Fastly samples this data and keeps it for seven days.
So these methods answer "what did the slow requests look like" rather than "how many requests were there".
Ask for stats when you need exact counts.

### Observability time series

The server adds a read-only time series method over two kinds of data:

- Request logs for one service, bucketed by second, minute, hour, or day.
- Sustainability figures for the whole account, such as bandwidth and CPU time, by day or month.

Request log series need the Log Explorer & Insights product enabled.
They come from the same sampled data, so they are estimates rather than totals.

## Domains and routing

The MCP server can:

- List, add, update, and delete domains, and link them to a service.
- Check if a domain name is available, and suggest others.
- Send requests to different services depending on their path and headers, with routing configs.

These changes take effect without activating a new service version.
Deleting a domain or activating a routing config affects live traffic right away, so ask to see what will change first.

## Object Storage

To work with buckets and files, first [add an Object Storage key](clients.md#object-storage-keys).
The MCP server can then:

- List, create, and delete buckets.
- List, inspect, and delete files.
- Read and upload text files, up to a few megabytes.

For binary files, larger files, or bulk copies, use an S3 client such as the AWS CLI.

> List the buckets in eu-west-1, and tell me how much space the logs/ folder of each one takes. Do not make changes.

> Upload this page as index.html in the bucket my-site, and purge it from the service that serves it.

Uploading a file replaces the one that has the same name, and there is no undo.

Buckets and files are not available from a [remote server](remote-http.md).

## Large results

A result is returned in full whenever it fits in one response, no matter how many records it holds: a list of several hundred users comes back complete.

A result too large for one response is still not thrown away.
The server writes all of it to a JSON file, and the response carries the path in `resultFile` together with a short preview in `result`.

Ask the assistant to read that file when you want every record, instead of running the query again.

### Storage and limits

- **Location:** files are written to `fastly-mcp-results` under the system temporary directory, one result per file, readable only by the account running the server.

- **Size:** a single file holds at most 4 MB; a result larger than that is described in the response and the assistant is asked to return less.
  The same ceiling applies to what one Fastly API call may hand to the code: a larger response fails that call with an error asking for paging or filtering, rather than arriving with pieces silently missing.

- **Retention:** the newest twenty files are kept, and every file is removed after six hours whether or not the server has been busy since.

- **Configuration:** use `--result-dir <path>` to put them somewhere else, or `--result-dir off` to turn the feature off and have oversized results described rather than stored.

When [secret encryption](secret-encryption.md) is enabled, secrets are encrypted in the whole result before it is stored or cut down to a preview.
Reading the file cannot reveal a value the response would have hidden, and neither can a preview that happens to stop in the middle of a token.

**A remote server never writes result files**, because its callers could not read them.
