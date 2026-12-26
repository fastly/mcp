/** The native functions from `src/host.rs`, or from `src/sandbox.rs` in the sandbox. */
export const { host } = globalThis;
delete globalThis.host;

globalThis.TextEncoder = class {
  encode(text = "") {
    return host.encode(String(text));
  }
};
