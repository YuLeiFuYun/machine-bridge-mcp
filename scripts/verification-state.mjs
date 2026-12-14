import { createHash } from "node:crypto";
import { requiredScenarios, nativeBuild } from "./lib/check-evidence.mjs";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { captureCoverageGeneration } from "./lib/verification.mjs";
import { replaceFileAtomicallySync } from "../src/local/core/exclusive-file.mjs";
import { readBoundedRegularFileWithInfoSync } from "../src/local/core/secure-file.mjs";

const RECEIPT_SCHEMA_VERSION = 2;
const RECEIPT_MAX_BYTES = 16 * 1024;
export const FULL_VERIFICATION_RECEIPT_MAX_AGE_MS = 6 * 60 * 60 * 1000;

const VERIFIED_SOURCE_GENERATION_OPTIONS = {
  roots: ["src", "scripts", "tests", "browser-extension", ".github", "docs", "bin", "native", "toolchain", "release-acceptance", "release-soak"],
  files: [
    "package.json", "package-lock.json", "tsconfig.json", "tsconfig.local.json", "wrangler.jsonc", "eslint.config.mjs",
    "cloudflare.config.ts", "wrangler.config.ts", "workflow-bundle.json", ".machine-bridge/agent.json",
    ".npmrc", ".node-version", ".nvmrc", ".gitattributes", ".gitignore", ".privacy-denylist", ".privacy-denylist.example",
    "mbm", "mbm.cmd", "README.md", "CHANGELOG.md", "CONTRIBUTING.md", "SECURITY.md", "LICENSE",
    "CODE_OF_CONDUCT.md", "GOVERNANCE.md", "SUPPORT.md", "AGENTS.md",
  ],
};

// Derive both identities from one source read. Only the run watches generated
// candidate state, which preparation itself must be allowed to replace.
export function captureVerificationRunGeneration(root, source = captureVerifiedSourceGeneration(root)) {
  const candidate = captureCoverageGeneration(root, { roots: [".release-candidate"], files: [] });
  return createHash("sha256").update(source).update(candidate).digest("hex");
}

export function captureVerifiedSourceGeneration(root) {
  return captureCoverageGeneration(root, VERIFIED_SOURCE_GENERATION_OPTIONS);
}

export function fullVerificationReceiptPath(root) {
  return join(root, ".project-local", "full-verification.json");
}

export function clearFullVerificationReceipt(root) {
  rmSync(fullVerificationReceiptPath(root), { force: true });
}

export function writeFullVerificationReceipt(root, generation, options = {}) {
  if (!/^[0-9a-f]{64}$/.test(String(generation || ""))) throw new TypeError("full verification generation must be a SHA-256 digest");
  const pkg = readPackage(root);
  const verifiedAtMs = Number(options.now ?? Date.now());
  if (!Number.isFinite(verifiedAtMs)) throw new TypeError("full verification receipt timestamp must be finite");
  const current = captureVerifiedSourceGeneration(root);
  if (current !== generation || options.runGeneration !== captureVerificationRunGeneration(root, current)) {
    throw staleReceiptError("verification inputs changed before receipt creation");
  }
  assertCompleteEvidence(options.scenarios, options.skipped, options.notApplicable);
  const receipt = {
    schema_version: RECEIPT_SCHEMA_VERSION,
    mode: "full",
    generation_sha256: generation,
    run_generation_sha256: options.runGeneration,
    executed_scenarios: [...options.scenarios],
    not_applicable: [...options.notApplicable],
    package_name: pkg.name,
    package_version: pkg.version,
    node_version: process.version,
    platform: process.platform,
    arch: process.arch,
    verified_at: new Date(verifiedAtMs).toISOString(),
    skipped_tasks: [],
  };
  const path = fullVerificationReceiptPath(root);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  replaceFileAtomicallySync(path, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  return receipt;
}

export function assertFreshFullVerificationReceipt(root, options = {}) {
  const path = fullVerificationReceiptPath(root);
  let receipt;
  try {
    const snapshot = readBoundedRegularFileWithInfoSync(path, RECEIPT_MAX_BYTES, "full verification receipt", {
      verifyPathIdentity: true,
      rejectMultipleLinks: true,
    });
    receipt = JSON.parse(snapshot.buffer.toString("utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") throw staleReceiptError("full verification receipt is missing");
    throw staleReceiptError(`full verification receipt is unreadable or invalid: ${error.message}`);
  }
  const pkg = readPackage(root);
  const generation = (options.captureGeneration || captureVerifiedSourceGeneration)(root);
  const now = Number(options.now ?? Date.now());
  const verifiedAt = typeof receipt?.verified_at === "string" ? Date.parse(receipt.verified_at) : NaN;
  const maximumAgeMs = Number(options.maximumAgeMs ?? FULL_VERIFICATION_RECEIPT_MAX_AGE_MS);
  const original = options.expectedReceipt;
  const valid = receipt?.schema_version === RECEIPT_SCHEMA_VERSION
    && receipt?.mode === "full"
    && receipt?.generation_sha256 === generation
    && typeof receipt.run_generation_sha256 === "string" && /^[a-f0-9]{64}$/.test(receipt.run_generation_sha256)
    && (!original || (original.generation_sha256 === receipt.generation_sha256
      && original.run_generation_sha256 === receipt.run_generation_sha256 && original.verified_at === receipt.verified_at))
    && receipt?.package_name === pkg.name
    && receipt?.package_version === pkg.version
    && receipt?.node_version === process.version
    && receipt?.platform === process.platform
    && receipt?.arch === process.arch
    && Number.isFinite(verifiedAt) && new Date(verifiedAt).toISOString() === receipt.verified_at
    && Number.isFinite(now)
    && Number.isFinite(maximumAgeMs)
    && maximumAgeMs >= 0
    && now >= verifiedAt
    && now - verifiedAt <= maximumAgeMs;
  if (!valid) throw staleReceiptError("full verification receipt does not match the current source, runtime, or freshness window");
  assertCompleteEvidence(receipt.executed_scenarios, receipt.skipped_tasks, receipt.not_applicable);
  return receipt;
}

function assertCompleteEvidence(scenarios, skipped, notApplicable) {
  if (!Array.isArray(skipped) || skipped.length || !Array.isArray(scenarios)
      || scenarios.length !== requiredScenarios.length || !requiredScenarios.every((id, i) => scenarios[i] === id)
      || !Array.isArray(notApplicable) || notApplicable.length > 1
      || (notApplicable.length && (process.platform === "darwin" || notApplicable[0] !== nativeBuild))) {
    throw staleReceiptError("full verification evidence incomplete or required checks skipped");
  }
}

function readPackage(root) {
  return JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
}

function staleReceiptError(reason) {
  const error = new Error(`${reason}; run npm run check:full on the frozen tree before release:candidate`);
  error.code = "MBM_FULL_VERIFICATION_REQUIRED";
  return error;
}
