import { createHash } from "node:crypto";
import { verifyPortableAcceptance } from "../.github/scripts/verify-release-acceptance.mjs";
import { packProject, verifyAcceptanceRecord, verifyTarball } from "./release-acceptance.mjs";
import { PUBLISHED_PACKAGE_SCRIPT_NAMES } from "../src/shared/published-package.mjs";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { prepareHardenedNpm } from "../src/local/deploy/hardened-npm.mjs";
import { createHardenedNpmLauncher } from "../src/local/deploy/hardened-npm.mjs";
import { nestedNpmEnvironment } from "../src/local/deploy/npm.mjs";
import { validateNpmAudit } from "../src/local/deploy/npm.mjs";
import { releaseDiagnostic } from "./release-diagnostic.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const COMMAND_TIMEOUT_MS = 10 * 60 * 1000;
const FORBIDDEN_CONTROL_PACKAGES = new Set(["wrangler", "miniflare", "cf"]);

export async function verifyCurrentConsumerPackage(options = {}) {
  const projectRoot = resolve(options.root || root);
  const temp = mkdtempSync(join(tmpdir(), "mbm-consumer-security-"));
  let result = null;
  let primaryError = null;
  try {
    const npmRuntime = options.npmRuntime || await securityNpmRuntime(temp, options);
    let pack;
    const metadata = packProject(projectRoot, temp, {
      npmCli: npmRuntime.cli,
      env: options.env,
      onPacked(record) { pack = record; },
    });
    if (options.verifyAcceptance) {
      const { acceptance } = verifyPortableAcceptance(projectRoot, [pack]);
      verifyAcceptanceRecord(acceptance, metadata);
    }
    result = await verifyConsumerTarball(join(temp, metadata.filename), {
      ...options, npmRuntime, metadata,
      tempRoot: temp,
    });
  } catch (error) {
    primaryError = error;
  }
  const cleanupError = removeTemporaryTree(temp);
  throwIfCleanupFailed(primaryError, cleanupError, "consumer package verification failed and temporary cleanup was incomplete");
  return result;
}

