import assert from "node:assert/strict";
import { link, mkdtemp, open, rename, readFile, readdir, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { publicError } from "../../src/local/core/errors.mjs";
import { FileMutationCoordinator } from "../../src/local/core/filesystem-identity.mjs";
import { WorkspaceFileService, readBoundedFile, sha256, commitPatchTransaction } from "../../src/local/files/workspace-file-service.mjs";

async function fixture(run) {
  const root = await mkdtemp(join(tmpdir(), "mbm-patch-work-"));
  const path = (name) => join(root, name);
  const coordinator = new FileMutationCoordinator();
  const service = (patchLimits = {}, options = {}) => new WorkspaceFileService({
    workspace: root, policyGate: { assert() {} }, displayPath: (name) => name,
    resolveExistingPath: path, resolveWritePath: path, throwIfCancelled() {},
    withMutationPaths: coordinator.withPaths.bind(coordinator), patchLimits, ...options,
  });
  try { await run({ path, service, root }); }
  finally { await rm(root, { recursive: true, force: true }); }
}

test("an edit mismatch recommends one real readable line and a bounded character-safe preview", () => fixture(async ({ path, service }) => {
  const reader = service();
  const mismatch = async (raw, old_text, number) => {
    await writeFile(path("a"), raw);
    const source = await reader.readFile({ path: "a", max_bytes: Buffer.byteLength(raw) });
    await assert.rejects(reader.editFile({ path: "a", old_text, new_text: "unused" }), (error) => {
      const { details } = publicError(error);
      assert.equal(details.reason, "text_not_found");
      assert.deepEqual(details.candidate_lines, { start: number, end: number });
      assert(number <= source.total_lines);
      assert(details.candidate_snippet.isWellFormed());
      assert(Buffer.byteLength(JSON.stringify(details)) <= 4096);
      assert.doesNotMatch(details.candidate_snippet, /unrelated|[\r\n]/);
      assert.match(details.candidate_snippet, /header/);
      if (raw.startsWith("header ")) assert.match(details.candidate_snippet, /…$/);
      return true;
    });
    assert.equal(await readFile(path("a"), "utf8"), raw);
  };
  await writeFile(path("a"), "first-row\r\n}\r\n");
  for (const old_text of ["   ", "wrong-row}\nmissing"]) {
    await assert.rejects(reader.editFile({ path: "a", old_text, new_text: "unused" }),
      { code: "not_found", details: { reason: "text_not_found" } });
  }
  await mismatch("header\n", "header\nwrong", 1);
  await mismatch("header\r\n" + "unrelated".repeat(70_000), "header\nwrong", 1);
  await mismatch("header " + "🙂".repeat(301_000), "header\nwrong", 1);
  await mismatch("header-label draft\r\n  header-label  \r\n", "header-label\nwrong", 2);
  await mismatch("header " + "\t".repeat(700_000) + "done", "header\nwrong", 1);
  await mismatch("\n".repeat(40_000) + "header", "header\nwrong", 40_001);
}));

test("numbered windows stop at the reported end, local and hosted", () => fixture(async ({ path, service }) => {
  for (const eol of ["\n", "\r\n"]) for (const suffix of ["", eol]) for (const rows of [[""], ["甲", "", "🙂"]]) {
    const raw = rows.join(eol) + suffix;
    await writeFile(path("a"), raw);
    for (const origin of ["local", "relay"]) {
      const read = (options) => service().readFile({ path: "a", ...options }, { authority: { origin } });
      const numbered = rows.map((row, index) => String(index + 1).padStart(4) + " | " + row);
      assert.equal((await read({})).content, raw);
      assert.equal((await read({ with_line_numbers: true })).content, numbered.join("\n"));
      for (const [index, row] of numbered.entries()) {
        const start_line = index + 1;
        const options = { start_line, with_line_numbers: true, max_bytes: Buffer.byteLength(row) };
        const page = await read(options);
        assert.equal(page.content, row);
        assert.equal(page.end_line, start_line);
        assert.equal(page.next_start_line, start_line < rows.length ? start_line + 1 : undefined);
        assert.equal((await read({ ...options, end_line: start_line })).content, row);
        await assert.rejects(read({ ...options, max_bytes: options.max_bytes - 1 }), { code: "limit_exceeded" });
      }
    }
  }
}));

test("replaying read_file hints preserves the original budget and line numbering through EOF", () => fixture(async ({ path, service }) => {
  const rows = Array.from({ length: 600 }, (_, n) => String(n + 1).padStart(3, "0") + "甲".repeat(1364));
  const raw = rows.join("\n") + "\n";
  assert.equal(Buffer.byteLength(raw), 600 * 4096);
  await writeFile(path("a"), raw);
  const reader = service();
  for (const options of [{}, { max_bytes: 512_000, with_line_numbers: true }]) {
    let args = { path: "a", ...options };
    const pieces = [];
    for (let start = 1; start <= rows.length;) {
      const page = await reader.readFile(args);
      assert.equal(page.start_line, start);
      assert(page.end_line >= start && page.end_line <= rows.length);
      assert(Buffer.byteLength(page.content) <= (options.max_bytes ?? 1024 * 1024));
      if (start === 1) assert.equal(page.end_line, options.with_line_numbers ? 124 : 256);
      pieces.push(page.content);
      start = page.end_line + 1;
      if (start > rows.length) {
        assert.equal(page.truncated, false);
        assert.equal(page.next_action_affordance, undefined);
        assert.equal(page.next_start_line, undefined);
      } else {
        assert.equal(page.truncated, true);
        assert.equal(page.next_start_line, start);
        const { action, ...next } = page.next_action_affordance;
        assert.equal(action, "read_file");
        assert.deepEqual(next, { path: "a", start_line: start, ...options });
        assert.doesNotMatch(page.pagination_guidance, /end_line=\d/);
        args = next;
      }
    }
    const expected = rows.map((row, i) => String(i + 1).padStart(4) + " | " + row).join("\n");
    assert.equal(options.with_line_numbers ? pieces.join("\n") : pieces.join(""), options.with_line_numbers ? expected : raw);
  }
}));

test("range diagnostics distinguish EOF, reversed input, content and encoded result limits", () => fixture(async ({ path, service }) => {
  const reader = service();
  await writeFile(path("a"), "甲".repeat(10) + "\r\n");
  for (const origin of ["local", "relay"]) {
    const read = (args) => reader.readFile({ path: "a", ...args }, { authority: { origin } });
    for (const end of [{}, { end_line: 3 }]) {
      await assert.rejects(read({ start_line: 2, ...end }), { details: { reason: "line_out_of_range", total_lines: 1 } });
    }
    await assert.rejects(read({ start_line: 2, end_line: 1 }), { details: { reason: "invalid_line_range" } });
    for (const end of [{}, { end_line: 1 }]) {
      await assert.rejects(read({ max_bytes: 8, ...end }), {
        code: "limit_exceeded", message: /max_bytes.*32 > 8/,
        details: { reason: "read_limit", selected_bytes: 32, maximum_bytes: 8 },
      });
    }
    assert.equal((await read({ max_bytes: 32 })).content, "甲".repeat(10) + "\r\n");
  }
  const relay = (args) => reader.readFile({ path: "a", ...args }, { authority: { origin: "relay" } });
  const escaped = '"\\'.repeat(18_000);
  await writeFile(path("a"), escaped);
  for (const end of [{}, { end_line: 1 }]) {
    await assert.rejects(relay(end), (error) => {
      assert.equal(error.details?.reason, "hosted_read_result_limit");
      assert.equal(error.details.selected_content_bytes, 36_000);
      assert.equal(error.details.maximum_result_bytes, 65_536);
      assert(error.details.actual_result_bytes > 72_000);
      return true;
    });
  }
  const row = '"\\'.repeat(19) + "甲\t\r\n";
  await writeFile(path("a"), row.repeat(1200));
  let assembled = "";
  for (let start_line = 1; start_line <= 1200;) {
    const page = await relay({ start_line, with_line_numbers: true });
    assert(Buffer.byteLength(JSON.stringify(page)) <= 65_536);
    assert.equal(page.start_line, start_line);
    assert(page.end_line >= start_line);
    assembled += (assembled ? "\n" : "") + page.content;
    if (!page.truncated) break;
    assert.equal(page.next_start_line, page.end_line + 1);
    start_line = page.next_start_line;
  }
  assert.equal(assembled, Array.from({ length: 1200 }, (_, n) => String(n + 1).padStart(4) + " | " + row.slice(0, -2)).join("\n"));
}));

test("a numbering width change counts the new padding on every row", () => fixture(async ({ path, service }) => {
  await writeFile(path("a"), "\r\n".repeat(10_000));
  for (const origin of ["local", "relay"]) {
    const read = (max_bytes) => service().readFile({ path: "a", start_line: 9999, with_line_numbers: true, max_bytes }, { authority: { origin } });
    assert.equal((await read(16)).content, "9999 | ");
    assert.equal((await read(17)).content, " 9999 | \n10000 | ");
  }
}));

const patch = "*** Begin Patch\n*** Update File: a\n@@\n-x\n+甲\n@@\n-y\n+🙂\n*** Add File: b\n+é\n*** End Patch";
test("one operation, path, source, output, hunk and match budget across the whole envelope", () => fixture(async ({ path, service, root }) => {
  await writeFile(path("a"), "x\ny\n");
  await assert.rejects(service({ writeBytes: 2 }, {
    resolveWritePath() { assert.fail("over-budget additions must stop before path preparation"); },
  }).applyPatch({ patch: "*** Begin Patch\n*** Add File: b\n+é\n*** End Patch" }),
  (error) => error.code === "limit_exceeded" && error.details?.dimension === "writeBytes");
  // Four bytes on each of prepare, precommit and moved-backup reads.
  const exact = { operations: 2, paths: 2, readBytes: 12, writeBytes: 12, hunks: 2, comparisons: 2, candidates: 3, sourceLines: 2, envelopeLines: patch.split("\n").length, matchUnits: 10 };
  for (const [dimension, max] of Object.entries(exact)) {
    await assert.rejects(service({ [dimension]: max - 1 }).applyPatch({ patch }),
      (error) => error.code === "limit_exceeded" && error.details?.dimension === dimension, dimension);
    assert.equal(await readFile(path("a"), "utf8"), "x\ny\n");
    assert.deepEqual(await readdir(root), ["a"]);
  }
  await service(exact).applyPatch({ patch });
  assert.equal(await readFile(path("a"), "utf8"), "甲\n🙂\n");
  assert.equal(await readFile(path("b"), "utf8"), "é\n");
}));

test("shared match budget includes cold scans, multiple sources and alternate match passes", () => fixture(async ({ path, service }) => {
  await writeFile(path("a"), "x  \n");
  await writeFile(path("b"), "y\n");
  const multi = "*** Begin Patch\n*** Update File: a\n@@\n-x\n+first\n*** Update File: b\n@@\n-y\n+second\n*** End Patch";
  await assert.rejects(service({ candidates: 2 }).applyPatch({ patch: multi }),
    (err) => err.details?.dimension === "candidates");
  assert.equal(await readFile(path("a"), "utf8"), "x  \n");
  await service({ candidates: 3 }).applyPatch({ patch: multi });
  assert.equal(await readFile(path("b"), "utf8"), "second\n");
}));

test("cancellation and I/O errors after a published target restore originals without stale staging", () => fixture(async ({ path, service, root }) => {
  await writeFile(path("a"), "x\ny\n");
  for (const failure of ["cancelled", "EIO", "late"]) {
    let count = 0;
    const instance = service({}, {
      throwIfCancelled() {
        if ((failure === "cancelled" && count === 1) || (failure === "late" && count === 2)) throw new Error("cancelled");
      },
      fileTransactionOptions: { async link(from, to) {
        if (failure === "EIO" && count === 1) throw Object.assign(new Error("EIO"), { code: "EIO" });
        await link(from, to);
        count++;
      } },
    });
    if (failure === "late") {
      assert.equal((await instance.applyPatch({ patch })).ok, true);
      assert.deepEqual((await readdir(root)).sort(), ["a", "b"]);
    } else {
      await assert.rejects(instance.applyPatch({ patch }), { message: failure });
      assert.equal(count, 1);
      assert.deepEqual(await readdir(root), ["a"]);
      assert.equal(await readFile(path("a"), "utf8"), "x\ny\n");
    }
  }
}));

test("staging rejects repeated object identity and incomplete update before publication", () => fixture(async ({ path, root }) => {
  const op = { kind: "add", target: path("a"), content: "new" };
  await assert.rejects(commitPatchTransaction([op, op]), /duplicate patch operation/);
  await assert.rejects(commitPatchTransaction([{ ...op, kind: "update", content: undefined }]), /inconsistent staging content/);
  assert.deepEqual(await readdir(root), []);
}));

test("large file identities are compared losslessly, including adjacent inodes", () => fixture(async ({ path }) => {
  await writeFile(path("a"), "x");
  const handle = await open(path("a"), "r");
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  const stat = prototype.stat;
  let generation = 2n ** 54n;
  let changed = false;
  try {
    prototype.stat = async function (options) {
      const info = await stat.call(this, options);
      info.ino = options?.bigint ? generation : Number(generation);
      if (changed) generation++;
      return info;
    };
    assert.equal((await readBoundedFile(path("a"), 4, "text")).buffer.toString(), "x");
    changed = true;
    await assert.rejects(readBoundedFile(path("a"), 4, "text"), { code: "conflict" });
  } finally { prototype.stat = stat; }
}));

test("a short read cannot masquerade as a consistent snapshot", () => fixture(async ({ path }) => {
  await writeFile(path("a"), "text");
  const handle = await open(path("a"), "r");
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  const read = prototype.read;
  try {
    prototype.read = async function (...args) {
      await truncate(path("a"), 1);
      return read.apply(this, args);
    };
    await assert.rejects(readBoundedFile(path("a"), 4, "text"), { code: "conflict" });
  } finally { prototype.read = read; }
}));

test("a same-content replacement during transient rename wait is not overwritten", () => fixture(async ({ path, service, root }) => {
  for (const tool of ["writeFile", "editFile"]) {
    await writeFile(path("a"), "original");
    let attempts = 0;
    const instance = service({}, { fileTransactionOptions: { async rename(from, to) {
      if (++attempts === 1) {
        await writeFile(path("replacement"), "original");
        await rename(path("replacement"), to);
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      }
      await rename(from, to);
    } } });
    const args = tool === "writeFile" ? { content: "updated", expected_sha256: sha256("original") } : { old_text: "original", new_text: "updated" };
    await assert.rejects(instance[tool]({ path: "a", ...args }), (error) => error.details?.reason === "read_generation_changed");
    assert.equal(attempts, 1);
    assert.deepEqual(await readdir(root), ["a"]);
    assert.equal(await readFile(path("a"), "utf8"), "original");
  }
}));

test("overlapping mutations check generation under the coordinator", () => fixture(async ({ path, service }) => {
  await writeFile(path("a"), "x\ny\n");
  const expected_sha256 = sha256("x\ny\n");
  const [first, second] = await Promise.allSettled([
    service().editFile({ path: "a", old_text: "x", new_text: "changed", expected_sha256 }),
    service().writeFile({ path: "a", content: "alternative", expected_sha256 }),
  ]);
  assert.equal(first.status, "fulfilled");
  assert.equal(second.reason.code, "conflict");
  assert.equal(await readFile(path("a"), "utf8"), "changed\ny\n");
}));
