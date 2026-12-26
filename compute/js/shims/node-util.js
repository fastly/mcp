// The type checks of `node:util`.
// They ask QuickJS for the real class of a value, since a snippet can change its prototype.

import { host } from "../host.js";

const { classOf } = host;

const likeAny = (...samples) => {
  const classes = samples.map(classOf);
  return (value) => classes.includes(classOf(value));
};

export const types = {
  isAnyArrayBuffer: likeAny(new ArrayBuffer(0), new SharedArrayBuffer(0)),
  isDataView: likeAny(new DataView(new ArrayBuffer(0))),
  isDate: likeAny(new Date(0)),
  isMap: likeAny(new Map()),
  isNativeError: Error.isError,
  isRegExp: likeAny(/x/),
  isSet: likeAny(new Set()),
};