export async function verifyConsumerTarball(tarball, options = {}) {
  const { package_name: packageName, package_version: packageVersion } = options.metadata;
  if (packageName !== "machine-bridge-mcp" || !packageVersion) throw new Error("consumer package identity is invalid");
  const canonicalTarball = canonicalConsumerTarballPath(tarball);
  const ownTemp = !options.tempRoot;
  const temp = options.tempRoot || mkdtempSync(join(tmpdir(), "mbm-consumer-tarball-"));
  const consumer = join(temp, "consumer-install");
  let result = null;
  try {
    const npmRuntime = options.npmRuntime || await securityNpmRuntime(temp, options);
    mkdirSync(consumer, { recursive: true });
    const consumerRoot = realpathSync(consumer);
    const fixtureTarball = join(consumerRoot, "accepted-package.tgz");
    const tarballBytes = verifyTarball(canonicalTarball, options.metadata);
    writeFileSync(fixtureTarball, tarballBytes, { mode: 0o600, flag: "wx" });
    writeFileSync(join(consumerRoot, "package.json"), `${JSON.stringify({
      name: "machine-bridge-mcp-consumer-fixture",
      version: "1.0.0",
      private: true,
    }, null, 2)}\n`);
    runNpm(npmRuntime, [
      "install",
      "--dry-run=false",
      "--workspaces=false",
      "--global=false",
      "--prefix", consumerRoot,
      "--ignore-scripts",
      "--include=optional",
      "--package-lock=true",
      "--package-lock-only=false",
      "--save=true",
      "--save-exact",
      fixtureTarball,
    ], consumerRoot, options.env);

    const installedManifest = parseJson(readFileSync(join(consumerRoot, "node_modules", packageName, "package.json"), "utf8"), "installed package manifest");
    if (installedManifest.name !== packageName || installedManifest.version !== packageVersion) {
      throw new Error("consumer installation package identity does not match the packed tarball");
    }
    validateConsumerManifest(installedManifest);
    const lock = parseJson(readFileSync(join(consumerRoot, "package-lock.json"), "utf8"), "consumer lock");
    if (lock.packages?.[`node_modules/${packageName}`]?.integrity !== options.metadata.integrity) {
      throw new Error("installed consumer package does not match the verified tarball SRI");
    }

    const audit = runNpm(npmRuntime, ["audit", "--workspaces=false", "--global=false", "--prefix", consumerRoot, "--omit=dev", "--audit-level=low", "--json"], consumerRoot, options.env, true);
    const auditSummary = validateConsumerAudit(parseJson(audit.stdout, "consumer npm audit output"), audit.status);
    runNpm(npmRuntime, ["audit", "signatures", "--workspaces=false", "--global=false", "--prefix", consumerRoot], consumerRoot, options.env);
    const tree = parseJson(runNpm(npmRuntime, ["ls", "--long", "--workspaces=false", "--global=false", "--prefix", consumerRoot, "--all", "--json"], consumerRoot, options.env).stdout, "consumer npm dependency tree");
    const treeSummary = validateConsumerTree(tree, { packageName, packageVersion });
    const sbom = parseJson(runNpm(npmRuntime, ["sbom", "--workspaces=false", "--global=false", "--prefix", consumerRoot, "--sbom-format", "cyclonedx"], consumerRoot, options.env).stdout, "consumer CycloneDX SBOM");
    const sbomSummary = validateConsumerSbom(sbom, { packageName, packageVersion });
    result = Object.freeze({
      package: `${packageName}@${packageVersion}`,
      tarball_sha256: createHash("sha256").update(tarballBytes).digest("hex"),
      integrity: options.metadata.integrity,
      audit: auditSummary,
      dependencies: treeSummary.dependencies,
      sbom_components: sbomSummary.components,
    });
  } catch (error) {
    if (!ownTemp) throw error;
    const cleanupError = removeTemporaryTree(temp);
    throwIfCleanupFailed(error, cleanupError, "consumer tarball verification failed and temporary cleanup was incomplete");
  }
  if (ownTemp) {
    const cleanupError = removeTemporaryTree(temp);
    if (cleanupError) throw cleanupError;
  }
  return result;
}

export function validateConsumerManifest(manifest) {
  const scripts = manifest.scripts || {};
  if (Object.keys(scripts).length !== PUBLISHED_PACKAGE_SCRIPT_NAMES.length
      || PUBLISHED_PACKAGE_SCRIPT_NAMES.some((name) => !Object.hasOwn(scripts, name) || !nonEmptyString(scripts[name]))) {
    throw new Error("installed consumer manifest has unexpected scripts");
  }
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    for (const name of FORBIDDEN_CONTROL_PACKAGES) {
      if (Object.hasOwn(manifest[field] || {}, name)) throw new Error(`installed consumer manifest declares private control-plane package ${name}`);
    }
  }
}

export function canonicalConsumerTarballPath(value) {
  const candidate = resolve(String(value || ""));
  let info;
  try { info = lstatSync(candidate); }
  catch (error) { throw new Error(`consumer tarball is unavailable: ${releaseDiagnostic(error?.message || error, 600)}`); }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error("consumer tarball must be a non-symlink regular file");
  }
  const canonical = realpathSync(candidate);
  const canonicalInfo = lstatSync(canonical);
  if (canonicalInfo.isSymbolicLink() || !canonicalInfo.isFile()) {
    throw new Error("consumer tarball canonical path must be a regular file");
  }
  return canonical;
}

export function validateConsumerAudit(report, exitCode = 0) {
  return validateNpmAudit(report, exitCode);
}

