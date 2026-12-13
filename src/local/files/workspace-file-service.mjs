import { parse as babelParse } from "@babel/parser";
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, stat } from "node:fs/promises";
import path, { basename, resolve } from "node:path";
import { directoryEntriesWithMetadata, filesystemIdentity, sameFilesystemIdentity, openDirectoryIfExists, pathEntryIfExists } from "../core/filesystem-identity.mjs";
import { BridgeError } from "../core/errors.mjs";
import { formatNumberedSlice, hostedFileReadLimits, hostedFileReadResult } from "../core/operation-risk.mjs";
import { applyUpdateHunks, MAX_PATCH_BYTES, parsePatchEnvelope, patchWorkBudget } from "../core/patch.mjs";
import { clampInteger } from "../../shared/numbers.mjs";
import { searchWorkspaceText } from "./workspace-search.mjs";
import { assertNoResolvedPatchCollisions as assertResolvedPatchCollisions, atomicWriteText as commitAtomicText, commitPatchTransaction as commitPatchOperations, sha256 } from "./workspace-transaction.mjs";

export { assertNoResolvedPatchCollisions, sha256 } from "./workspace-transaction.mjs";

export const MAX_WRITE_BYTES = MAX_PATCH_BYTES;

const MAX_DIRECTORY_ENTRIES = 10_000;

const MAX_PATH_RESULT_BYTES = 4 * 1024 * 1024;

const MAX_WALK_ENTRIES = 200_000;

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

const DEFAULT_IGNORED_DIRECTORIES = new Set([
  ".git", "node_modules", "dist", "build", "coverage", ".next", ".turbo", ".wrangler",
  "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".venv", "venv",
]);

const CODE_SYNTAX_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".jsx", ".tsx"]);

// One ceiling for the authoritative parse: beyond this the write path would spend more
// time validating than writing, so the result is reported as skipped rather than "ok".
const SYNTAX_CHECK_MAX_BYTES = 512 * 1024;

const TYPESCRIPT_EXTENSIONS = new Set([".ts", ".mts", ".cts", ".tsx"]);

/**
 * @param {string} ext
 * @param {boolean} jsx
 * @param {boolean} [legacyDecorators]
 * @returns {any[]}
 */
function syntaxPlugins(ext, jsx, legacyDecorators = false) {
  const plugins = [legacyDecorators ? "decorators-legacy" : "decorators", "decoratorAutoAccessors"];
  if (TYPESCRIPT_EXTENSIONS.has(ext)) plugins.unshift("typescript");
  // Angle-bracket type assertions (`<string>value`) are valid TypeScript but invalid TSX,
  // so `jsx` must never be enabled for a `.ts` file.
  if (jsx) plugins.push("jsx");
  return plugins;
}

/**
 * @param {string} content
 * @param {string} ext
 * @param {boolean} jsx
 * @param {{ cjsScript?: boolean, legacyDecorators?: boolean }} [options]
 */
function parseSource(content, ext, jsx, { cjsScript = false, legacyDecorators = false } = {}) {
  const isCjs = ext === ".cjs" || ext === ".cts" || cjsScript;
  const isEsm = ext === ".mjs" || ext === ".mts";
  const sourceType = isCjs ? "script" : isEsm ? "module" : "unambiguous";
  babelParse(content, {
    sourceType,
    allowReturnOutsideFunction: isCjs,
    allowAwaitOutsideFunction: isEsm,
    plugins: syntaxPlugins(ext, jsx, legacyDecorators),
    errorRecovery: false,
  });
}

/**
 * Authoritative syntax inspection for one file write.
 *
 * `status` is one of `ok`, `warning`, `skipped_too_large`, or `not_applicable`.
 * `backend` is `babel` when the source was actually parsed, `native` for built-in JSON
 * parsing, and `none` for non-code files or skipped checks.
 *
 * @param {string} filePath
 * @param {string} content
 * @returns {{ status: "ok" | "warning" | "skipped_too_large" | "not_applicable", message?: string, backend: "babel" | "none" | "native" }}
 */
