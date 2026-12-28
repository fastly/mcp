import { describe, expect, test } from "bun:test";
import { signS3Request } from "../src/aws-signature.js";

// https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
const EXAMPLE = {
  host: "examplebucket.s3.amazonaws.com",
  region: "us-east-1",
  accessKey: "AKIAIOSFODNN7EXAMPLE",
  secretKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  now: new Date("2013-05-24T00:00:00Z"),
};

const sign = (request) => signS3Request({ ...EXAMPLE, ...request });

describe("AWS Signature Version 4", () => {
  test("matches the signatures AWS publishes", async () => {
    for (const [request, signedHeaders, signature] of [
      [
        {
          method: "GET",
          path: "/test.txt",
          headers: { Range: "bytes=0-9" },
        },
        "host;range;x-amz-content-sha256;x-amz-date",
        "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
      ],
      [
        {
          method: "PUT",
          path: "/test$file.text",
          headers: {
            Date: "Fri, 24 May 2013 00:00:00 GMT",
            "x-amz-storage-class": "REDUCED_REDUNDANCY",
          },
          body: "Welcome to Amazon S3.",
        },
        "date;host;x-amz-content-sha256;x-amz-date;x-amz-storage-class",
        "98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd",
      ],
      [
        { method: "GET", path: "/", query: { lifecycle: "" } },
        "host;x-amz-content-sha256;x-amz-date",
        "fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543",
      ],
      [
        { method: "GET", path: "/", query: { prefix: "J", "max-keys": 2 } },
        "host;x-amz-content-sha256;x-amz-date",
        "34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7",
      ],
    ]) {
      const { headers } = await sign(request);
      expect(headers.authorization).toBe(
        `AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,SignedHeaders=${signedHeaders},Signature=${signature}`,
      );
    }
  });

  test("encodes everything but unreserved characters and slashes", async () => {
    const { url } = await sign({
      method: "GET",
      path: "/a b/é!'()*~-_.+?#%2F",
      query: { prefix: "x/y z", delimiter: "/" },
    });
    expect(url).toBe(
      "https://examplebucket.s3.amazonaws.com/a%20b/%C3%A9%21%27%28%29%2A~-_.%2B%3F%23%252F?delimiter=%2F&prefix=x%2Fy%20z",
    );
    expect(new URL(url).href).toBe(url); // sending it doesn't change it
  });

  test("sends headers with the spacing it signed", async () => {
    const send = (type) =>
      sign({ method: "GET", path: "/", headers: { "Content-Type": type } });
    const spaced = await send("  text/plain;   charset=utf-8 ");
    expect(spaced).toEqual(await send("text/plain; charset=utf-8"));
  });
});
