// Signs requests for Object Storage, the same way AWS does for S3.
// https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html

const encoder = new TextEncoder();

const toHex = (buffer) =>
  Array.from(new Uint8Array(buffer), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

const sha256 = async (text) =>
  toHex(await crypto.subtle.digest("SHA-256", encoder.encode(text)));

async function hmac(key, text) {
  const imported = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return crypto.subtle.sign("HMAC", imported, encoder.encode(text));
}

// AWS wants these encoded too.
const encode = (text) =>
  encodeURIComponent(text).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/** `path` and `query` must not be encoded yet. */
export async function signS3Request({
  method,
  host,
  path,
  query = {},
  headers = {},
  body = "",
  region,
  accessKey,
  secretKey,
  now = new Date(),
}) {
  const timestamp = now.toISOString().replace(/[-:]|\.\d+/g, "");
  const bodyHash = await sha256(body);
  const encodedPath = path.split("/").map(encode).join("/");
  const encodedQuery = Object.entries(query)
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => [encode(name), encode(value)])
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map((pair) => pair.join("="))
    .join("&");

  const sent = {
    "x-amz-content-sha256": bodyHash,
    "x-amz-date": timestamp,
  };
  for (const [name, value] of Object.entries(headers)) {
    sent[name] = value.trim().replace(/\s+/g, " "); // AWS only signs single spaces
  }
  const signed = [...new Headers({ ...sent, host })];
  const signedNames = signed.map(([name]) => name).join(";");

  const canonicalRequest = [
    method,
    encodedPath,
    encodedQuery,
    ...signed.map((pair) => pair.join(":")),
    "",
    signedNames,
    bodyHash,
  ].join("\n");

  const scope = [timestamp.slice(0, 8), region, "s3", "aws4_request"];
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    timestamp,
    scope.join("/"),
    await sha256(canonicalRequest),
  ].join("\n");

  let key = encoder.encode(`AWS4${secretKey}`);
  for (const part of scope) key = await hmac(key, part);
  const signature = toHex(await hmac(key, stringToSign));

  return {
    url: `https://${host}${encodedPath}${encodedQuery && `?${encodedQuery}`}`,
    headers: {
      ...sent,
      authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope.join("/")},SignedHeaders=${signedNames},Signature=${signature}`,
    },
  };
}
