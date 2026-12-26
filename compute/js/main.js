// Entry point of the server.
// Everything here runs at build time, and requests only call the hooks.

// This has to come first, because the other modules need it.
import "./web.js";

import expectedClasses from "compute:api-classes";
import Fastly from "fastly";
import { API_CLASSES } from "../../src/fastly-bridge.js";
import { onSandboxMessage } from "./execute.js";
import { serve, warmUp } from "./http.js";
import { onAnswer, onFailure, runTimers } from "./web.js";

// The server skips the classes that don't work, and it's better to find out now than in production.
const missing = expectedClasses.filter((name) => !API_CLASSES.includes(name));
if (missing.length > 0) {
  throw new Error(`These API classes do not work here: ${missing.join(", ")}`);
}

// The SDK parses every date several times, which is slow in QuickJS.
// It also rewrites them in a way that makes QuickJS ignore the time zone.
const knownDates = new Map();
Fastly.ApiClient.parseDate = (text) => {
  if (!knownDates.has(text)) {
    knownDates.set(text, new Date(Number.isNaN(+text) ? text : +text));
  }
  return new Date(knownDates.get(text));
};

globalThis.hooks = {
  serve,
  runTimers,
  onAnswer,
  onFailure,
  onSandboxMessage,
};

await warmUp();
