import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { signS3Request } from "../src/aws-signature.js";
import { API_RESPONSE_BYTES } from "../src/limits.js";
import {
  OBJECT_STORAGE_KEY_CLASSES,
  ObjectStorageAccessKeysApi,
  ObjectStorageApi,
  objectStorageMethods,
} from "../src/object-storage.js";
import {
  describeAdapterContract,
  recordingClient,
} from "./adapter-contract.js";

const SAMPLES = {
  access_key: "a/b ?#",
  description: "for tests",
  permission: "read-only-objects",
};

describeAdapterContract({
  name: "Object Storage access keys",
  methods: () =>
    objectStorageMethods().filter(
      ({ apiClass }) => apiClass === "ObjectStorageAccessKeysApi",
    ),
  classes: OBJECT_STORAGE_KEY_CLASSES,
  firstParam: "access_key",
  operations: [
    [
      "ObjectStorageAccessKeysApi.listAccessKeys",
      "/resources/object-storage/access-keys",
      [],
      {},
    ],
    [
      "ObjectStorageAccessKeysApi.getAccessKey",
      "/resources/object-storage/access-keys/{access_key}",
      ["access_key"],
      {},
    ],
    [
      "ObjectStorageAccessKeysApi.createAccessKey",
      "/resources/object-storage/access-keys",
      ["description", "permission"],
      { buckets: "Array" },
    ],
    [
      "ObjectStorageAccessKeysApi.deleteAccessKey",
      "/resources/object-storage/access-keys/{access_key}",
      ["access_key"],
      {},
    ],
  ],
  sampleOptions: (_entry, names) =>
    Object.fromEntries(names.map((name) => [name, SAMPLES[name]])),
});

test("creating an access key sends its options as a JSON body", async () => {
  const client = recordingClient();
  const keys = new ObjectStorageAccessKeysApi(client);
  const options = {
    description: "uploads",
    permission: "read-write-objects",
    buckets: ["images"],
  };
  await keys.createAccessKey(options);
  await expect(
    keys.createAccessKey({ ...options, permission: "admin" }),
  ).rejects.toThrow(
    "'permission' must be one of read-write-admin, read-only-admin, read-write-objects, read-only-objects.",
  );
  expect(client.calls).toEqual([
    [
      "/resources/object-storage/access-keys",
      "POST",
      {},
      {},
      {},
      {},
      {},
      options,
      ["token"],
      ["application/json"],
      ["application/json"],
      Object,
      "https://api.fastly.com",
    ],
  ]);
});

const REGION = { region: "eu-west-1" };
const BUCKET = { ...REGION, bucket: "my-bucket" };
const OBJECT = { ...BUCKET, key: "docs/a b.txt" };
const BUCKET_URL = "https://eu-west-1.object.fastlystorage.app/my-bucket";
const OBJECT_URL = `${BUCKET_URL}/docs/a%20b.txt`;

const storage = new ObjectStorageApi({
  objectStorageKey: { access_key: "AKID", secret_key: "very-secret" },
});

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  setSystemTime();
});

function answerWith(body, init) {
  const sent = [];
  globalThis.fetch = async (url, options) => {
    sent.push({ url, ...options });
    return new Response(body, init);
  };
  return sent;
}

