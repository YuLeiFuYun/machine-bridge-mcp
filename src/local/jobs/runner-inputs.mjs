import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureOwnerOnlyDirectorySync, readBoundedRegularFileSync } from "../core/secure-file.mjs";
import { managedJobResourcePathVariants } from "./redaction.mjs";
import { StepFailure } from "./step-outcome.mjs";

const RESOURCE_TOKEN = /\{\{resource:([a-z][a-z0-9._-]{0,63})\}\}/g;

const TEMP_TOKEN = /\{\{temp:([a-z][a-z0-9._-]{0,63})\}\}/g;

const MAX_RESOURCE_BYTES = 1024 * 1024;

export function materializeJobInputs(plan, runtimeDir) {
  try {
    const value = materializeResources(plan.resources || {}, runtimeDir);
    value.temporaryPaths = materializeTemporaryFiles(plan.temporary_files || [], join(runtimeDir, "files"));
    return value;
  } catch (error) {
    throw new StepFailure("resource_materialization_failed", error, { resource: true });
  }
}

export function prepareStepInputs(step, plan, resourceContext, runtimeDir) {
  try {
    const substitute = (value) => substituteValue(value, plan, resourceContext, runtimeDir);
    const argv = step.argv.map((value) => substitute(value));
    const envOverrides = Object.fromEntries(Object.entries(step.env || {}).map(([key, value]) => [key, substitute(value)]));
    const envResourceValues = Object.fromEntries(Object.entries(step.env_resources || {}).map(([key, name]) => [key, resourceEnvValue(name, resourceContext.bytes)]));
    const input = step.stdin_resource
      ? readResourceBytes(step.stdin_resource, resourceContext.paths)
      : step.stdin === null || step.stdin === undefined
        ? null
        : Buffer.from(step.stdin, "utf8");
    return { argv, envOverrides, envResourceValues, input };
  } catch (error) {
    throw new StepFailure("step_input_unavailable", error, { resource: true });
  }
}

function materializeResources(resources, runtimeDir) {
  const resourcesDir = join(runtimeDir, "resources");
  for (const name of ["home", "tmp", "cache"]) ensureOwnerOnlyDirectorySync(join(runtimeDir, name));
  mkdirSync(resourcesDir, { recursive: true, mode: 0o700 });
  chmodSync(resourcesDir, 0o700);
  const paths = Object.create(null);
  const sourcePaths = Object.create(null);
  const bytes = Object.create(null);
  const redactions = Object.create(null);
  for (const [name, resource] of Object.entries(resources)) {
    if (!resource || resource.kind !== "file") throw new Error(`unsupported resource kind: ${name}`);
    const data = readBoundedRegularFileSync(resource.path, MAX_RESOURCE_BYTES);
    const actualHash = createHash("sha256").update(data).digest("hex");
    if (!resource.sha256 || actualHash !== resource.sha256) throw new Error(`local resource changed after job submission: ${name}`);
    const target = join(resourcesDir, name);
    writeFileSync(target, data, { mode: 0o600, flag: "wx" });
    paths[name] = target;
    sourcePaths[name] = [...new Set([
      ...managedJobResourcePathVariants(resource.path),
      ...(Array.isArray(resource.pathAliases) ? resource.pathAliases.flatMap(managedJobResourcePathVariants) : []),
    ])].sort((left, right) => right.length - left.length);
    bytes[name] = data;
    const patterns = [];
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
      if (text.length > 0) patterns.push(text);
      const trimmed = text.replace(/[\r\n]+$/, "");
      if (trimmed.length > 0 && trimmed !== text) patterns.push(trimmed);
    } catch { /* Binary resources still use byte-level base64/hex redaction below. */ }
    if (data.length > 0 && data.length <= 64 * 1024) {
      patterns.push(data.toString("base64"), data.toString("base64url"), data.toString("hex"));
    }
    redactions[name] = [...new Set(patterns.filter((value) => value.length > 0))].sort((a, b) => b.length - a.length);
  }
  return { paths, sourcePaths, bytes, redactions };
}

function materializeTemporaryFiles(files, temporaryFilesDir) {
  mkdirSync(temporaryFilesDir, { recursive: true, mode: 0o700 });
  chmodSync(temporaryFilesDir, 0o700);
  const paths = Object.create(null);
  for (const file of files) {
    const target = join(temporaryFilesDir, file.name);
    writeFileSync(target, file.content, { mode: file.executable ? 0o700 : 0o600, flag: "wx" });
    paths[file.name] = target;
  }
  return paths;
}

function readResourceBytes(name, paths) {
  const path = paths[name];
  if (!path) throw new Error(`resource was not materialized: ${name}`);
  return readBoundedRegularFileSync(path, MAX_RESOURCE_BYTES);
}

function resourceEnvValue(name, bytes) {
  const data = bytes[name];
  if (!Buffer.isBuffer(data)) throw new Error(`resource was not materialized: ${name}`);
  if (data.length > 64 * 1024) throw new Error(`resource is too large for an environment variable: ${name}`);
  let value;
  try { value = new TextDecoder("utf-8", { fatal: true }).decode(data); } catch {
    throw new Error(`resource is not UTF-8 text for environment injection: ${name}`);
  }
  value = value.replace(/[\r\n]+$/, "");
  if (value.includes("\0")) throw new Error(`resource contains a NUL byte and cannot be used as an environment variable: ${name}`);
  return value;
}

function substituteValue(value, plan, context, runtimeDir) {
  return String(value)
    .replaceAll("{{job:runtime}}", () => runtimeDir)
    .replaceAll("{{job:workspace}}", () => plan.workspace)
    .replace(RESOURCE_TOKEN, (_, name) => {
      const path = context.paths[name];
      if (!path) throw new Error(`resource was not materialized: ${name}`);
      return path;
    })
    .replace(TEMP_TOKEN, (_, name) => {
      const path = context.temporaryPaths[name];
      if (!path) throw new Error(`temporary file was not materialized: ${name}`);
      return path;
    });
}
