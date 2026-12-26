// Applies the limits of `src/budgets.js` with Edge Rate Limiting, because nothing stays in memory between two requests.
// Without Edge Rate Limiting on the account, there are no limits.

import { DEFAULT_PREVALIDATION_LIMITS as LIMITS } from "../../src/budgets.js";
import { host } from "./host.js";

const ACCEPTED = { ok: true };
/** Used instead of an address to count everybody together. */
const EVERYONE = "*";

const allowance = ({ capacity, refillPerSecond }, seconds) =>
  Math.floor(capacity + refillPerSecond * seconds);

function admit(counter, source, shape, seconds, add) {
  const seen = host.count(`fastly_mcp_${counter}`, source, seconds, add);
  if (seen === undefined) return { ok: true, unlimited: true };
  const total = add ? seen : seen + 1;
  return total > allowance(shape, seconds)
    ? { ok: false, retryAfter: seconds }
    : ACCEPTED;
}

export const budgets = {
  admitRequest: (source) =>
    admit("requests", source, LIMITS.requestsPerSource, 10, true),

  admitValidation(source) {
    const failures = admit(
      "failures",
      source,
      LIMITS.failuresPerSource,
      60,
      false,
    );
    if (!failures.ok) return failures;
    const own = admit(
      "validations",
      source,
      LIMITS.validationsPerSource,
      60,
      true,
    );
    if (!own.ok) return own;
    return admit("validations", EVERYONE, LIMITS.validationsGlobal, 60, true);
  },

  recordFailure: (source) => {
    host.count("fastly_mcp_failures", source, 60, true);
  },
};
