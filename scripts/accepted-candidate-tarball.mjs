import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { readBoundedRegularFileSync } from "../src/local/core/secure-file.mjs";
import { CANDIDATE_MANIFEST_SCHEMA_VERSION, validateCandidateManifest } from "./release-candidate-manifest.mjs";
import { verifyPortableAcceptance } from "../.github/scripts/verify-release-acceptance.mjs";
import { captureVerifiedSourceGeneration } from "./verification-state.mjs";
import { parseReleaseVersion } from "./release-channel.mjs";
import { packageInventory, packProject, verifyAcceptanceRecord, verifyCurrentReleaseAcceptance, verifyTarball } from "./release-acceptance.mjs";
import { computePromotionContentDigest } from "./promotion-digest.mjs";

const MAX_CANDIDATE_MANIFEST_BYTES = 64 * 1024;

const ticket = Symbol("publication-pack");
export const prepublicationKey = "MBM_PREPUBLICATION_CANDIDATE";

function assertGeneration(root, generation) {
  if (captureVerifiedSourceGeneration(root) !== generation) {
    throw new Error("publication source changed during acceptance verification");
  }
}

// A ticket lives only in this process, for this verification and staging pair.
// Never persist the ticket or resolve an artifact from the checkout by default.
export function verifyPublicationAcceptance(repositoryRoot, { npmCli, env = process.env }) {
  const root = resolve(repositoryRoot);
  const generation = captureVerifiedSourceGeneration(root);
  let packed;
  let bytes;
  const acceptance = verifyCurrentReleaseAcceptance(root, {
    npmCli, env,
    onPacked(value) { packed = value; },
    onVerified(value) { bytes = value; },
  });
  verifyPortableAcceptance(root, [packed]);
  assertGeneration(root, generation);
  return Object.freeze({
    ...acceptance,
    metadata: Object.freeze(acceptance.metadata),
    record: Object.freeze(acceptance.record),
    [ticket](repository, cli) {
      if (!bytes || root !== repository || cli !== npmCli) throw new Error("invalid or consumed publication ticket");
      const retained = { bytes, generation, packed };
      bytes = null;
      return retained;
    },
  });
}

// prepublishOnly runs in a different process. Accept only an opaque, local
// staging identifier, never a caller-provided path or digest as proof.
export function verifyPrepublicationCandidate(repositoryRoot, env = process.env) {
  const marker = env[prepublicationKey];
  const match = /^(mbm-accepted-candidate-[A-Za-z0-9]{6}):([0-9a-f]{64})$/.exec(marker);
  if (!match || env.npm_lifecycle_event !== "prepublishOnly" || !["run", "run-script"].includes(env.npm_command)
      || !env.npm_execpath) throw new Error("invalid prepublication handoff");
  const [, directory, generation] = match;
  const root = resolve(repositoryRoot);
  assertGeneration(root, generation);
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  if (pkg.name !== "machine-bridge-mcp") throw new Error("invalid prepublication package name");
  const version = parseReleaseVersion(pkg.version).raw;
  const filename = `${pkg.name}-${version}.tgz`;
  const files = packageInventory(root, env.npm_execpath, env, pkg.name);
  const { acceptance } = verifyPortableAcceptance(root, [{ name: pkg.name, version, filename, files }]);
  const directoryPath = join(realpathSync(tmpdir()), directory);
  const path = join(directoryPath, filename);
  const parent = lstatSync(directoryPath);
  const file = lstatSync(path);
  if (!parent.isDirectory() || !file.isFile() || realpathSync(directoryPath) !== directoryPath
      || (process.platform !== "win32" && (parent.uid !== process.getuid() || file.uid !== process.getuid()
        || (parent.mode & 0o077) !== 0 || (file.mode & 0o077) !== 0))) {
    throw new Error("unsafe prepublication candidate");
  }
  const bytes = verifyTarball(path, acceptance);
  const metadata = {
    package_name: pkg.name, package_version: version, filename,
    shasum: acceptance.shasum, integrity: acceptance.integrity,
  };
  const record = verifyAcceptanceRecord(acceptance, metadata);
  assertGeneration(root, generation);
  return { required: true, metadata, record, artifactSha256: createHash("sha256").update(bytes).digest("hex") };
}

export function resolveAcceptedCandidateTarball(repositoryRoot, acceptance) {
  const inspected = inspectAcceptedCandidate(repositoryRoot, acceptance);
  return Object.freeze({ path: inspected.path, manifest: inspected.manifest });
}