export function inspectSyntax(filePath, content) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext !== ".json" && !CODE_SYNTAX_EXTENSIONS.has(ext)) {
    return { status: "not_applicable", backend: "none" };
  }
  if (Buffer.byteLength(content) > SYNTAX_CHECK_MAX_BYTES) {
    return { status: "skipped_too_large", message: `syntax_check_skipped: content exceeds ${SYNTAX_CHECK_MAX_BYTES} bytes`, backend: "none" };
  }
  if (ext === ".json") {
    try { JSON.parse(content); } catch (error) {
      return { status: "warning", message: `syntax_warning: invalid JSON: ${String(error?.message || error).slice(0, 100)}`, backend: "native" };
    }
    return { status: "ok", backend: "native" };
  }
  const jsxCapable = ext === ".jsx" || ext === ".tsx";
  try {
    parseSource(content, ext, jsxCapable);
    return { status: "ok", backend: "babel" };
  } catch (error) {
    if (TYPESCRIPT_EXTENSIONS.has(ext)) {
      try {
        parseSource(content, ext, jsxCapable, { legacyDecorators: true });
        return { status: "ok", backend: "babel" };
      } catch { /* fall through to the primary diagnostic */ }
    }
    if (ext === ".js") {
      try {
        parseSource(content, ext, true);
        return { status: "ok", backend: "babel" };
      } catch { /* fall through */ }
      try {
        parseSource(content, ext, false, { cjsScript: true });
        return { status: "ok", backend: "babel" };
      } catch { /* fall through to the original diagnostic */ }
    }
    return { status: "warning", message: `syntax_warning: invalid syntax: ${String(error?.message || error).slice(0, 100)}`, backend: "babel" };
  }
}

/**
 * Compatibility wrapper: returns only the warning text.
 *
 * @param {string} filePath
 * @param {string} content
 * @returns {string | null}
 */
export function inspectSyntaxWarning(filePath, content) {
  const result = inspectSyntax(filePath, content);
  return result.status === "warning" ? result.message ?? null : null;
}

/**
 * Inspect each mutation once and require an authoritative result for explicit verification.
 *
 * @param {string} filePath
 * @param {string} content
 * @param {boolean | undefined} verify
 */
function inspectMutationSyntax(filePath, content, verify) {
  const result = inspectSyntax(filePath, content);
  if (verify !== true || result.status === "not_applicable") return result;
  if (result.status === "skipped_too_large") {
    throw new BridgeError("invalid_request", "syntax verification cannot run on content above the validation ceiling", {
      details: { reason: "syntax_check_skipped_too_large", maximum_bytes: SYNTAX_CHECK_MAX_BYTES },
    });
  }
  if (result.backend !== "babel" && result.backend !== "native") {
    throw new BridgeError("unavailable", "syntax verification backend is unavailable", {
      details: { reason: "syntax_verifier_unavailable", backend: result.backend }, retryable: true,
    });
  }
  if (result.status === "warning") {
    throw new BridgeError("invalid_request", "syntax verification failed: " + result.message, {
      details: { reason: "syntax_gate_failure", diagnostic: result.message },
    });
  }
  return result;
}

export class WorkspaceFileService {
  constructor({ workspace, policy, policyGate, policyForContext = null, resolveExistingPath, resolveWritePath, displayPath, throwIfCancelled, withMutationPaths, isProtectedPath = null, fileTransactionOptions = null, patchLimits = {} }) {
    this.workspace = workspace;
    this.policy = policy;
    this.policyGate = policyGate;
    this.policyForContext = typeof policyForContext === "function" ? policyForContext : () => this.policy;
    this.resolveExistingPath = resolveExistingPath;
    this.resolveWritePath = resolveWritePath;
    this.displayPath = displayPath;
    this.throwIfCancelled = throwIfCancelled;
    this.withMutationPaths = withMutationPaths;
    this.isProtectedPath = typeof isProtectedPath === "function" ? isProtectedPath : () => false;
    this.patchLimits = patchLimits;
    this.fileTransactionOptions = fileTransactionOptions && typeof fileTransactionOptions === "object" ? fileTransactionOptions : {};
  }

  listRoots(context = {}) {
    const policy = this.policyForContext(context);
    const roots = [{ name: policy.exposeAbsolutePaths ? basename(this.workspace) : "workspace", path: this.displayPath(this.workspace, context), default: true }];
    if (policy.unrestrictedPaths) {
      const home = process.env.HOME || process.env.USERPROFILE;
      if (home && home !== this.workspace) roots.push({ name: "home", path: this.displayPath(resolve(home), context), default: false });
      roots.push({ name: "filesystem-root", path: this.displayPath(path.parse(this.workspace).root, context), default: false });
    }
    return { roots };
  }

