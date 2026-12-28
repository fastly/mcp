import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildIndex } from "../src/indexer.js";
import { buildUsage } from "../src/method-entry.js";
import { tempDir } from "./helpers.js";

const DOCS_DIR = join(import.meta.dir, "../sdk-docs");

describe("buildIndex – parse correctness", () => {
  let index;

  // Build once, share across tests in this describe block.
  test("builds index from real docs without throwing", async () => {
    index = await buildIndex(DOCS_DIR);
    expect(index).toBeDefined();
    expect(Array.isArray(index)).toBe(true);
  });

  test("PurgeApi has exactly 4 methods", () => {
    const purgeMethods = index.filter((m) => m.apiClass === "PurgeApi");
    expect(purgeMethods.map((m) => m.method).sort()).toEqual([
      "bulkPurgeTag",
      "purgeAll",
      "purgeSingleUrl",
      "purgeTag",
    ]);
    expect(purgeMethods).toHaveLength(4);
  });

  test("AclApi has exactly 5 methods", () => {
    const aclMethods = index.filter((m) => m.apiClass === "AclApi");
    expect(aclMethods).toHaveLength(5);
  });

  test("bulkPurgeTag has correct httpMethod and httpPath", () => {
    const bulkPurge = index.find(
      (m) => m.apiClass === "PurgeApi" && m.method === "bulkPurgeTag",
    );
    expect(bulkPurge).toBeDefined();
    expect(bulkPurge.httpMethod).toBe("POST");
    expect(bulkPurge.httpPath).toBe("/service/{service_id}/purge");
  });

  test("bulkPurgeTag has service_id (required) and fastly_soft_purge (optional) params", () => {
    const bulkPurge = index.find(
      (m) => m.apiClass === "PurgeApi" && m.method === "bulkPurgeTag",
    );
    const serviceId = bulkPurge.params.find((p) => p.name === "service_id");
    expect(serviceId).toBeDefined();
    expect(serviceId.required).toBe(true);

    const softPurge = bulkPurge.params.find(
      (p) => p.name === "fastly_soft_purge",
    );
    expect(softPurge).toBeDefined();
    expect(softPurge.required).toBe(false);
  });

  test("every method has a non-empty returnType", () => {
    for (const method of index) {
      expect(method.returnType).toBeTruthy();
      expect(method.returnType.length).toBeGreaterThan(0);
    }
  });

  test("StatsApi.getServiceStats has a oneOf constraint extracted from prose", () => {
    const m = index.find(
      (x) => x.apiClass === "StatsApi" && x.method === "getServiceStats",
    );
    expect(m).toBeDefined();
    expect(Array.isArray(m.constraints)).toBe(true);
    expect(m.constraints).toHaveLength(1);

    const c = m.constraints[0];
    expect(c.kind).toBe("oneOf");
    expect(c.groups).toEqual([
      ["start_time", "end_time"],
      ["month", "year"],
    ]);
    expect(c.sourceText).toContain("Use either");
    expect(c.sourceText).toContain("start_time and end_time");
    expect(c.sourceText).toContain("month and year");
  });

  test("constraints are absent for endpoints whose prose is unrelated to params", () => {
    // updateTlsCert says "It must either have an exact matching list or
    // contain a superset" — the "either ... or" is about cert content,
    // not parameters, so neither branch contains a known param name.
    const m = index.find((x) => x.method === "updateTlsCert");
    expect(m).toBeDefined();
    expect(m.constraints).toEqual([]);
  });

  test("constraints field is present on every method (possibly empty)", () => {
    for (const m of index) {
      expect(Array.isArray(m.constraints)).toBe(true);
    }
  });

  test("description includes the long prose, not just the table summary", () => {
    // Regression: the parser used to look for ``` fences but missed the
    // opening ```javascript fence, so descriptions fell back to the
    // one-line table summary. Pick a method whose section prose is known
    // to extend past the summary line.
    const getServiceStats = index.find(
      (m) => m.apiClass === "StatsApi" && m.method === "getServiceStats",
    );
    expect(getServiceStats).toBeDefined();
    expect(getServiceStats.description.length).toBeGreaterThan(80);
    expect(getServiceStats.description).toContain("start_time");

    const getHistStats = index.find(
      (m) => m.apiClass === "HistoricalApi" && m.method === "getHistStats",
    );
    expect(getHistStats.description).toContain("for each of your");
  });

  test("parameter descriptions decode the entities used by the generated docs", () => {
    const header = index.find(
      (m) => m.apiClass === "HeaderApi" && m.method === "createHeaderObject",
    );
    const ignoreIfSet = header.params.find((p) => p.name === "ignore_if_set");
    expect(ignoreIfSet.description).toContain('0" = false');
    expect(ignoreIfSet.description).not.toContain("&#x3D;");
  });

  test("array links and duplicated bold types do not hide options", () => {
    const expected = {
      "DmRoutingConfigsApi.listDmRoutingConfigs": ["state"],
      "ApisecurityOperationsApi.apiSecurityListDiscoveredOperations": [
        "method",
        "domain",
      ],
      "ApisecurityOperationsApi.apiSecurityListOperations": [
        "method",
        "domain",
      ],
      "UserApi.createUser": ["roles"],
      "UserApi.updateUser": ["roles"],
      "RateLimiterApi.createRateLimiter": ["http_methods", "client_key"],
      "RateLimiterApi.updateRateLimiter": ["http_methods", "client_key"],
      "HealthcheckApi.createHealthcheck": ["headers"],
      "HealthcheckApi.updateHealthcheck": ["headers"],
      "ApexRedirectApi.createApexRedirect": ["domains"],
      "ApexRedirectApi.updateApexRedirect": ["domains"],
      "DirectorApi.createDirector": ["backends"],
      "PackageApi.putPackage": ["_package"],
    };
    for (const [qualified, names] of Object.entries(expected)) {
      const [apiClass, method] = qualified.split(".");
      const found = index.find(
        (entry) => entry.apiClass === apiClass && entry.method === method,
      );
      expect(found).toBeDefined();
      expect(found.params.map((param) => param.name)).toEqual(
        expect.arrayContaining(names),
      );
    }

    const createRateLimiter = index.find(
      (entry) =>
        entry.apiClass === "RateLimiterApi" &&
        entry.method === "createRateLimiter",
    );
    expect(
      createRateLimiter.params.find((p) => p.name === "http_methods").type,
    ).toBe("[String]");
    const putPackage = index.find(
      (entry) =>
        entry.apiClass === "PackageApi" && entry.method === "putPackage",
    );
    expect(putPackage.params.find((p) => p.name === "_package").type).toBe(
      "File",
    );
  });
});

