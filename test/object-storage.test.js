import { expect, test } from "bun:test";
import {
  OBJECT_STORAGE_KEY_CLASSES,
  ObjectStorageAccessKeysApi,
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
