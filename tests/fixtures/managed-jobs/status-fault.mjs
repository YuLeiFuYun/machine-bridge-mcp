import { basename } from "node:path";
import { replaceFileAtomicallySync as replace } from "../../../src/local/core/exclusive-file.mjs";
export { removeOwnedJsonFileSync } from "../../../src/local/core/exclusive-file.mjs";

let injected = false;
export function replaceFileAtomicallySync(path, text, options) {
  if (!injected && basename(path) === "status.json" && JSON.parse(text).status === "cleaning") {
    injected = true;
    throw Object.assign(new Error("private diagnostic fixture"), { code: "ENOSPC" });
  }
  return replace(path, text, options);
}
