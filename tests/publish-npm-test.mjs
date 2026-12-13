import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertNpmPublicationAuthorized,
  npmAuthenticationRequired,
  npmPrepublicationTimeoutMs,
  npmPublicationConfirmationFlag,
  npmPublicationStageTimeoutMs,
  npmPublicationUploadStdio,
  npmPublishArguments,
  publishCurrentNpmPackage,
  runNpmPublicationProcess,
} from "../scripts/publish-npm.mjs";
import { sourceDependencyTreeInstallArguments, sourceDependencyTreeInstallTimeoutMs } from "../scripts/lib/verification.mjs";

expectThrow(() => assertNpmPublicationAuthorized({ argv: ["prerelease"] }), "explicit owner authorization");
assert(
  assertNpmPublicationAuthorized({ argv: ["prerelease", npmPublicationConfirmationFlag] }).confirmation_flag
    === npmPublicationConfirmationFlag,
  "npm publication confirmation flag was not accepted",
);

const publishBase = [
  "publish", "--dry-run=false", "--workspaces=false", "--global=false",
  "--ignore-scripts=true", "--if-present=false", "--logs-max=0", "--access=public", "--tag",
];
assert(JSON.stringify(npmPublishArguments("3.0.0-beta.1", "prerelease")) === JSON.stringify([...publishBase, "beta"]), "beta publish arguments are incorrect");
assert(JSON.stringify(npmPublishArguments("3.0.0-rc.1", "prerelease")) === JSON.stringify([...publishBase, "next"]), "rc publish arguments are incorrect");
assert(JSON.stringify(npmPublishArguments("3.0.0", "stable")) === JSON.stringify([...publishBase, "latest"]), "stable publish arguments are incorrect");
expectThrow(() => npmPublishArguments("3.0.0", "prerelease"), "requires a dev, beta, or rc");
expectThrow(() => npmPublishArguments("3.0.0-beta.1", "stable"), "without a prerelease suffix");
assert(npmPublicationUploadStdio({ interactiveTty: true }) === "inherit"
  && npmPublicationUploadStdio({ interactiveTty: false }) === "pipe"
  && npmPublicationUploadStdio({ interactiveTty: true, capture: true }) === "pipe",
"npm publication upload TTY selection is incorrect");
assert(npmAuthenticationRequired({ status: 1, stderr: "npm error code EOTP\nAuthenticate your account at https://example.invalid/auth/cli/secret" })
  && !npmAuthenticationRequired({ status: 1, stderr: "npm error code E404" }),
"npm authentication-required classification is incorrect");

const projectRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const { scripts } = JSON.parse(readFileSync(join(projectRoot, "package.json"), "utf8"));
assert(scripts.prepublishOnly === [
  "node scripts/assert-publishable-manifest.mjs",
  "npm run publication:check",
  "npm run version:check",
  "node scripts/github-release.mjs --check",
].join(" && "), "npm prepublication must verify the exact GitHub release without rerunning the full test or consumer audit scripts");
const accepted = {
  required: true,
  metadata: {
    package_name: "machine-bridge-mcp",
    package_version: "3.0.0-beta.43",
    filename: "machine-bridge-mcp-3.0.0-beta.43.tgz",
    shasum: "a".repeat(40),
    integrity: `sha512-${Buffer.alloc(64, 2).toString("base64")}`,
  },
  record: { promotion_content_sha256: "b".repeat(64) },
};
const candidatePath = "/synthetic/machine-bridge-mcp-3.0.0-beta.43.tgz";
const acceptedOptions = {
  acceptance: accepted,
  prepareCandidate: () => ({ path: candidatePath, handoff: "fixture", dispose() {} }),
  lifecycleNpmCli: "/synthetic/lifecycle/npm-cli.js",
  reconciliationAttempts: 2,
  wait: async () => {},
};
const root = await mkdtemp(join(tmpdir(), "mbm-publish-fixture-"));
try {
  const manifest = join(root, "package.json");
  await writeFile(manifest, JSON.stringify({ name: accepted.metadata.package_name, version: "3.0.0" }));
  let started = false;
  await assertRejects(() => publishCurrentNpmPackage(root, "prerelease", {
    ...acceptedOptions,
    createSession() { started = true; throw new Error("heavy stage started"); },
  }), "requires a dev, beta, or rc version");
  assert(!started, "a stable manifest reached npm bootstrap through prerelease publication");
  await writeFile(manifest, JSON.stringify({ name: accepted.metadata.package_name, version: accepted.metadata.package_version }));
  await exercisePublication();
} finally {
  await rm(root, { recursive: true, force: true });
}