  async listDir(inputPath, context = {}) {
    const full = await this.resolveExistingPath(inputPath, context);
    const entries = [];
    let resultBytes = 0;
    let truncated = false;
    for await (const { entry, path: entryPath, info } of directoryEntriesWithMetadata(full, {
      throwIfCancelled: this.throwIfCancelled, context,
    })) {
      if (!info) continue;
      if (context?.origin === "relay" && await this.isProtectedPath(entryPath, context)) {
        truncated = true;
        continue;
      }
      const item = {
        name: entry.name,
        path: this.displayPath(entryPath, context),
        type: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : entry.isSymbolicLink() ? "symlink" : "other",
        size: info.size,
      };
      const itemBytes = Buffer.byteLength(item.name) + Buffer.byteLength(item.path) + 64;
      if (entries.length >= MAX_DIRECTORY_ENTRIES || resultBytes + itemBytes > MAX_PATH_RESULT_BYTES) {
        truncated = true;
        break;
      }
      entries.push(item);
      resultBytes += itemBytes;
    }
    entries.sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
    return { path: this.displayPath(full, context), entries, truncated };
  }

  async listFiles(inputPath, maxFiles, context = {}, options = {}) {
    const root = await this.resolveExistingPath(inputPath, context);
    const info = await stat(root);
    if (info.isFile()) {
      const protectedPath = context?.origin === "relay" && await this.isProtectedPath(root, context);
      return {
        path: this.displayPath(root, context),
        files: protectedPath ? [] : [this.displayPath(root, context)],
        ...(protectedPath ? { skipped_files: 1 } : {}),
        truncated: protectedPath,
      };
    }
    if (!info.isDirectory()) throw new BridgeError("invalid_request", "path is not a file or directory", { details: { reason: "unsupported_path_type" } });
    const files = [];
    let resultBytes = 0;
    let skippedFiles = 0;
    const walkResult = await this.walk(root, async full => {
      this.throwIfCancelled(context);
      if (context?.origin === "relay" && await this.isProtectedPath(full, context)) {
        skippedFiles += 1;
        return true;
      }
      const shown = this.displayPath(full, context);
      const pathBytes = Buffer.byteLength(shown) + 8;
      if (files.length >= maxFiles || resultBytes + pathBytes > MAX_PATH_RESULT_BYTES) return false;
      files.push(shown);
      resultBytes += pathBytes;
      return true;
    }, context, { includeIgnored: options.includeIgnored === true });
    return {
      path: this.displayPath(root, context), files,
      ...(skippedFiles ? { skipped_files: skippedFiles } : {}),
      truncated: files.length >= maxFiles || resultBytes >= MAX_PATH_RESULT_BYTES || walkResult.truncated || skippedFiles > 0,
    };
  }

