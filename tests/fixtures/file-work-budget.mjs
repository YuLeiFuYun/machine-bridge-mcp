import assert from "node:assert/strict";
import { link, mkdtemp, open, rename, readFile, readdir, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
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