async function exercisePublication() {
const invocations = [];
let publicationReads = 0;
const published = await publishCurrentNpmPackage(root, "prerelease", {
  ...acceptedOptions,
  npmCli: "/synthetic/hardened/npm-cli.js",
  capture: true,
  env: {
    PATH: "/example/bin",
    NPM_CONFIG_DRY_RUN: "true",
    MBM_PREPUBLICATION_CANDIDATE: "stale",
    NPM_CONFIG_WORKSPACES: "true",
    npm_config_registry: "https://registry.example.test",
  },
  run(command, args, options) {
    invocations.push({ command, args, options });
    return successfulStage(args);
  },
  readPublished() {
    publicationReads += 1;
    return publicationReads === 1 ? null : publishedRecord();
  },
});
assert(published.tag === "beta" && published.shasum === accepted.metadata.shasum,
  "npm publication did not retain accepted artifact identity");
assert(invocations.length === 4, "npm publication did not separate dependency install, verification, dry-run, and exact upload stages");
const [dependencyInstall, verification, preflight, publication] = invocations;
assert(dependencyInstall.args[0] === "/synthetic/hardened/npm-cli.js"
  && JSON.stringify(dependencyInstall.args.slice(1)) === JSON.stringify(sourceDependencyTreeInstallArguments(root))
  && dependencyInstall.options.stdio === "pipe"
  && dependencyInstall.options.timeout === sourceDependencyTreeInstallTimeoutMs,
"npm publication did not rebuild the exact source dependency tree through the supplied hardened CLI");
assert(verification.args[0] === "/synthetic/hardened/npm-cli.js"
  && verification.args[1] === "run"
  && verification.args.includes("prepublishOnly")
  && verification.args.includes("--ignore-scripts=false")
  && verification.args.includes("--if-present=false")
  && verification.args.includes("--logs-max=0")
  && verification.args.includes("--tag")
  && verification.args.includes("beta"),
"npm prepublication verification did not run through the supplied hardened CLI");
assert(verification.options.env.MBM_PREPUBLICATION_CANDIDATE === "fixture"
  && [dependencyInstall, preflight, publication].every((entry) => !Object.hasOwn(entry.options.env, "MBM_PREPUBLICATION_CANDIDATE")),
"staged candidate handoff must be scoped to the verified prepublication child");
assert(verification.options.timeout === npmPrepublicationTimeoutMs
  && npmPrepublicationTimeoutMs === 30 * 60 * 1000,
"npm prepublication verification lost the full-plan release deadline budget");
assert(preflight.args[1] === "publish"
  && preflight.args[2] === candidatePath
  && preflight.args.includes("--dry-run=true")
  && preflight.args.includes("--json"),
"npm publication did not validate npm's exact tarball interpretation before upload");
assert(preflight.options.timeout === npmPublicationStageTimeoutMs
  && publication.options.timeout === npmPublicationStageTimeoutMs,
"npm dry-run or upload inherited the longer full-verification deadline");
assert(publication.args[1] === "publish"
  && publication.args[2] === candidatePath
  && publication.args.includes("--ignore-scripts=true")
  && publication.args.includes("--logs-max=0")
  && publication.args.includes("--prefix")
  && publication.args.includes(root),
"npm publication did not publish the exact accepted tarball with lifecycle scripts disabled");
assert(publication.options.stdio === "pipe", "captured npm publication unexpectedly exposed raw upload output");
assert(!Object.hasOwn(publication.options.env, "NPM_CONFIG_DRY_RUN")
  && !Object.hasOwn(publication.options.env, "NPM_CONFIG_WORKSPACES")
  && publication.options.env.npm_config_registry === "https://registry.example.test",
"npm publication retained inherited execution modes or removed registry configuration");

let failedDependencyInstallCalls = 0;
await assertRejects(
  () => publishCurrentNpmPackage(root, "prerelease", {
    ...acceptedOptions,
    npmCli: "/synthetic/hardened/npm-cli.js",
    run() {
      failedDependencyInstallCalls += 1;
      return { status: 1, stdout: "", stderr: "dependency installation failed" };
    },
  }),
  "npm source dependency installation failed",
);
assert(failedDependencyInstallCalls === 1, "npm publication continued after exact dependency installation failed");

let failedVerificationCalls = 0;
await assertRejects(
  () => publishCurrentNpmPackage(root, "prerelease", {
    ...acceptedOptions,
    npmCli: "/synthetic/hardened/npm-cli.js",
    run() {
      failedVerificationCalls += 1;
      return failedVerificationCalls === 1
        ? { status: 0, stdout: "ok", stderr: "" }
        : { status: 1, stdout: "", stderr: "verification failed" };
    },
  }),
  "npm prepublication verification failed",
);
assert(failedVerificationCalls === 2, "npm publish was attempted after prepublication verification failed");

let mismatchedPreflightCalls = 0;
await assertRejects(
  () => publishCurrentNpmPackage(root, "prerelease", {
    ...acceptedOptions,
    npmCli: "/synthetic/hardened/npm-cli.js",
    run(command, args) {
      mismatchedPreflightCalls += 1;
      if (args.includes("--dry-run=true")) {
        return { status: 0, stdout: publishDryRunJson({ shasum: "f".repeat(40) }), stderr: "" };
      }
      return { status: 0, stdout: "ok", stderr: "" };
    },
  }),
  "dry-run shasum does not match",
);
assert(mismatchedPreflightCalls === 3, "npm upload was attempted after dry-run artifact identity mismatch");

const preexistingInvocations = [];
const preexisting = await publishCurrentNpmPackage(root, "prerelease", {
  ...acceptedOptions,
  npmCli: "/synthetic/hardened/npm-cli.js",
  capture: true,
  run(command, args, options) {
    preexistingInvocations.push({ command, args, options });
    return successfulStage(args);
  },
  readPublished: () => publishedRecord(),
});
assert(preexisting.alreadyPublished === true && preexistingInvocations.length === 3,
  "exact preexisting npm version was uploaded again instead of settling idempotently");

let eventualReads = 0;
const eventualPublication = await publishCurrentNpmPackage(root, "prerelease", {
  ...acceptedOptions,
  npmCli: "/synthetic/hardened/npm-cli.js",
  capture: true,
  run(command, args) { return successfulStage(args); },
  readPublished() {
    eventualReads += 1;
    if (eventualReads === 1) return null;
    if (eventualReads === 2) throw Object.assign(new Error("tag has not converged"), { code: "npm_dist_tag_mismatch" });
    return publishedRecord();
  },
});
assert(eventualPublication.recovered === false && eventualReads === 3,
  "npm publication did not wait for bounded dist-tag convergence after upload");

let recoveredReads = 0;
const recoveredPublication = await publishCurrentNpmPackage(root, "prerelease", {
  ...acceptedOptions,
  npmCli: "/synthetic/hardened/npm-cli.js",
  capture: true,
  run(command, args) {
    if (args[1] === "publish" && !args.includes("--dry-run=true")) {
      return { status: null, stdout: "", stderr: "", error: Object.assign(new Error("synthetic upload timeout"), { code: "ETIMEDOUT" }) };
    }
    return successfulStage(args);
  },
  readPublished() {
    recoveredReads += 1;
    return recoveredReads === 1 ? null : publishedRecord();
  },
});
assert(recoveredPublication.recovered === true
  && recoveredPublication.recoveryWarning.includes("registry now exposes the exact accepted bytes"),
"ambiguous npm upload was not reconciled to the exact registry artifact");

await assertRejects(
  () => publishCurrentNpmPackage(root, "prerelease", {
    ...acceptedOptions,
    npmCli: "/synthetic/hardened/npm-cli.js",
    run(command, args) {
      if (args[1] === "publish" && !args.includes("--dry-run=true")) {
        return { status: null, stdout: "", stderr: "", error: Object.assign(new Error("synthetic upload timeout"), { code: "ETIMEDOUT" }) };
      }
      return successfulStage(args);
    },
    readPublished: () => null,
  }),
  "publication outcome is ambiguous",
);

const challengeId = "synthetic-private-cli-challenge-123456789";
let authError = null;
try {
  await publishCurrentNpmPackage(root, "prerelease", {
    ...acceptedOptions,
    npmCli: "/synthetic/hardened/npm-cli.js",
    interactiveTty: false,
    run(command, args, options) {
      if (args[1] === "publish" && !args.includes("--dry-run=true")) {
        assert(options.stdio === "pipe", "non-TTY npm upload did not capture the authentication challenge");
        return {
          status: 1,
          stdout: "",
          stderr: `npm error code EOTP\nAuthenticate your account at https://www.npmjs.com/auth/cli/${challengeId}?state=synthetic-state`,
        };
      }
      return successfulStage(args);
    },
    readPublished: () => null,
  });
} catch (error) { authError = error; }
assert(authError?.code === "EOTP" && String(authError.message).includes("real owner TTY")
  && !String(authError.message).includes(challengeId) && !String(authError.message).includes("synthetic-state"),
"npm authentication failure was not converted into a privacy-safe actionable recovery result");

let mismatchCalls = 0;
await assertRejects(
  () => publishCurrentNpmPackage(root, "prerelease", {
    ...acceptedOptions,
    npmCli: "/synthetic/hardened/npm-cli.js",
    run(command, args) { mismatchCalls += 1; return successfulStage(args); },
    readPublished: () => publishedRecord({ shasum: "f".repeat(40) }),
  }),
  "does not match the exact accepted candidate",
);
assert(mismatchCalls === 3, "npm upload was attempted after detecting an immutable registry mismatch");

let acceptanceNpmCli = "";
let implicitAcceptanceRuns = 0;
let acceptanceSessionDisposed = false;
const lifecycleBin = join(tmpdir(), "mbm-synthetic-npm-bin");
const implicitAcceptance = await publishCurrentNpmPackage(root, "prerelease", {
  ...acceptedOptions,
  acceptance: undefined,
  createSession: async () => ({
    cli: "/synthetic/hardened/npm-cli.js", bin: lifecycleBin,
    dispose() { acceptanceSessionDisposed = true; },
  }),
  capture: true,
  verifyAcceptance(repository, options) {
    assert(repository === root, "npm publication acceptance verification escaped the repository root");
    acceptanceNpmCli = options.npmCli;
    assert(options.env.PATH.startsWith(lifecycleBin), "acceptance lost the session npm launcher");
    return accepted;
  },
  prepareCandidate(repository, acceptance, options) {
    assert(options.env.PATH.startsWith(lifecycleBin), "candidate preparation lost the session npm launcher");
    return { path: candidatePath, dispose() {} };
  },
  run(command, args, options) {
    assert(options.env.PATH.startsWith(lifecycleBin), "npm lifecycle stage escaped the session npm launcher");
    implicitAcceptanceRuns += 1;
    return successfulStage(args);
  },
  readPublished: () => publishedRecord(),
});
assert(implicitAcceptance.alreadyPublished === true
  && acceptanceNpmCli === "/synthetic/hardened/npm-cli.js"
  && implicitAcceptanceRuns === 3 && acceptanceSessionDisposed,
"npm publication acceptance revalidation did not use the hardened npm session after exact dependency installation");

const cleanupPrivatePath = process.env.HOME ? `${process.env.HOME}/private-cleanup-artifact` : "/Users/example/private-cleanup-artifact";
const cleanupFailure = await publishCurrentNpmPackage(root, "prerelease", {
  ...acceptedOptions,
  capture: true,
  createSession: async () => ({
    cli: "/synthetic/hardened/npm-cli.js",
    dispose() { throw new Error(`synthetic temporary cleanup failure at ${cleanupPrivatePath}`); },
  }),
  run(command, args) { return successfulStage(args); },
  readPublished: (() => {
    let reads = 0;
    return () => (++reads === 1 ? null : publishedRecord());
  })(),
});
assert(cleanupFailure.cleanupWarning.includes("synthetic temporary cleanup failure"),
  "successful npm publication was incorrectly converted into failure by temporary cleanup");
assert(!cleanupFailure.cleanupWarning.includes(cleanupPrivatePath) && cleanupFailure.cleanupWarning.includes("<home>"),
  "successful npm publication cleanup warning leaked a local home path");
await assertRejects(
  () => publishCurrentNpmPackage(root, "prerelease", {
    ...acceptedOptions,
    createSession: async () => ({
      cli: "/synthetic/hardened/npm-cli.js",
      dispose() { throw new Error("synthetic temporary cleanup failure"); },
    }),
    run() { return { status: 1, stdout: "", stderr: "publish failed" }; },
  }),
  "npm publication failed and temporary cleanup was incomplete",
);

await testPublicationTimeoutTerminatesDescendants();
}