  async readFile(args, context = {}) {
    if (typeof args === "string") {
      args = { path: args, max_bytes: typeof context === "number" ? context : undefined };
      context = {};
    }
    if (!args.path) throw new BridgeError("invalid_request", "path is required", { details: { reason: "missing_path" } });
    const full = await this.resolveExistingPath(args.path, context);
    this.throwIfCancelled(context);
    const allowMultipleLinks = this.policyForContext(context)?.unrestrictedPaths === true;
    const { buffer, info } = await readBoundedFile(full, MAX_WRITE_BYTES, "readable text file", { allowMultipleLinks });
    const content = decodeUtf8(buffer);
    this.throwIfCancelled(context);
    const hostedLimits = hostedFileReadLimits(context);
    const maxBytes = clampInteger(args.max_bytes, hostedLimits?.defaultContentBytes ?? 1024 * 1024, 1, hostedLimits?.maximumContentBytes ?? MAX_WRITE_BYTES);
    const startLine = args.start_line === undefined ? 1 : clampInteger(args.start_line, 1, 1, Number.MAX_SAFE_INTEGER);
    const lineStarts = [0];
    for (let index = 0; index < content.length; index += 1) {
      if (content[index] === "\n" && index + 1 < content.length) lineStarts.push(index + 1);
    }
    const totalLines = lineStarts.length;
    const endLine = args.end_line === undefined ? totalLines : clampInteger(args.end_line, totalLines, 1, Number.MAX_SAFE_INTEGER);
    if (endLine < startLine) throw new BridgeError("invalid_request", "end_line must be greater than or equal to start_line", { details: { reason: "invalid_line_range" } });
    if (startLine > totalLines) throw new BridgeError("invalid_request", `start_line exceeds total lines (${startLine} > ${totalLines})`, { details: { reason: "line_out_of_range", total_lines: totalLines } });
    const automaticWindow = args.end_line === undefined;
    let selectedEnd = Math.min(endLine, totalLines);
    const withLineNumbers = args.with_line_numbers === true;
    const base = { path: this.displayPath(full, context), size: Number(info.size), sha256: sha256(content) };
    const hostedResult = hostedFileReadResult({
      context, base, content, lineStarts, startLine, selectedEnd, totalLines, maxContentBytes: maxBytes,
      automatic: automaticWindow, withLineNumbers,
    });
    if (hostedResult) return hostedResult;
    const selectedStartOffset = lineStarts[startLine - 1];
    const renderSlice = (end) => {
      const raw = content.slice(selectedStartOffset, end < totalLines ? lineStarts[end] : content.length);
      return withLineNumbers ? formatNumberedSlice(raw, startLine, end) : raw;
    };
    const bytesThrough = (end) => Buffer.byteLength(renderSlice(end));
    // An omitted end_line means "show me this file", not "fail if it is large". Shrink to the
    // largest line boundary that fits and report where to continue; only a single line larger
    // than the budget is a real limit error.
    let truncated = false;
    if (automaticWindow && bytesThrough(selectedEnd) > maxBytes) {
      let low = startLine;
      let high = selectedEnd;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (bytesThrough(middle) <= maxBytes) low = middle; else high = middle - 1;
      }
      selectedEnd = low;
      truncated = true;
    }
    const returnedContent = renderSlice(selectedEnd);
    const selectedBytes = Buffer.byteLength(returnedContent);
    if (selectedBytes > maxBytes) throw new BridgeError("limit_exceeded", `selected content exceeds max_bytes (${selectedBytes} > ${maxBytes})`, { details: { reason: "read_limit", selected_bytes: selectedBytes, maximum_bytes: maxBytes } });
    const result = { ...base, content: returnedContent, start_line: startLine, end_line: selectedEnd, total_lines: totalLines, complete: startLine === 1 && selectedEnd === totalLines, truncated, ...(truncated ? { next_start_line: selectedEnd + 1, next_action_affordance: { action: "read_file", path: args.path, start_line: selectedEnd + 1, end_line: Math.min(selectedEnd + 300, totalLines) } } : {}) };
    if (totalLines > 300 && (selectedEnd < totalLines || args.end_line === undefined)) {
      result.pagination_guidance = selectedEnd < totalLines
        ? `File has ${totalLines} lines. To read subsequent lines, specify start_line=${selectedEnd + 1} and end_line=${Math.min(selectedEnd + 300, totalLines)}.`
        : `Large file (${totalLines} lines). For better token efficiency and focus, use start_line and end_line to inspect specific windows.`;
    }
    return result;
  }

  async viewImage(args, context = {}) {
    if (!args.path) throw new BridgeError("invalid_request", "path is required", { details: { reason: "missing_path" } });
    const full = await this.resolveExistingPath(args.path, context);
    this.throwIfCancelled(context);
    const allowMultipleLinks = this.policyForContext(context)?.unrestrictedPaths === true;
    const { buffer, info } = await readBoundedFile(full, MAX_IMAGE_BYTES, "image", { allowMultipleLinks });
    this.throwIfCancelled(context);
    const mimeType = detectImageMime(buffer);
    if (!mimeType) throw new BridgeError("invalid_request", "unsupported image format; expected PNG, JPEG, GIF, or WebP", { details: { reason: "unsupported_image_format" } });
    return {
      $mcp: {
        content: [{ type: "image", data: buffer.toString("base64"), mimeType }],
        structuredContent: {
          path: this.displayPath(full, context),
          size: Number(info.size),
          sha256: createHash("sha256").update(buffer).digest("hex"),
          mime_type: mimeType,
        },
      },
    };
  }

  async writeFile(args, context = {}) {
    this.throwIfCancelled(context);
    this.policyGate.assert("write_file");
    if (!args.path) throw new BridgeError("invalid_request", "path is required", { details: { reason: "missing_path" } });
    const content = String(args.content ?? "");
    const bytes = Buffer.byteLength(content);
    if (bytes > MAX_WRITE_BYTES) throw new BridgeError("limit_exceeded", `content exceeds maximum write size (${bytes} > ${MAX_WRITE_BYTES})`, { details: { reason: "write_limit", bytes, maximum_bytes: MAX_WRITE_BYTES } });
    const full = await this.resolveWritePath(args.path, context);
    return this.withMutationPaths([full], async () => {
      this.throwIfCancelled(context);
      const existing = await pathEntryIfExists(full, (name) => lstat(name, { bigint: true }));
      if (existing?.isSymbolicLink()) throw new BridgeError("conflict", "refusing to overwrite a symbolic link", { details: { reason: "symbolic_link" } });
      if (args.create_only && existing) throw new BridgeError("conflict", "file exists and create_only=true", { details: { reason: "already_exists" } });
      if (existing && !existing.isFile()) throw new BridgeError("conflict", "path is not a regular file", { details: { reason: "unsupported_target_type" } });
      if (args.expected_sha256) {
        if (!existing) throw new BridgeError("conflict", "expected_sha256 requires an existing file", { details: { reason: "precondition_target_missing" } });
        const current = await readUtf8File(full, null, existing);
        if (sha256(current) !== String(args.expected_sha256).toLowerCase()) throw new BridgeError("conflict", "expected_sha256 mismatch", { details: { reason: "hash_mismatch" } });
      }
      this.throwIfCancelled(context);
      const syntax = inspectMutationSyntax(full, content, args.verify_syntax);
      const commit = await commitAtomicText(full, content, existing && { mode: Number(existing.mode) }, {
        ...this.fileTransactionOptions,
        readText: (name) => readUtf8File(name, null, existing),
        createOnly: args.create_only === true,
        expectedHash: args.expected_sha256 ? String(args.expected_sha256).toLowerCase() : undefined,
      });
      const warnings = commit.warnings.slice();
      if (syntax.status === "warning") warnings.push(syntax.message);
      return {
        ok: true, path: this.displayPath(full, context), sha256: sha256(content), bytes,
        ...(warnings.length ? { warnings } : {}),
        ...(args.verify_syntax === true || syntax.status === "warning" || syntax.status === "skipped_too_large"
          ? { syntax_check: syntax.status }
          : {}),
      };
    });
  }
  async editFile(args, context = {}) {
    this.throwIfCancelled(context);
    this.policyGate.assert("edit_file");
    if (!args.path) throw new BridgeError("invalid_request", "path is required", { details: { reason: "missing_path" } });
    const oldText = String(args.old_text ?? "");
    const newText = String(args.new_text ?? "");
    if (!oldText) throw new BridgeError("invalid_request", "old_text must not be empty", { details: { reason: "empty_old_text" } });
    const full = await this.resolveExistingPath(args.path, context);
    return this.withMutationPaths([full], async () => {
      this.throwIfCancelled(context);
      const info = await lstat(full, { bigint: true });
      if (!info.isFile() || info.isSymbolicLink()) throw new BridgeError("conflict", "path is not a regular non-symbolic-link file", { details: { reason: "unsupported_target_type" } });
      const current = await readUtf8File(full, null, info);
      if (args.expected_sha256 && sha256(current) !== String(args.expected_sha256).toLowerCase()) throw new BridgeError("conflict", "expected_sha256 mismatch", { details: { reason: "hash_mismatch" } });
      let occurrences = countOccurrences(current, oldText);
      let searchTarget = oldText;
      let matchMode = "exact";

      if (occurrences === 0) {
        if (current.includes("\r\n") && !oldText.includes("\r\n")) {
          const crlfText = oldText.replace(/\r?\n/g, "\r\n");
          const crlfCount = countOccurrences(current, crlfText);
          if (crlfCount > 0) {
            searchTarget = crlfText;
            occurrences = crlfCount;
            matchMode = "normalized_newlines";
          }
        } else if (!current.includes("\r\n") && oldText.includes("\r\n")) {
          const lfText = oldText.replace(/\r\n/g, "\n");
          const lfCount = countOccurrences(current, lfText);
          if (lfCount > 0) {
            searchTarget = lfText;
            occurrences = lfCount;
            matchMode = "normalized_newlines";
          }
        }
      }

      if (occurrences === 0) {
        const details = { reason: "text_not_found" };
        const nearMiss = findNearMiss(current, oldText);
        if (nearMiss) {
          details.hint = nearMiss.hint;
          details.candidate_lines = nearMiss.candidate_lines;
          details.candidate_snippet = nearMiss.candidate_snippet;
        }
        throw new BridgeError("not_found", "old_text was not found", { details });
      }

      if (!args.replace_all && occurrences !== 1) throw new BridgeError("conflict", `old_text occurs ${occurrences} times; provide a unique fragment or set replace_all=true`, { details: { reason: "text_ambiguous", occurrences } });
      let replacement = newText;
      if (matchMode === "normalized_newlines") {
        if (current.includes("\r\n") && !newText.includes("\r\n")) replacement = newText.replace(/\r?\n/g, "\r\n");
        else if (!current.includes("\r\n") && newText.includes("\r\n")) replacement = newText.replace(/\r\n/g, "\n");
      }
      // Well-formed operands keep UTF-8 byte lengths additive across replacement
      // boundaries. For unpaired surrogates, add +3 bytes per replacement boundary as a
      // safe upper bound before allocating the replaced string.
      const estimatedBytes = searchTarget.isWellFormed() && replacement.isWellFormed()
        ? Buffer.byteLength(current) + occurrences * (Buffer.byteLength(replacement) - Buffer.byteLength(searchTarget))
        : Buffer.byteLength(current) + occurrences * Math.max(0, Buffer.byteLength(replacement) - Buffer.byteLength(searchTarget) + 3);
      assertEditedSize(estimatedBytes);
      const updated = args.replace_all
        ? current.replaceAll(searchTarget, () => replacement)
        : current.replace(searchTarget, () => replacement);
      const bytes = Buffer.byteLength(updated);
      assertEditedSize(bytes);
      this.throwIfCancelled(context);
      const syntax = inspectMutationSyntax(full, updated, args.verify_syntax);
      const commit = await commitAtomicText(full, updated, { mode: Number(info.mode) }, {
        ...this.fileTransactionOptions,
        expectedHash: sha256(current),
        readText: (name) => readUtf8File(name, null, info),
      });
      const warnings = commit.warnings.slice();
      if (syntax.status === "warning") warnings.push(syntax.message);
      return {
        ok: true,
        path: this.displayPath(full, context),
        replacements: args.replace_all ? occurrences : 1,
        sha256: sha256(updated),
        bytes,
        matched: matchMode,
        ...(warnings.length ? { warnings } : {}),
        ...(args.verify_syntax === true || syntax.status === "warning" || syntax.status === "skipped_too_large"
          ? { syntax_check: syntax.status }
          : {}),
      };
    });
  }
  async applyPatch(args, context = {}) {
    this.throwIfCancelled(context);
    this.policyGate.assert("apply_patch");
    const patchText = String(args.patch ?? "");
    if (!patchText) throw new BridgeError("invalid_request", "patch is required", { details: { reason: "missing_patch" } });
    const budget = patchWorkBudget(this.patchLimits, () => this.throwIfCancelled(context));
    const parsed = parsePatchEnvelope(patchText, budget);
    const resolved = [];
    for (const operation of parsed) {
      this.throwIfCancelled(context);
      if (operation.kind === "add") {
        resolved.push({ operation, kind: "add", source: null, target: await this.resolveWritePath(operation.path, context) });
        continue;
      }
      const source = await this.resolveExistingPath(operation.path, context);
      const target = operation.kind === "update" && operation.moveTo
        ? await this.resolveWritePath(operation.moveTo, context)
        : operation.kind === "delete" ? null : source;
      resolved.push({ operation, kind: operation.kind === "delete" ? "delete" : operation.moveTo ? "move" : "update", source, target });
    }
    assertResolvedPatchCollisions(resolved);
    const mutationPaths = resolved.flatMap((item) => [item.source, item.target].filter(Boolean));
    return this.withMutationPaths(mutationPaths, async () => {
      this.throwIfCancelled(context);
      const prepared = [];
      const sources = new Map();
      for (const item of resolved) {
        const { operation, source, target } = item;
        this.throwIfCancelled(context);
        if (item.kind === "add") {
          if (await pathEntryIfExists(target)) throw new BridgeError("conflict", "add target already exists", { details: { reason: "already_exists", operation: "add" } });
          assertTextSize(operation.content);
          const syntax = inspectMutationSyntax(target, operation.content, args.verify_syntax);
          prepared.push({ kind: "add", source: null, target, content: operation.content, mode: 0o600, syntax });
          continue;
        }
        const sourceInfo = await lstat(source, { bigint: true });
        if (!sourceInfo.isFile() || sourceInfo.isSymbolicLink()) throw new BridgeError("conflict", "patch source is not a regular file", { details: { reason: "unsupported_source_type" } });
        const original = await readUtf8File(source, budget, sourceInfo);
        sources.set(source, sourceInfo);
        if (item.kind === "delete") {
          prepared.push({ kind: "delete", source, target: null, originalHash: sha256(original), mode: Number(sourceInfo.mode) & 0o777 });
          continue;
        }
        const content = applyUpdateHunks(original, operation.hunks, MAX_WRITE_BYTES, budget);
        assertTextSize(content);
        const syntax = inspectMutationSyntax(target || source, content, args.verify_syntax);
        if (target !== source && await pathEntryIfExists(target)) throw new BridgeError("conflict", "move target already exists", { details: { reason: "already_exists", operation: "move" } });
        prepared.push({ kind: item.kind, source, target, content, originalHash: sha256(original), mode: Number(sourceInfo.mode) & 0o777, syntax });
      }
      this.throwIfCancelled(context);
      const transaction = await commitPatchOperations(prepared, {
        ...this.fileTransactionOptions, checkCancelled: budget.check,
        readText: (name) => readUtf8File(name, budget, sources.get(name), false),
      });
      const warnings = transaction.warnings.slice();
      const syntaxChecks = [];
      for (const item of prepared) {
        const { syntax } = item;
        if (!syntax) continue;
        if (syntax.status === "warning") warnings.push(`${this.displayPath(item.target || item.source, context)}: ${syntax.message}`);
        if (args.verify_syntax === true || syntax.status === "warning" || syntax.status === "skipped_too_large") {
          syntaxChecks.push({ path: this.displayPath(item.target || item.source, context), status: syntax.status });
        }
      }
      const uniqueSyntaxStatuses = new Set(syntaxChecks.map((entry) => entry.status));
      const patchSyntaxStatus = syntaxChecks.length === 1
        ? syntaxChecks[0].status
        : uniqueSyntaxStatuses.size === 1
          ? [...uniqueSyntaxStatuses][0]
          : "mixed";
      return {
        ok: true,
        ...(warnings.length ? { warnings } : {}),
        ...(syntaxChecks.length ? { syntax_check: patchSyntaxStatus, syntax_checks: syntaxChecks } : {}),
        files: prepared.map((item) => ({
          operation: item.kind,
          path: this.displayPath(item.target || item.source, context),
          ...(item.kind === "move" ? { from: this.displayPath(item.source, context) } : {}),
          ...(item.content === undefined ? {} : { sha256: sha256(item.content) }),
        })),
      };
    });
  }
  async searchText(args, context = {}) {
    const allowMultipleLinks = this.policyForContext(context)?.unrestrictedPaths === true;
    return searchWorkspaceText({
      args, context,
      resolveExistingPath: this.resolveExistingPath,
      displayPath: this.displayPath,
      throwIfCancelled: this.throwIfCancelled,
      walk: (root, onFile, currentContext, options) => this.walk(root, onFile, currentContext, options),
      isProtectedPath: this.isProtectedPath,
      readBoundedFile: (filePath, maxBytes, label) => readBoundedFile(filePath, maxBytes, label, { allowMultipleLinks }),
    });
  }

  async walk(root, onFile, context = {}, options = {}) {
    const stack = [root];
    let visitedEntries = 0;
    while (stack.length) {
      this.throwIfCancelled(context);
      const current = stack.pop();
      const entries = await openDirectoryIfExists(current);
      if (!entries) continue;
      for await (const entry of entries) {
        this.throwIfCancelled(context);
        if (options.includeIgnored !== true && entry.isDirectory() && DEFAULT_IGNORED_DIRECTORIES.has(entry.name.toLowerCase())) continue;
        visitedEntries += 1;
        if (visitedEntries > MAX_WALK_ENTRIES) return { truncated: true, visitedEntries };
        const full = resolve(current, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile()) {
          const keepGoing = await onFile(full);
          if (keepGoing === false) return { truncated: true, visitedEntries };
        }
      }
    }
    return { truncated: false, visitedEntries };
  }
}

