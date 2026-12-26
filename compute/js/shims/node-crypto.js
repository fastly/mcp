// The part of `node:crypto` that the shared modules need.

import { host } from "../host.js";

export const randomBytes = (length) => host.random(length);

export function hkdfSync(digest, key, salt, info, length) {
  if (digest !== "sha256") throw new Error(`Unsupported HKDF hash: ${digest}`);
  return host.hkdfSha256(key, salt, info, length).buffer;
}
