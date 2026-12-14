import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  ACCEPTANCE_CONFIRMATION,
  ACCEPTANCE_SCHEMA_VERSION,
  acceptancePath,
  packProject,
  readAcceptance,
  verifyAcceptanceRecord,
  verifyCurrentReleaseAcceptance,
  verifyTarball,
} from "../scripts/release-acceptance.mjs";
import { computePromotionContentDigest } from "../scripts/promotion-digest.mjs";
import { resolveAcceptedCandidateTarball, stageAcceptedCandidateTarball, verifyPrepublicationCandidate, verifyPublicationAcceptance } from "../scripts/accepted-candidate-tarball.mjs";
import {
  canonicalPackageDigest,
  verifyPortableAcceptance,
} from "../.github/scripts/verify-release-acceptance.mjs";

const root = mkdtempSync(join(tmpdir(), "mbm-release-acceptance-test-"));
const output = join(root, "output");
try {
  mkdirSync(output, { recursive: true });
  writePackage("3.0.0-beta.1");
  writeFileSync(join(root, "index.js"), "export const value = 1;\n");
  git(["init", "-q"]);
  git(["add", "package.json", "index.js"]);

  const metadata = packProject(root, output);
  const publishedManifest = JSON.parse(readTarEntry(join(output, metadata.filename), "package/package.json").toString("utf8"));
  assert(Object.keys(publishedManifest.scripts || {}).join(",") === "test,start,doctor",
    "published tarball retained repository-only package scripts");
  assert(publishedManifest.scripts.test === "node scripts/test-entry.mjs",
    "published tarball changed the supported test entrypoint");
  const inheritedDryRunOutput = join(root, "inherited-dry-run-output");
  mkdirSync(inheritedDryRunOutput, { recursive: true });
  const previousDryRun = process.env.npm_config_dry_run;
  process.env.npm_config_dry_run = "true";
  try {
    const inheritedDryRunMetadata = packProject(root, inheritedDryRunOutput);
    assert(inheritedDryRunMetadata.shasum === metadata.shasum, "nested npm pack inherited the outer dry-run flag");
  } finally {
    if (previousDryRun === undefined) delete process.env.npm_config_dry_run;
    else process.env.npm_config_dry_run = previousDryRun;
  }
  const portablePack = packFixtureMetadata();
  const record = {
    schema_version: ACCEPTANCE_SCHEMA_VERSION,
    result: "passed",
    confirmation: ACCEPTANCE_CONFIRMATION,
    ...metadata,
    package_content_sha256: canonicalPackageDigest(root, portablePack),
    promotion_content_sha256: computePromotionContentDigest(root, { packRecord: portablePack[0] }),
    accepted_at: "2026-07-18T12:00:00.000Z",
  };
  verifyAcceptanceRecord(record, metadata);
  for (const field of ["accepted_at", "package_content_sha256", "promotion_content_sha256"]) {
    expectThrow(() => verifyAcceptanceRecord({ ...record, [field]: [record[field]] }, metadata),
      field === "accepted_at" ? "timestamp is invalid" : "digest");
  }
  expectThrow(() => verifyAcceptanceRecord({ ...record, package_content_sha256: "" }, metadata), "portable package-content digest");
  expectThrow(() => verifyAcceptanceRecord({ ...record, promotion_content_sha256: "" }, metadata), "promotion-content digest");
  expectThrow(() => verifyAcceptanceRecord({ ...record, machine_path: "/Users/example/private" }, metadata), "unsupported fields");
  const normalizedRecord = verifyAcceptanceRecord(record, metadata);
  assert(!Object.hasOwn(normalizedRecord, "machine_path"), "acceptance normalization retained undeclared data");
  expectThrow(() => verifyAcceptanceRecord({ ...record, confirmation: "owner-started-agent-verified-local-candidate" }, metadata), "active verification workflow");
  expectThrow(() => verifyAcceptanceRecord({ ...record, confirmation: "repository-owner-local-test" }, metadata), "active verification workflow");
  const recordPath = acceptancePath(root, metadata.package_version);
  mkdirSync(dirname(recordPath), { recursive: true });
  writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`);

  // Correct archive hashes alone cannot establish the Git and promotion digests.
  const verifyForPush = () => verifyCurrentReleaseAcceptance(root, {
    onPacked: pack => verifyPortableAcceptance(root, [pack]),
  });
  for (const field of ["package_content_sha256", "promotion_content_sha256"]) {
    writeFileSync(recordPath, JSON.stringify({ ...record, [field]: "f".repeat(64) }));
    expectThrow(verifyForPush, "digest does not match");
  }
  writeFileSync(recordPath, JSON.stringify(record));
  const verified = verifyForPush();
  assert(verified.required && verified.metadata.shasum === metadata.shasum, "current package did not match its local acceptance record");
  verifyPublicationHandoff(verified);
  const candidateDirectory = join(root, ".release-candidate");
  mkdirSync(candidateDirectory);
  copyFileSync(join(output, metadata.filename), join(candidateDirectory, metadata.filename));
  const candidateManifest = {
    schema_version: 2,
    source_generation_sha256: "c".repeat(64),
    result: "pending",
    ...metadata,
    promotion_content_sha256: record.promotion_content_sha256,
    prepared_at: "2026-07-18T11:00:00.000Z",
  };
  const candidateManifestPath = join(candidateDirectory, "manifest.json");
  writeFileSync(candidateManifestPath, `${JSON.stringify(candidateManifest, null, 2)}\n`);
  const acceptedCandidate = resolveAcceptedCandidateTarball(root, verified);
  assert(acceptedCandidate.path === join(candidateDirectory, metadata.filename),
    "accepted candidate tarball did not resolve to the exact local artifact");
  const stagedCandidate = stageAcceptedCandidateTarball(root, verified, { tempRoot: root });
  assert(stagedCandidate.path !== acceptedCandidate.path
    && readFileSync(stagedCandidate.path).equals(readFileSync(acceptedCandidate.path)),
  "accepted candidate staging did not preserve the exact verified bytes");
  stagedCandidate.dispose();
  writeFileSync(candidateManifestPath, `${JSON.stringify({ ...candidateManifest, package_version: "3.0.0-beta.2" }, null, 2)}\n`);
  expectThrow(() => resolveAcceptedCandidateTarball(root, verified), "version does not match the current package");
  assert(process.env.npm_execpath, "release acceptance test requires npm_execpath for accepted-candidate rematerialization");
  const rematerializedCandidate = stageAcceptedCandidateTarball(root, verified, {
    tempRoot: root,
    npmCli: process.env.npm_execpath,
  });
  assert(rematerializedCandidate.path !== acceptedCandidate.path
    && rematerializedCandidate.manifest.package_version === metadata.package_version
    && readFileSync(rematerializedCandidate.path).equals(readFileSync(join(output, metadata.filename))),
  "accepted candidate staging still depended on a stale worktree-local candidate instead of exact acceptance rematerialization");
  rematerializedCandidate.dispose();
  writeFileSync(candidateManifestPath, `${JSON.stringify({ ...candidateManifest, shasum: "f".repeat(40) }, null, 2)}\n`);
  expectThrow(() => resolveAcceptedCandidateTarball(root, verified), "shasum does not match");
  writeFileSync(candidateManifestPath, `${JSON.stringify(candidateManifest, null, 2)}\n`);
  if (process.platform !== "win32") {
    const hardlink = join(candidateDirectory, "candidate-hardlink.tgz");
    linkSync(join(candidateDirectory, metadata.filename), hardlink);
    expectThrow(() => resolveAcceptedCandidateTarball(root, verified), "tarball is not a regular file");
    unlinkSync(hardlink);
  }
  if (process.platform !== "win32") {
    const realRecordPath = `${recordPath}.real`;
    renameSync(recordPath, realRecordPath);
    symlinkSync(realRecordPath, recordPath);
    expectThrow(() => verifyCurrentReleaseAcceptance(root), "must be a regular file");
    unlinkSync(recordPath);
    renameSync(realRecordPath, recordPath);

    const tarballPath = join(output, metadata.filename);
    const tarballLink = join(output, "candidate-link.tgz");
    symlinkSync(tarballPath, tarballLink);
    expectThrow(() => verifyTarball(tarballLink, metadata), "tarball is not a regular file");
    unlinkSync(tarballLink);
  }
  const portable = verifyPortableAcceptance(root, portablePack);
  assert(portable.digest === record.package_content_sha256, "portable acceptance digest did not match the accepted package content");

  // Archive ledger fallback test
  const archivePath = join(root, "release-acceptance", "archive-ledger.jsonl");
  const historicalRecord = { ...record, package_version: "2.0.0-archived" };
  writeFileSync(archivePath, `${JSON.stringify(historicalRecord)}\n`);
  const fetchedHistorical = readAcceptance(root, "2.0.0-archived");
  assert(fetchedHistorical?.package_version === "2.0.0-archived", "failed to read historical release acceptance from archive ledger");

  writeFileSync(join(root, "index.js"), "export const value = 2;\n");
  expectThrow(() => verifyCurrentReleaseAcceptance(root), "does not match the current npm package");
  git(["add", "index.js"]);
  expectThrow(() => verifyPortableAcceptance(root, packFixtureMetadata()), "content digest does not match");

  console.log("release acceptance gate test ok");
} finally {
  rmSync(root, { recursive: true, force: true });
}

function readTarEntry(tarball, wanted) {
  const archive = gunzipSync(readFileSync(tarball));
  let offset = 0;
  while (offset + 512 <= archive.length) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = readTarString(header, 0, 100);
    const prefix = readTarString(header, 345, 155);
    const path = prefix ? `${prefix}/${name}` : name;
    const size = Number.parseInt(readTarString(header, 124, 12).trim(), 8);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error(`invalid tar size for ${path}`);
    const start = offset + 512;
    if (path === wanted) return archive.subarray(start, start + size);
    offset = start + Math.ceil(size / 512) * 512;
  }
  throw new Error(`tarball omitted ${wanted}`);
}

function readTarString(buffer, offset, length) {
  return buffer.subarray(offset, offset + length).toString("utf8").replace(/\0.*$/s, "");
}

function verifyPublicationHandoff(verified) {
  const npmCli = process.env.npm_execpath;
  const moduleUrl = new URL("../scripts/accepted-candidate-tarball.mjs", import.meta.url);
  writeFileSync(join(root, "stage-check.mjs"), `
    import { verifyPrepublicationCandidate } from ${JSON.stringify(moduleUrl.href)};
    const result = verifyPrepublicationCandidate(process.cwd());
    console.log(result.artifactSha256);
  `);
  const retained = verifyPublicationAcceptance(root, { npmCli });
  const stage = () => stageAcceptedCandidateTarball(root, retained, { npmCli });
  const candidate = stage();
  try {
    candidate.revalidate();
    expectThrow(stage, "consumed publication ticket");
    const env = { ...process.env, MBM_PREPUBLICATION_CANDIDATE: candidate.handoff };
    const result = spawnSync(process.execPath, [npmCli, "run", "--silent", "--prefix", root, "prepublishOnly"], {
      cwd: root, env, encoding: "utf8", timeout: 60_000, windowsHide: true,
    });
    assert(result.status === 0 && result.stdout.trim() === verified.artifactSha256,
      `isolated prepublication child failed to verify staged bytes: ${result.stderr}`);
    const lifecycle = { ...env, npm_lifecycle_event: "prepublishOnly", npm_command: "run-script" };
    expectThrow(() => verifyPrepublicationCandidate(root, { ...lifecycle, MBM_PREPUBLICATION_CANDIDATE: candidate.path }), "invalid prepublication handoff");
    expectThrow(() => verifyPrepublicationCandidate(root, { ...lifecycle, npm_lifecycle_event: "other" }), "invalid prepublication handoff");
    const manifest = join(root, "package.json");
    const before = readFileSync(manifest);
    writeFileSync(manifest, Buffer.concat([before, Buffer.from(" ")]));
    expectThrow(() => verifyPrepublicationCandidate(root, lifecycle), "publication source changed");
    expectThrow(() => candidate.revalidate(), "publication source changed");
    writeFileSync(manifest, before);
    writeFileSync(candidate.path, "altered");
    expectThrow(() => candidate.revalidate(), "tarball hash");
    expectThrow(() => verifyPrepublicationCandidate(root, lifecycle), "tarball hash");
  } finally {
    candidate.dispose();
  }
  assert(!existsSync(dirname(candidate.path)), "staged bytes outlived the publication operation");
  expectThrow(() => candidate.revalidate(), "disposed");
}

function writePackage(version) {
  writeFileSync(join(root, "package.json"), `${JSON.stringify({
    name: "machine-bridge-mcp",
    version,
    type: "module",
    files: ["index.js"],
    scripts: {
      test: "node scripts/test-entry.mjs",
      start: "node bin/machine-mcp.mjs start",
      doctor: "node bin/machine-mcp.mjs doctor",
      "check:fast": "node scripts/run-checks.mjs fast",
      prepublishOnly: "node stage-check.mjs",
    },
  }, null, 2)}\n`);
}

function packFixtureMetadata() {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  return [{
    name: pkg.name,
    version: pkg.version,
    filename: `${pkg.name}-${pkg.version}.tgz`,
    files: ["index.js", "package.json"].map((path) => ({
      path,
      size: readFileSync(join(root, path)).length,
      mode: 0o644,
    })),
  }];
}

function git(args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
}

function expectThrow(callback, expected) {
  try {
    callback();
  } catch (error) {
    if (String(error?.message || error).includes(expected)) return;
    throw error;
  }
  throw new Error(`expected throw containing: ${expected}`);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