describe("buildIndex – golden test", () => {
  test("exactly 148 API classes are parsed", async () => {
    const index = await buildIndex(DOCS_DIR);
    const classes = new Set(index.map((m) => m.apiClass));
    expect(classes.size).toBe(148);
  });
});

describe("buildIndex – total method count", () => {
  test("total method count is at least 500", async () => {
    const index = await buildIndex(DOCS_DIR);
    expect(index.length).toBeGreaterThanOrEqual(500);
  });
});

describe("buildIndex – required startup checks", () => {
  test("throws on empty docs directory", async () => {
    let tmpDir;
    try {
      tmpDir = await mkdtemp(join(tmpdir(), "indexer-empty-"));
      await expect(buildIndex(tmpDir)).rejects.toThrow(
        "No *Api.md files found",
      );
    } finally {
      if (tmpDir) await rm(tmpDir, { recursive: true });
    }
  });

  test("succeeds with a temp dir containing a single valid Api.md file", async () => {
    let tmpDir;
    try {
      tmpDir = await mkdtemp(join(tmpdir(), "indexer-single-"));

      const validDoc = `# Fastly.FakeApi

\`\`\`javascript
const apiInstance = new Fastly.FakeApi();
\`\`\`
## Methods

Method | HTTP request | Description
------ | ------------ | -----------
[**doThing**](FakeApi.md#doThing) | **GET** /fake/{id} | Do a thing


## \`doThing\`

\`\`\`javascript
doThing({ id })
\`\`\`

Does a thing.

### Example

\`\`\`javascript
const options = { id: "abc" };
apiInstance.doThing(options);
\`\`\`

### Options

Name | Type | Description  | Notes
------------- | ------------- | ------------- | -------------
**id** | **String** | The identifier. |

### Return type

**String**
`;

      await writeFile(join(tmpDir, "FakeApi.md"), validDoc);
      const index = await buildIndex(tmpDir);
      expect(index).toHaveLength(1);
      expect(index[0].apiClass).toBe("FakeApi");
      expect(index[0].method).toBe("doThing");
      expect(index[0].httpMethod).toBe("GET");
      expect(index[0].httpPath).toBe("/fake/{id}");
    } finally {
      if (tmpDir) await rm(tmpDir, { recursive: true });
    }
  });
});