export async function readBoundedFile(filePath, maxBytes, label, { allowMultipleLinks = false, budget = null, expected = null, preparing = false } = {}) {
  const flags = Number(fsConstants.O_RDONLY) | Number(fsConstants.O_NOFOLLOW || 0) | Number(fsConstants.O_NONBLOCK || 0);
  const handle = await open(filePath, flags);
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) throw new BridgeError("invalid_request", `${label} is not a regular file`, { details: { reason: "unsupported_path_type" } });
    if (!allowMultipleLinks && Number(info.nlink) > 1) throw new BridgeError("permission_denied", `refusing to read ${label} with multiple hard links`, { details: { reason: "multiple_hard_links" } });
    const size = Number(info.size);
    if (size > maxBytes) throw new BridgeError("limit_exceeded", `${label} exceeds maximum size (${size} > ${maxBytes})`, { details: { reason: "read_limit", size, maximum_bytes: maxBytes } });
    if (expected) assertStableRead(expected, info);
    budget?.check();
    budget?.charge("readBytes", size);
    if (preparing) budget?.reserveValidationReads();
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    assertStableRead(info, await handle.stat({ bigint: true }), BigInt(offset));
    return { buffer, info };
  } finally {
    await handle.close();
  }
}

function decodeUtf8(buffer) {
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer); } catch {
    throw new BridgeError("invalid_request", "file is not valid UTF-8 text", { details: { reason: "invalid_utf8" } });
  }
}