export function validateConsumerTree(tree, options = {}) {
  if (!tree || typeof tree !== "object" || Array.isArray(tree)) throw new Error("consumer dependency tree must be an object");
  if (tree.problems !== undefined && (!Array.isArray(tree.problems) || tree.problems.length)) {
    throw new Error("consumer dependency tree contains invalid dependency edges");
  }
  const found = [];
  visitTree(tree.dependencies, found, 0, tree);
  const expected = found.filter((item) => item.name === options.packageName && item.version === options.packageVersion);
  if (expected.length !== 1) throw new Error("consumer dependency tree does not contain exactly one packed package");
  for (const item of found) {
    if (FORBIDDEN_CONTROL_PACKAGES.has(item.name)) {
      throw new Error(`consumer dependency tree contains private control-plane package ${item.name}`);
    }
    if (item.name === "undici" && vulnerableUndici(item.version)) {
      throw new Error(`consumer dependency tree contains vulnerable undici ${item.version}`);
    }
    if (item.name === "sharp" && compareNumericVersion(item.version, "0.35.5") < 0) {
      throw new Error(`consumer dependency tree contains unsupported sharp ${item.version}`);
    }
  }
  return Object.freeze({ dependencies: found.length });
}

export function validateConsumerSbom(document, options = {}) {
  if (!document || typeof document !== "object" || Array.isArray(document)
      || document.bomFormat !== "CycloneDX" || document.specVersion !== "1.5") {
    throw new Error("consumer SBOM must be CycloneDX 1.5");
  }
  if (!Array.isArray(document.components) || document.components.length < 1 || document.components.length > 10_000) {
    throw new Error("consumer SBOM components must be a non-empty bounded array");
  }
  if (!Array.isArray(document.dependencies) || document.dependencies.length < 1 || document.dependencies.length > 20_000) {
    throw new Error("consumer SBOM dependencies must be a non-empty bounded array");
  }
  if (document.components.some((item) => !nonEmptyString(item?.name) || !nonEmptyString(item?.version))) {
    throw new Error("consumer SBOM component names and versions must be non-empty strings");
  }
  const matches = document.components.filter((item) => item?.name === options.packageName && item?.version === options.packageVersion);
  if (matches.length !== 1) throw new Error("consumer SBOM does not contain exactly one packed package component");
  const packageReference = matches[0]["bom-ref"];
  const rootReference = document.metadata?.component?.["bom-ref"];
  const references = new Set([rootReference, ...document.components.map((item) => item["bom-ref"])]);
  if ([...references].some((reference) => !nonEmptyString(reference)) || references.size !== document.components.length + 1) {
    throw new Error("consumer SBOM component references are missing or duplicated");
  }
  const dependencyByReference = new Map();
  for (const dependency of document.dependencies) {
    const reference = dependency?.ref;
    if (!nonEmptyString(reference) || !references.has(reference) || dependencyByReference.has(reference) || !Array.isArray(dependency?.dependsOn)
        || dependency.dependsOn.some((item) => !nonEmptyString(item) || !references.has(item))
        || new Set(dependency.dependsOn).size !== dependency.dependsOn.length) {
      throw new Error("consumer SBOM dependency graph contains an invalid reference");
    }
    dependencyByReference.set(reference, dependency.dependsOn);
  }
  if (dependencyByReference.size !== references.size
      || [...references].some((reference) => !dependencyByReference.has(reference))) {
    throw new Error("consumer SBOM dependency graph omits a component reference");
  }
  if (!dependencyByReference.get(rootReference)?.includes(packageReference)) {
    throw new Error("consumer SBOM does not connect the fixture root to the packed package");
  }
  for (const component of document.components) {
    const { name, version } = component;
    if (FORBIDDEN_CONTROL_PACKAGES.has(name)) throw new Error(`consumer SBOM contains private control-plane package ${name}`);
    if (name === "undici" && vulnerableUndici(version)) throw new Error(`consumer SBOM contains vulnerable undici ${version}`);
    if (name === "sharp" && compareNumericVersion(version, "0.35.5") < 0) {
      throw new Error(`consumer SBOM contains unsupported sharp ${version}`);
    }
  }
  return Object.freeze({ components: document.components.length });
}