describe("Object Storage buckets and objects", () => {
  test("uploads are signed with the server's key", async () => {
    setSystemTime(new Date("2026-01-02T03:04:05Z"));
    const body = "héllo";
    const signed = await signS3Request({
      method: "PUT",
      host: "eu-west-1.object.fastlystorage.app",
      path: "/my-bucket/docs/a b.txt",
      headers: { "content-type": "text/markdown" },
      body,
      region: "eu-west-1",
      accessKey: "AKID",
      secretKey: "very-secret",
    });
    const sent = answerWith(null, { headers: { etag: '"e1"' } });
    expect(
      await storage.putObject({
        ...OBJECT,
        body,
        content_type: "text/markdown",
      }),
    ).toEqual({ etag: '"e1"' });
    expect(sent).toEqual([
      { ...signed, method: "PUT", body, redirect: "error" },
    ]);
    expect(JSON.stringify(sent)).not.toContain("very-secret");
  });

  test("a call can bring its own key, but not half of one", async () => {
    const sent = answerWith("<ListAllMyBucketsResult/>");
    const own = { access_key: "OTHER", secret_key: "s" };
    await storage.listBuckets({ ...REGION, ...own });
    expect(sent[0].headers.authorization).toContain("Credential=OTHER/");
    for (const half of [
      { access_key: "OTHER" },
      { secret_key: "s" },
      { access_key: "", secret_key: "" },
    ]) {
      await expect(storage.listBuckets({ ...REGION, ...half })).rejects.toThrow(
        "have to be given together",
      );
    }
    await expect(
      new ObjectStorageApi().listBuckets(REGION),
    ).rejects.toMatchObject({
      message: "There is no Object Storage key to use.",
      hint: expect.stringContaining("FASTLY_OBJECT_STORAGE_ACCESS_KEY"),
    });
    expect(sent).toHaveLength(1);
  });

  test("bad options are refused before any request", async () => {
    const sent = answerWith(null);
    await expect(storage.putObject(OBJECT)).rejects.toThrow(
      "Missing the required parameter 'body'.",
    );
    for (const [options, message] of [
      [{ nope: 1 }, "deleteObject does not accept 'nope'."],
      [{ region: "evil.example/" }, "isn't an Object Storage region"],
      [{ region: "us-east-1.evil" }, "isn't an Object Storage region"],
      [{ bucket: ".." }, "isn't a bucket name"],
      [{ bucket: "a/b" }, "isn't a bucket name"],
      [{ key: "../other/x" }, "has '.' or '..' between slashes"],
      [{ key: "a/./b" }, "has '.' or '..' between slashes"],
    ]) {
      await expect(
        storage.deleteObject({ ...OBJECT, ...options }),
      ).rejects.toThrow(message);
    }
    expect(sent).toEqual([]);
  });

  test("creates and deletes, even an empty object", async () => {
    const sent = answerWith(null);
    expect(await storage.createBucket(BUCKET)).toBeNull();
    await storage.putObject({ ...OBJECT, body: "" });
    expect(await storage.deleteObject(OBJECT)).toBeNull();
    expect(await storage.deleteBucket(BUCKET)).toBeNull();
    expect(sent.map(({ method, url, body }) => [method, url, body])).toEqual([
      [
        "PUT",
        BUCKET_URL,
        expect.stringContaining(
          "<LocationConstraint>eu-west-1</LocationConstraint>",
        ),
      ],
      ["PUT", OBJECT_URL, ""],
      ["DELETE", OBJECT_URL, undefined],
      ["DELETE", BUCKET_URL, undefined],
    ]);
  });

  test("lists buckets", async () => {
    const sent = answerWith(`<?xml version="1.0" encoding="UTF-8"?>
<ListAllMyBucketsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Owner><ID>me</ID><DisplayName>me</DisplayName></Owner>
  <Buckets>
    <Bucket><Name>one</Name><CreationDate>2026-01-02T03:04:05.000Z</CreationDate></Bucket>
    <Bucket><Name>two</Name><CreationDate>2026-02-02T03:04:05.000Z</CreationDate></Bucket>
  </Buckets>
</ListAllMyBucketsResult>`);
    expect(await storage.listBuckets(REGION)).toEqual({
      data: [
        { name: "one", created_at: "2026-01-02T03:04:05.000Z" },
        { name: "two", created_at: "2026-02-02T03:04:05.000Z" },
      ],
    });
    expect(sent[0].url).toBe("https://eu-west-1.object.fastlystorage.app/");
  });

  test("lists objects one page at a time, with folders and unescaped keys", async () => {
    const sent =
      answerWith(`<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
<Name>my-bucket</Name><Prefix>docs/</Prefix><IsTruncated>true</IsTruncated>
<NextContinuationToken>abc+/=</NextContinuationToken>
<Contents><Key>docs/a &amp; b &lt;1&gt;&#x9;&#233;&amp;lt;.txt</Key><LastModified>2026-01-02T03:04:05.000Z</LastModified><ETag>&quot;e1&quot;</ETag><Size>12</Size><Owner><ID>x</ID></Owner></Contents>
<CommonPrefixes><Prefix>docs/old/</Prefix></CommonPrefixes>
<CommonPrefixes><Prefix>docs/new/</Prefix></CommonPrefixes>
</ListBucketResult>`);
    expect(
      await storage.listObjects({
        ...BUCKET,
        prefix: "docs/",
        delimiter: "/",
        limit: 2,
        cursor: "x+/=",
      }),
    ).toEqual({
      data: [
        {
          key: "docs/a & b <1>\té&lt;.txt",
          size: 12,
          etag: '"e1"',
          last_modified: "2026-01-02T03:04:05.000Z",
        },
      ],
      prefixes: ["docs/old/", "docs/new/"],
      meta: { next_cursor: "abc+/=" },
    });
    expect(sent[0].url).toBe(
      `${BUCKET_URL}?continuation-token=x%2B%2F%3D&delimiter=%2F&list-type=2&max-keys=2&prefix=docs%2F`,
    );

    const last = answerWith("<ListBucketResult></ListBucketResult>");
    expect(await storage.listObjects(BUCKET)).toEqual({
      data: [],
      prefixes: [],
      meta: { next_cursor: null },
    });
    expect(last[0].url).toBe(`${BUCKET_URL}?list-type=2`);
  });

  test("reads an object and its metadata", async () => {
    const headers = {
      "content-length": "5",
      "content-type": "text/plain",
      etag: '"e1"',
      "last-modified": "Fri, 02 Jan 2026 03:04:05 GMT",
      "x-amz-meta-author": "frank",
    };
    const metadata = {
      key: OBJECT.key,
      size: 5,
      content_type: "text/plain",
      etag: '"e1"',
      last_modified: "2026-01-02T03:04:05.000Z",
      metadata: { author: "frank" },
    };
    const sent = answerWith(null, { headers });
    expect(await storage.getObjectMetadata(OBJECT)).toEqual(metadata);
    expect(sent[0].method).toBe("HEAD");
    answerWith("hello", { headers });
    expect(await storage.getObject(OBJECT)).toEqual({
      ...metadata,
      body: "hello",
    });

    answerWith("\ufeffhello");
    const { body, size } = await storage.getObject(OBJECT);
    expect({ body, size }).toEqual({ body: "\ufeffhello", size: undefined });
  });

  test("binary and oversized objects are refused", async () => {
    answerWith(new Uint8Array([0x89, 0x50, 0xff]));
    await expect(storage.getObject(OBJECT)).rejects.toThrow(
      "'docs/a b.txt' isn't UTF-8 text.",
    );
    answerWith("x".repeat(API_RESPONSE_BYTES + 1));
    await expect(storage.getObject(OBJECT)).rejects.toThrow(
      "'docs/a b.txt' is larger than the 4,000,000 bytes that code can receive at once.",
    );
  });

  test("errors give the reason, the status and what to check", async () => {
    answerWith(
      "<Error><Code>InvalidAccessKeyId</Code><Message>The Access Key provided is not valid.</Message></Error>",
      { status: 403 },
    );
    await expect(storage.listBuckets(REGION)).rejects.toMatchObject({
      message:
        "Object Storage refused the request: The Access Key provided is not valid. (InvalidAccessKeyId)",
      status: 403,
      hint: expect.stringContaining("Check the Object Storage access key"),
    });

    answerWith(null, { status: 404 });
    await expect(storage.getObjectMetadata(OBJECT)).rejects.toMatchObject({
      message: "Object Storage refused the request: HTTP 404",
      status: 404,
    });

    globalThis.fetch = () => Promise.reject(new TypeError("fetch failed"));
    await expect(
      storage.listBuckets({ region: "xx-nowhere-1" }),
    ).rejects.toThrow("Can't reach Object Storage in 'xx-nowhere-1'");
  });
});
