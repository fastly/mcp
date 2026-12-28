import {
  describeOperations,
  OwnedApi,
  operationTable,
  param,
} from "./api-adapter.js";

export class ObjectStorageAccessKeysApi extends OwnedApi {
  listAccessKeys(options) {
    return this.send(KEY_OPERATIONS.listAccessKeys, options);
  }
  getAccessKey(options) {
    return this.send(KEY_OPERATIONS.getAccessKey, options);
  }
  createAccessKey(options) {
    return this.send(KEY_OPERATIONS.createAccessKey, options);
  }
  deleteAccessKey(options) {
    return this.send(KEY_OPERATIONS.deleteAccessKey, options);
  }
}

export const OBJECT_STORAGE_KEY_CLASSES = { ObjectStorageAccessKeysApi };

export const REPLACED_SDK_CLASSES = Object.keys(OBJECT_STORAGE_KEY_CLASSES);

const accessKeyParam = param(
  "access_key",
  "String",
  true,
  "ID of the access key, from `listAccessKeys`.",
);

const KEY_OPERATIONS = operationTable([
  {
    apiClass: "ObjectStorageAccessKeysApi",
    method: "listAccessKeys",
    httpPath: "/resources/object-storage/access-keys",
    params: [],
    description: [
      "List the access keys of Fastly Object Storage (FOS), without their secret keys.",
      "`data` has the ID, description, permission, buckets and creation date of each key.",
      "The product has to be enabled first, with `productObjectStorageApi.enableObjectStorage`.",
    ],
  },
  {
    apiClass: "ObjectStorageAccessKeysApi",
    method: "getAccessKey",
    httpPath: "/resources/object-storage/access-keys/{access_key}",
    params: [accessKeyParam],
    description: [
      "Get one access key of Fastly Object Storage (FOS), without its secret key.",
    ],
  },
  {
    apiClass: "ObjectStorageAccessKeysApi",
    method: "createAccessKey",
    httpMethod: "POST",
    httpPath: "/resources/object-storage/access-keys",
    params: [
      param("description", "String", true, "What the key is for."),
      param(
        "permission",
        "String",
        true,
        "The admin permissions cover every bucket, including future ones. The objects permissions only cover the content of `buckets`.",
        [
          "read-write-admin",
          "read-only-admin",
          "read-write-objects",
          "read-only-objects",
        ],
      ),
      param(
        "buckets",
        "Array",
        false,
        "Names of the buckets an objects key can reach. They have to exist already.",
      ),
    ],
    description: [
      "Create an access key for Fastly Object Storage (FOS), to use with its S3-compatible API.",
      "`secret_key` is only in this response, so the user has to save it now.",
      "It isn't recognized by secret encryption: don't return it unless the user needs to see it.",
      "Keys can't be edited, only deleted.",
      "The first key of an account needs read and write access, and only a `read-write-admin` key can create buckets.",
    ],
  },
  {
    apiClass: "ObjectStorageAccessKeysApi",
    method: "deleteAccessKey",
    returnType: "null",
    httpMethod: "DELETE",
    httpPath: "/resources/object-storage/access-keys/{access_key}",
    params: [accessKeyParam],
    description: [
      "Delete an access key of Fastly Object Storage (FOS).",
      "Everything that still signs requests with it stops working, including services that use a bucket as their backend.",
    ],
  },
]);

export function objectStorageMethods() {
  return describeOperations(KEY_OPERATIONS);
}