export function stageAcceptedCandidateTarball(repositoryRoot, acceptance, options = {}) {
  const root = resolve(repositoryRoot);
  const parent = resolve(String(options.tempRoot || tmpdir()));
  const stagingRoot = mkdtempSync(join(parent, "mbm-accepted-candidate-"));
  let disposed = false;
  try {
    const npmCli = String(options.npmCli || "").trim();
    const inspected = npmCli
      ? rematerializeAcceptedCandidate(root, acceptance, stagingRoot, { npmCli, env: options.env })
      : inspectAcceptedCandidate(root, acceptance);
    const stagedPath = join(stagingRoot, inspected.manifest.filename);
    writeFileSync(stagedPath, inspected.bytes, { flag: "wx", mode: 0o600 });
    verifyTarball(stagedPath, acceptance.metadata);
    return Object.freeze({
      path: stagedPath,
      manifest: inspected.manifest,
      handoff: inspected.generation ? `${basename(stagingRoot)}:${inspected.generation}` : null,
      revalidate() {
        if (disposed) throw new Error("accepted candidate was disposed");
        if (inspected.generation) assertGeneration(root, inspected.generation);
        verifyTarball(stagedPath, inspected.manifest);
      },
      dispose() {
        if (disposed) return;
        rmSync(stagingRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        disposed = true;
      },
    });
  } catch (error) {
    try { rmSync(stagingRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "accepted candidate staging failed and temporary cleanup was incomplete");
    }
    throw error;
  }
}

function rematerializeAcceptedCandidate(root, acceptance, stagingRoot, options) {
  if (acceptance?.required !== true || !acceptance.metadata || !acceptance.record) {
    throw new Error("exact npm publication requires current local candidate acceptance");
  }
  const retained = acceptance[ticket]?.(root, options.npmCli);
  const generation = retained?.generation ?? captureVerifiedSourceGeneration(root);
  if (retained) assertGeneration(root, retained.generation);
  const materializedRoot = retained ? null : mkdtempSync(join(stagingRoot, "materialized-"));
  let packRecord = retained?.packed;
  const metadata = retained ? acceptance.metadata : packProject(root, materializedRoot, {
    npmCli: options.npmCli,
    env: options.env || process.env,
    onPacked(value) { packRecord = value; },
  });
  for (const key of ["package_name", "package_version", "filename", "shasum", "integrity"]) {
    if (metadata[key] !== acceptance.metadata[key]) {
      throw new Error(`rematerialized accepted candidate ${key} does not match the acceptance record`);
    }
  }
  const promotionDigest = computePromotionContentDigest(root, { packRecord });
  if (promotionDigest !== acceptance.record.promotion_content_sha256) {
    throw new Error("rematerialized accepted candidate promotion digest does not match the acceptance record");
  }
  const bytes = retained?.bytes || verifyTarball(join(materializedRoot, metadata.filename), acceptance.metadata);
  assertGeneration(root, generation);
  const manifest = validateCandidateManifest({
    schema_version: CANDIDATE_MANIFEST_SCHEMA_VERSION,
    result: "pending",
    ...metadata,
    promotion_content_sha256: promotionDigest,
    source_generation_sha256: generation,
    prepared_at: new Date().toISOString(),
  }, {
    packageName: acceptance.metadata.package_name,
    packageVersion: acceptance.metadata.package_version,
  });
  return { manifest, bytes, generation: retained?.generation };
}

function inspectAcceptedCandidate(repositoryRoot, acceptance) {
  const root = resolve(repositoryRoot);
  if (acceptance?.required !== true || !acceptance.metadata || !acceptance.record) {
    throw new Error("exact npm publication requires current local candidate acceptance");
  }
  const directory = join(root, ".release-candidate");
  const manifest = validateCandidateManifest(readManifest(join(directory, "manifest.json")), {
    packageName: acceptance.metadata.package_name,
    packageVersion: acceptance.metadata.package_version,
  });
  for (const key of ["filename", "shasum", "integrity"]) {
    if (manifest[key] !== acceptance.metadata[key]) {
      throw new Error(`accepted candidate manifest ${key} does not match the acceptance record`);
    }
  }
  if (manifest.promotion_content_sha256 !== acceptance.record.promotion_content_sha256) {
    throw new Error("accepted candidate manifest promotion digest does not match the acceptance record");
  }
  const path = join(directory, manifest.filename);
  const bytes = verifyTarball(path, acceptance.metadata);
  return { path, manifest, bytes };
}

function readManifest(file) {
  let bytes;
  try {
    bytes = readBoundedRegularFileSync(file, MAX_CANDIDATE_MANIFEST_BYTES, "release candidate manifest", {
      verifyPathIdentity: true,
      rejectMultipleLinks: true,
    });
  } catch (error) {
    throw new Error(`release candidate manifest is unavailable or unsafe: ${error?.message || error}`, { cause: error });
  }
  try { return JSON.parse(bytes.toString("utf8")); }
  catch (error) { throw new Error(`release candidate manifest is not valid JSON: ${error.message}`, { cause: error }); }
}
