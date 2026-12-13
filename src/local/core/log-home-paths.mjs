// @ts-check
import { realpathSync, statSync } from "node:fs";
import os from "node:os";
import { isAbsolute, parse, resolve } from "node:path";
import process from "node:process";

export const HOME_PATHS = Object.freeze(homePathSpellings());

function homePathSpellings() {
  const homes = new Set([process.env.HOME, process.env.USERPROFILE, safeHomeDirectory()]
    .filter((value) => typeof value === "string").filter((value) => value.length > 1));
  for (const home of [...homes]) {
    if (!isAbsolute(home) || /^[/\\]{2}/.test(home)) continue;
    try {
      const physical = realpathSync.native(home);
      if (physical === parse(physical).root || !statSync(physical).isDirectory()) continue;
      homes.add(physical);
      const normalized = resolve(home);
      if (normalized !== home && realpathSync.native(normalized) === physical) homes.add(normalized);
      // Git and Node can disagree on the Darwin /private prefix. Verify the
      // shorter name resolves to this directory before treating it as an alias.
      if (process.platform === "darwin" && /^\/private\/(?:var|tmp|etc)\//.test(physical)) {
        const short = physical.slice("/private".length);
        if (realpathSync.native(short) === physical) homes.add(short);
      }
    } catch {
      // Missing or inaccessible directories must still have their literal names redacted.
    }
  }
  return [...homes].sort((a, b) => b.length - a.length);
}

function safeHomeDirectory() {
  try { return os.homedir(); } catch { return ""; }
}