describe("buildIndex – validation", () => {
  test("every parsed method has non-empty httpMethod and httpPath", async () => {
    const index = await buildIndex(DOCS_DIR);
    for (const method of index) {
      expect(method.httpMethod).toBeTruthy();
      expect(typeof method.httpMethod).toBe("string");
      expect(method.httpMethod.length).toBeGreaterThan(0);

      expect(method.httpPath).toBeTruthy();
      expect(typeof method.httpPath).toBe("string");
      expect(method.httpPath.length).toBeGreaterThan(0);
    }
  });
});

describe("buildIndex – body models", () => {
  test("real request bodies are spelled out, with both ARC connection options", async () => {
    const index = await buildIndex(DOCS_DIR);
    const find = (name) => index.find((m) => m.method === name);
    expect(buildUsage(find("botManagementUpdateCategoryBots"))).toBe(
      "return await botManagementApi.botManagementUpdateCategoryBots({ workspace_id: '...', category_id: '...', bot_management_category_bots: { action: { type: 'inherit' } } });",
    );
    const arc = find("arcCreateProviderConnection");
    expect(buildUsage(arc)).toBe(
      "return await aiRuntimeControlProviderConnectionsApi.arcCreateProviderConnection({ arc_provider_connection_request: { name: '...', models: ['...'], base_url: '...', api_key: '...' } });",
    );
    expect(
      arc.params[0].oneOf.map((option) => [
        option.type,
        option.fields.map((field) => field.name),
      ]),
    ).toEqual([
      [
        "ArcProviderConnectionApiKey",
        ["name", "models", "base_url", "api_key", "auth_type"],
      ],
      [
        "ArcProviderConnectionAwsIam",
        ["name", "models", "auth_type", "customer_role_arn", "region"],
      ],
    ]);
  });

  test("fastly-js still merges ArcProviderConnectionRequest, so ONE_OF_MODELS still needs it", async () => {
    const doc = await readFile(
      join(DOCS_DIR, "ArcProviderConnectionRequest.md"),
      "utf-8",
    );
    const rows = doc
      .split("\n")
      .filter((row) => /^\*\*(api_key|customer_role_arn)\*\*/.test(row));
    expect(rows).toHaveLength(2);
    expect(rows.filter((row) => row.includes("[optional]"))).toEqual([]);
  });

  test("models are found by their docs, not by the generator's links", async () => {
    const files = {
      "FakeApi.md": `# Fastly.FakeApi

Method | HTTP request | Description
------ | ------------ | -----------
[**createThing**](FakeApi.md#createThing) | **POST** /things | Create a thing

## \`createThing\`

### Options

Name | Type | Description  | Notes
------------- | ------------- | ------------- | -------------
**thing** | [**Thing**](Thing.md) |  |
**labels** | [**{String: Object}**](Object.md) | Free-form labels. |
**ids** | [**[String]**](String.md) | Related IDs. |
**mode** | **String** | How to create it. | [optional] [one of: "fast", "safe"]

### Return type

[**Thing**](Thing.md)
`,
      "Thing.md": `## Properties

Name | Type | Description | Notes
------------ | ------------- | ------------- | -------------
**id** | **String** | Set by the server. | [optional] [readonly]
**name** | **String** | The name. |
**kind** | **ThingKind** | Not linked, like a few generated rows. |
**parent** | [**Thing**](Thing.md) |  | [optional]
**items** | [**[ThingItem]**](ThingItem.md) |  |
**tricky** | **String** | Looks optional but is not. |  [one of: "[optional]"]
`,
      "ThingKind.md": `## Enum

* \`WIDGET-ONE\` (value: \`"widget"\`)
`,
      "ThingItem.md": `## Properties

Name | Type | Description | Notes
------------ | ------------- | ------------- | -------------
**2xx_code** | **Number** | A status code. |
`,
    };
    const dir = tempDir("indexer-models");
    try {
      for (const [name, content] of Object.entries(files)) {
        await writeFile(join(dir, name), content);
      }
      const [method] = await buildIndex(dir);
      const [thing] = method.params;
      expect(Object.keys(thing).sort()).toEqual([
        "description",
        "fields",
        "name",
        "required",
        "type",
      ]);
      expect(thing.fields.map((f) => f.name)).toEqual([
        "name",
        "kind",
        "parent",
        "items",
        "tricky",
      ]);
      expect(thing.fields[2].fields).toBeUndefined();
      expect(method.params.at(-1).allowedValues).toEqual(["fast", "safe"]);
      expect(buildUsage(method)).toBe(
        "return await fakeApi.createThing({ thing: { name: '...', kind: 'widget', items: [{ '2xx_code': '...' }], tricky: '[optional]' }, labels: {}, ids: ['...'] });",
      );
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});