function visitTree(dependencies, found, depth, parent) {
  if (dependencies === undefined) return;
  if (!dependencies || typeof dependencies !== "object" || Array.isArray(dependencies)) {
    throw new Error("consumer dependency tree contains an invalid dependency map");
  }
  if (depth > 64 || found.length > 20_000) throw new Error("consumer dependency tree exceeds its traversal limit");
  for (const [name, value] of Object.entries(dependencies)) {
    // npm ls emits {} for absent optional edges; --long exposes their parent declarations.
    if (isRecord(value) && Object.keys(value).length === 0 && declaredOptionalDependency(parent, name)) continue;
    if (!isRecord(value) || !nonEmptyString(value.version)) {
      throw new Error("consumer dependency tree contains an invalid dependency entry");
    }
    found.push({ name, version: value.version });
    if (found.length > 20_000) throw new Error("consumer dependency tree exceeds its traversal limit");
    visitTree(value.dependencies, found, depth + 1, value);
  }
}

function vulnerableUndici(version) {
  const parsed = stableNumericVersion(version);
  if (!parsed) throw new Error("consumer security evidence contains an invalid or prerelease undici version");
  const major = parsed[0];
  if (major < 6) return true;
  if (major === 6) return compareNumericVersion(version, "6.28.0") < 0;
  if (major === 7) return compareNumericVersion(version, "7.29.0") < 0;
  if (major === 8) return compareNumericVersion(version, "8.9.0") < 0;
  return false;
}

function compareNumericVersion(left, right) {
  const a = stableNumericVersion(left);
  const b = stableNumericVersion(right);
  if (!a || !b) return -1;
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return 0;
}

function isRecord(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
function declaredOptionalDependency(parent, name) {
  const optional = parent?.optionalDependencies;
  if (isRecord(optional) && Object.hasOwn(optional, name) && nonEmptyString(optional[name])) return true;
  const peers = parent?.peerDependencies;
  const metadata = parent?.peerDependenciesMeta;
  return isRecord(peers) && Object.hasOwn(peers, name) && nonEmptyString(peers[name])
    && isRecord(metadata) && Object.hasOwn(metadata, name) && isRecord(metadata[name]) && metadata[name].optional === true;
}
function nonEmptyString(value) { return typeof value === "string" && value.length > 0; }

function stableNumericVersion(value) {
  if (typeof value !== "string") return null;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value);
  if (!match) return null;
  const numbers = match.slice(1).map(Number);
  return numbers.every(Number.isSafeInteger) ? numbers : null;
}

function runNpm(npmRuntime, args, cwd, environment, allowFailure = false) {
  const result = spawnSync(process.execPath, [npmRuntime.cli, ...args], {
    cwd,
    env: nestedNpmEnvironment(environment || process.env, { bin: npmRuntime.bin }),
    encoding: "utf8",
    maxBuffer: MAX_OUTPUT_BYTES,
    timeout: COMMAND_TIMEOUT_MS,
    killSignal: "SIGKILL",
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (!allowFailure && result.status !== 0) throw new Error(`npm ${args[0]} failed: ${bounded(result.stderr || result.stdout)}`);
  return result;
}

async function securityNpmRuntime(temp, options) {
  const explicit = String(options.npmCli || "").trim();
  const cli = explicit || (await prepareHardenedNpm(join(temp, "hardened-npm"), options.hardenedNpm || {})).cli;
  return Object.freeze({ cli, bin: createHardenedNpmLauncher(temp, cli) });
}

function parseJson(value, label) {
  try { return JSON.parse(String(value)); } catch { throw new Error(`${label} is not valid JSON`); }
}

function bounded(value) {
  return releaseDiagnostic(value, 1200);
}

function removeTemporaryTree(directory) {
  try {
    rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    return null;
  } catch (error) {
    return error;
  }
}

function throwIfCleanupFailed(primaryError, cleanupError, message) {
  if (primaryError && cleanupError) throw new AggregateError([primaryError, cleanupError], message);
  if (primaryError) throw primaryError;
  if (cleanupError) throw cleanupError;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length && args[0] !== "--verify-acceptance")) throw new Error("invalid consumer verification arguments");
  const summary = await verifyCurrentConsumerPackage({ verifyAcceptance: args.length === 1 });
  process.stdout.write(`consumer package security verified: ${JSON.stringify(summary)}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) await main();
