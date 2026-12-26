// Native versions of the slow parts of fast-cipher.

import { host } from "../host.js";

export const deriveKey = (key, input, length) =>
  host.fastDeriveKey(key, input, length);

export function generateSBoxPool(radix, count, keyMaterial) {
  const bytes = host.fastSboxes(radix, count, keyMaterial);
  const table = (i) => bytes.subarray(i * radix, (i + 1) * radix);
  const sboxes = Array.from({ length: count }, (_, i) => ({
    perm: table(2 * i),
    inv: table(2 * i + 1),
  }));
  return { radix, sboxes, bytes };
}

// Secrets of the same length all need the same sequence.
let last = {};

export function generateSequence(layers, sboxCount, keyMaterial) {
  if (sboxCount !== 256) throw new Error("Only 256 S-boxes are supported");
  const id = keyMaterial.toHex();
  if (id !== last.id) {
    last = { id, sequence: host.fastSequence(layers, keyMaterial) };
  }
  // fast-cipher erases it after use.
  return last.sequence.slice();
}

const transform = (name) => (params, pool, sequence, input, output) => {
  const { radix, branchDist1, branchDist2 } = params;
  output.set(
    host[name](pool.bytes, sequence, input, radix, branchDist1, branchDist2),
  );
};

export const cenc = transform("fastEncrypt");
export const cdec = transform("fastDecrypt");