function assertStableRead(before, after, length = before.size) {
  if (length !== before.size || before.size !== after.size || before.mtimeNs !== after.mtimeNs
      || !sameFilesystemIdentity(filesystemIdentity(before), filesystemIdentity(after))) {
    throw new BridgeError("conflict", "file changed during read", { details: { reason: "read_generation_changed" } });
  }
}

async function readUtf8File(filePath, budget = null, expected = null, preparing = true) {
  const { buffer } = await readBoundedFile(filePath, MAX_WRITE_BYTES, "text file", { budget, expected, preparing });
  return decodeUtf8(buffer);
}

export function atomicWriteText(full, content, existing = null, options = {}) {
  return commitAtomicText(full, content, existing, { ...options, readText: options.readText || readUtf8File });
}

export function commitPatchTransaction(operations, options = {}) {
  return commitPatchOperations(operations, { ...options, readText: options.readText || readUtf8File });
}

function assertTextSize(content) {
  const bytes = Buffer.byteLength(content);
  if (bytes > MAX_WRITE_BYTES) throw new BridgeError("limit_exceeded", `patched file exceeds maximum size (${bytes} > ${MAX_WRITE_BYTES})`, { details: { reason: "write_limit", bytes, maximum_bytes: MAX_WRITE_BYTES } });
}