function successfulStage(args) {
  return args.includes("--dry-run=true")
    ? { status: 0, stdout: publishDryRunJson(), stderr: "" }
    : { status: 0, stdout: "ok", stderr: "" };
}

function publishedRecord(overrides = {}) {
  return {
    version: accepted.metadata.package_version,
    integrity: accepted.metadata.integrity,
    shasum: accepted.metadata.shasum,
    distTag: "beta",
    publishedAt: "2026-08-06T00:00:00.000Z",
    ...overrides,
  };
}

function publishDryRunJson(overrides = {}) {
  const record = {
    name: accepted.metadata.package_name,
    version: accepted.metadata.package_version,
    filename: accepted.metadata.filename,
    shasum: accepted.metadata.shasum,
    integrity: accepted.metadata.integrity,
    ...overrides,
  };
  return JSON.stringify({ [accepted.metadata.package_name]: record });
}

async function testPublicationTimeoutTerminatesDescendants() {
  const fixtureRoot = await mkdtemp(join(tmpdir(), "mbm-publish-timeout-tree-"));
  const marker = join(fixtureRoot, "descendant-ran");
  const fixture = join(fixtureRoot, "fixture.mjs");
  const descendant = [
    "const { writeFileSync } = require('node:fs');",
    "process.on('SIGTERM', () => {});",
    "const control = process.env.MBM_PUBLISH_TIMEOUT_CONTROL === 'true';",
    "setTimeout(() => { writeFileSync(process.argv[1], 'ran'); if (control) process.exit(0); }, control ? 50 : 3000);",
    "setTimeout(() => process.exit(0), 4000);",
    "process.send('ready');",
  ].join(" ");
  try {
    await writeFile(fixture, [
      "import { spawn } from 'node:child_process';",
      "process.on('SIGTERM', () => {});",
      `const child = spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}, process.env.MBM_PUBLISH_TIMEOUT_MARKER], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });`,
      "child.on('message', message => { if (message === 'ready') console.log('descendant-ready'); });",
      "child.on('error', () => process.exit(1));",
      "child.on('exit', code => process.exit(code ?? 1));",
      "setTimeout(() => process.exit(1), 5000);",
    ].join("\n"));
    const options = {
      cwd: root,
      env: { ...process.env, MBM_PUBLISH_TIMEOUT_MARKER: marker },
      stdio: "pipe",
      maxBuffer: 1024 * 1024,
    };
    const control = await runNpmPublicationProcess(process.execPath, [fixture], {
      ...options,
      env: { ...options.env, MBM_PUBLISH_TIMEOUT_CONTROL: "true" },
      timeout: 10_000,
    });
    assert(control.status === 0 && !control.error
      && control.stdout.includes("descendant-ready\n") && existsSync(marker),
    "publication descendant readiness/effect control did not execute");
    await rm(marker);

    const result = await runNpmPublicationProcess(process.execPath, [fixture], {
      ...options,
      env: { ...options.env, MBM_PUBLISH_TIMEOUT_CONTROL: "false" },
      timeout: 2000,
    });
    // Both fixtures have independent finite lifetimes, including assertion failure.
    await new Promise((resolvePromise) => { setTimeout(resolvePromise, 4100); });
    assert(result.stdout.includes("descendant-ready\n"),
      "publication timeout fixture never reached resistant descendant readiness");
    assert(result.error?.code === "ETIMEDOUT" && result.signal === "SIGKILL",
      "publication process-tree timeout did not settle as an explicit hard deadline");
    assert(!existsSync(marker),
      "publication timeout returned while a resistant npm lifecycle descendant could still continue work");
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
}

console.log("npm publication command test ok");
function expectThrow(callback, expected) { try { callback(); } catch (error) { if (String(error?.message || error).includes(expected)) return; throw error; } throw new Error(`expected throw containing: ${expected}`); }
function assert(condition, message) { if (!condition) throw new Error(message); }
async function assertRejects(callback, expected) { try { await callback(); } catch (error) { if (String(error?.message || error).includes(expected)) return; throw error; } throw new Error(`expected rejection containing: ${expected}`); }
