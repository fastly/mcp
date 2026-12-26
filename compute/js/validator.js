// Same as `src/remote-auth.js`, with the cache of the platform instead of the memory of the process.

import {
  lookUpIdentity,
  VALIDATION_CACHE_LABEL,
  VALIDATION_CACHE_TTL_MS,
} from "../../src/fastly-identity.js";
import { host } from "./host.js";

// Hashed, so that the cache never sees the token.
const cacheKey = (token) =>
  host.hmacSha256(token, VALIDATION_CACHE_LABEL).toHex();

export const validator = {
  async validate(token, { admitMiss }) {
    const key = cacheKey(token);
    const cached = host.cacheGet(key);
    if (cached) return { identity: JSON.parse(cached), cache: "hit" };

    admitMiss();
    const identity = await lookUpIdentity(fetch, token, Date.now);
    const lifetime = Math.min(
      VALIDATION_CACHE_TTL_MS,
      identity.expiresAt - Date.now(),
    );
    if (lifetime > 0) {
      host.cachePut(key, JSON.stringify(identity), lifetime / 1000);
    }
    return { identity, cache: "miss" };
  },

  evict: (token) => host.cacheDelete(cacheKey(token)),
};