function assertEditedSize(bytes) {
  if (bytes > MAX_WRITE_BYTES) throw new BridgeError("limit_exceeded", `edited content exceeds maximum write size (${bytes} > ${MAX_WRITE_BYTES})`, { details: { reason: "write_limit", bytes, maximum_bytes: MAX_WRITE_BYTES } });
}

function countOccurrences(content, needle) {
  let count = 0;
  let offset = 0;
  while ((offset = content.indexOf(needle, offset)) !== -1) {
    count += 1;
    offset += needle.length;
  }
  return count;
}

function findNearMiss(current, oldText) {
  const oldLines = oldText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (oldLines.length === 0) return null;
  const firstOldLine = oldLines[0];
  const fileLines = current.split(/\r?\n/);
  for (let i = 0; i < fileLines.length; i += 1) {
    const trimmed = fileLines[i].trim();
    if (!trimmed) continue;
    if (trimmed === firstOldLine || (firstOldLine.length > 5 && (trimmed.includes(firstOldLine) || firstOldLine.includes(trimmed)))) {
      const start = Math.max(1, i + 1);
      const end = Math.min(fileLines.length, i + oldLines.length + 1);
      const snippet = formatNumberedSlice(fileLines.slice(start - 1, end).join("\n"), start, end);
      return {
        hint: `Exact match failed. Closest match found around line ${start}-${end}. Check indentation, whitespace, or line endings.`,
        candidate_lines: { start, end },
        candidate_snippet: snippet,
      };
    }
  }
  return null;
}

function detectImageMime(buffer) {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
  if (buffer.length >= 6 && ["GIF87a", "GIF89a"].includes(buffer.subarray(0, 6).toString("ascii"))) return "image/gif";
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return "";
}
