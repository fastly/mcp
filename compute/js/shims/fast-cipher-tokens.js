// fast-cipher reads a text one character at a time, which is way too slow in QuickJS.
// So native code finds the words that could be a secret, and fast-cipher only checks these.

import {
  BUILTIN_PATTERNS,
  TokenEncryptor as FullTokenEncryptor,
  scan as fullScan,
  TOKEN67,
} from "../../../node_modules/fast-cipher/dist/tokens/index.js";
import { WRAPPER_OPENER } from "../../../src/secrets.js";
import { host } from "../host.js";

export { TokenError } from "../../../node_modules/fast-cipher/dist/tokens/index.js";
export { BUILTIN_PATTERNS };

const heuristics = BUILTIN_PATTERNS.filter(({ kind }) => kind === "heuristic");
const prefixed = BUILTIN_PATTERNS.filter(({ kind }) => kind !== "heuristic");

const findCandidates = host.tokenFinder(
  TOKEN67.chars,
  prefixed.map(({ prefix, minBodyLength = 0 }) => [
    prefix,
    prefix.length + minBodyLength,
  ]),
  heuristics.map(({ bodyAlphabet, minLength, maxLength }) => [
    bodyAlphabet.chars,
    minLength,
    maxLength,
  ]),
);

// Every text gets scanned right before it gets encrypted, so remember the last one.
let last = { text: "", words: [] };

function secretWords(text) {
  if (text === last.text) return last.words;
  const words = [];
  const candidates = findCandidates(text);
  for (let i = 0; i < candidates.length; i += 2) {
    const [start, end] = [candidates[i], candidates[i + 1]];
    const spans = fullScan(text.slice(start, end), BUILTIN_PATTERNS);
    if (spans.length > 0) words.push({ start, end, spans });
  }
  last = { text, words };
  return words;
}

export function scan(text, patterns) {
  if (patterns !== BUILTIN_PATTERNS) {
    throw new Error("Only the built-in patterns are supported");
  }
  return secretWords(text).flatMap(({ start, spans }) =>
    spans.map((span) => ({
      ...span,
      start: start + span.start,
      end: start + span.end,
    })),
  );
}

export class TokenEncryptor extends FullTokenEncryptor {
  encryptWrapped(text, options) {
    // fast-cipher refuses these texts.
    if (text.includes(WRAPPER_OPENER)) {
      return super.encryptWrapped(text, options);
    }
    let out = "";
    let done = 0;
    for (const { start, end } of secretWords(text)) {
      out += text.slice(done, start);
      out += super.encryptWrapped(text.slice(start, end), options);
      done = end;
    }
    return out + text.slice(done);
  }
}
