import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { releaseCommandFailure, releaseCommandLabel, releaseDiagnostic, releaseDiagnosticEvent } from "../scripts/release-diagnostic.mjs";

// Git can report the physical path even when the environment names a symlink,
// or use the short Darwin spelling when HOME is already canonical.
const temp = mkdtempSync(join(tmpdir(), "mbm-diagnostic-"));
try {
  const directory = join(temp, "fixture");
  mkdirSync(directory);
  const physical = realpathSync.native(directory);
  const link = join(temp, "alias");
  symlinkSync(physical, link, process.platform === "win32" ? "junction" : "dir");
  const pairs = [[link, physical]];
  if (process.platform === "darwin" && /^\/private\/(?:var|tmp)\//.test(physical)) {
    const short = physical.slice("/private".length);
    pairs.push([physical, short], [short, physical]);
  }
  for (const [home, alternate] of pairs) {
    const moduleUrl = new URL("../scripts/release-diagnostic.mjs", import.meta.url);
    const loggerUrl = new URL("../src/local/core/log.mjs", import.meta.url);
    const probe = spawnSync(process.execPath, ["--input-type=module", "--eval",
      `import { releaseDiagnostic } from ${JSON.stringify(moduleUrl.href)};
       import { sanitizeLogText } from ${JSON.stringify(loggerUrl.href)};
       const input = process.argv.slice(1).join(" | ");
       process.stdout.write(JSON.stringify([releaseDiagnostic(input), sanitizeLogText(input)]));`,
      home, alternate], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } });
    assert.equal(probe.status, 0, "isolated HOME redaction probe failed");
    const [diagnosticText, logText] = JSON.parse(probe.stdout);
    assert(diagnosticText === "<home> | <home>", "release diagnostics did not fully redact both HOME spellings");
    assert(logText === diagnosticText, "local logger did not redact the same HOME spellings");
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}

const npmToken = ["npm", "_", "abcdefghijklmnopqrstuvwxyz", "1234567890"].join("");
const syntheticHome = ["", "Users", "synthetic-user", "project"].join("/");
const credentialUrl = ["https://", "synthetic-user", ":", "synthetic-password", "@registry.example.invalid/package"].join("");
const npmChallengeId = "synthetic-npm-cli-challenge-123456789";
const npmSessionId = "synthetic-registry-session-987654321";
const refreshToken = `mcp_rt_${"r".repeat(43)}`;
const accountId = `acct_${"a".repeat(43)}`;
const clientId = `mcp_client_${"c".repeat(43)}`;
const familyId = `mcp_family_${"f".repeat(43)}`;
const diagnostic = releaseDiagnostic([
  `npm_token=${npmToken}`,
  `registry=${credentialUrl}`,
  "email=owner@example.invalid",
  `path=${syntheticHome}`,
  `auth=https://www.npmjs.com/auth/cli/${npmChallengeId}?state=synthetic-state-value`,
  `done=https://registry.npmjs.org/-/v1/done?sessionId=${npmSessionId}`,
  `refresh=${refreshToken}`,
  `account=${accountId}`,
  `client=${clientId}`,
  `family=${familyId}`,
  "line-two",
].join("\n"), 2000);
assert(diagnostic.includes("line-two"), "diagnostic fixture tail was truncated before all redaction assertions");
assert(!diagnostic.includes(npmToken), "npm token was not redacted");
assert(!diagnostic.includes("synthetic-user:synthetic-password"), "URL credentials were not redacted");
assert(!diagnostic.includes("owner@example.invalid"), "email was not redacted");
assert(!diagnostic.includes("synthetic-user"), "home path was not redacted");
assert(!diagnostic.includes(npmChallengeId) && !diagnostic.includes(npmSessionId) && !diagnostic.includes("synthetic-state-value"),
  "npm authentication challenge material was not redacted");
assert(!diagnostic.includes(refreshToken) && !diagnostic.includes(accountId)
  && !diagnostic.includes(clientId) && !diagnostic.includes(familyId),
"release diagnostic exposed refresh-token or stable authorization identity material");
assert(!diagnostic.includes("\n"), "diagnostic retained a literal line break");
assert(diagnostic.includes("\\n"), "diagnostic did not preserve bounded line-break evidence");
assert(releaseDiagnostic("x".repeat(500), 64).length <= 64, "release diagnostic exceeded its bound");
const hostileEvent = releaseDiagnosticEvent("release.test.failed", `first\r\nsecond \u001b[31m ${npmToken} ${credentialUrl}`, 96);
const hostileLine = JSON.stringify(hostileEvent);
assert.equal(hostileLine.split("\n").length, 1, "serialized release diagnostic injected a second log line");
assert.deepEqual(JSON.parse(hostileLine), hostileEvent, "serialized release diagnostic changed event fields");
assert.equal(hostileEvent.event, "release.test.failed", "release diagnostic event name changed");
assert(hostileEvent.error.length <= 96, "release diagnostic event error exceeded its bound");
assert(!hostileLine.includes(npmToken) && !hostileLine.includes("synthetic-user:synthetic-password"),
  "release diagnostic event exposed token or URL credentials");
assert.throws(() => releaseDiagnosticEvent("Invalid Event", "error"), /event name is invalid/,
  "release diagnostic accepted an unsafe event name");
assert.equal(releaseCommandLabel("/private/tooling/git", ["fetch", "origin", "main"]), "git fetch");
const failure = releaseCommandFailure("/private/tooling/npm", ["publish", "--registry-auth=synthetic-secret"], {
  status: 1,
  stderr: `Bearer ${["eyJ", "header", "payload", "signature"].join(".")}\n${syntheticHome}`,
});
assert(failure.startsWith("npm publish failed:"), "release command failure omitted the bounded command label");
assert(!failure.includes("--registry-auth") && !failure.includes("header.payload") && !failure.includes("synthetic-user"),
  "release command failure exposed arguments, bearer material, or a home path");
const syntaxCheckSource = readFileSync(fileURLToPath(new URL("../scripts/syntax-check.mjs", import.meta.url)), "utf8");
assert(syntaxCheckSource.includes("releaseDiagnostic(error?.stack || error, 2000)"),
  "syntax-check stopped routing parser stacks through portable log redaction");
console.log("release diagnostic redaction test ok");
