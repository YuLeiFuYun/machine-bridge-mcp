import assert from "node:assert/strict";
import fc from "fast-check";
import { BoundedOutput } from "../src/local/process/bounded-output.mjs";
import { ProcessOutputStream } from "../src/local/process/settlement.mjs";

const queued = new ProcessOutputStream(1024 * 1024);
assert.equal(queued.storage.length, 0, "unused continuation preallocates full storage");
const incremental = Buffer.from("a甲".repeat(96));
for (let n = 1; n <= 5; n++) {
  queued.append(incremental);
  const snapshot = queued.read(0, 4096);
  assert.equal(snapshot.data, incremental.toString().repeat(n));
  assert.equal(snapshot.next_offset, incremental.length * n);
  assert(queued.storage.length <= 4096);
}
queued.append(Buffer.alloc(queued.maximumBytes - 1, 120));
assert.equal(queued.storage.length, queued.maximumBytes);
const part = queued.read(0, 4);
assert.equal(part.truncated_before, true);
assert.equal(part.start_offset, 5 * incremental.length - 1);
assert.equal(part.encoding, "base64");
assert.deepEqual(Buffer.from(part.data_base64, "base64"), Buffer.of(incremental.at(-1), 120, 120, 120));

const lazy = new BoundedOutput(1024 * 1024);
assert.equal(lazy.fullBuffer.length + lazy.tailBuffer.length, 0, "empty capture preallocates output capacity");
lazy.append(Buffer.from("short"));
assert(lazy.fullBuffer.length <= 4096 && lazy.tailBuffer.length === 0);
assert.equal(lazy.full.toString(), "short");
lazy.append(Buffer.alloc(lazy.maximum, 122));
assert.equal(lazy.fullBuffer.length, 0, "truncated capture retains the superseded full copy");
assert.equal(lazy.head.length + lazy.tailBuffer.length, lazy.maximum);
assert.equal(lazy.full, null);
const literal = Buffer.from("\uFEFFa😀é界\uFEFF好🙂z");
for (let cap = 1; cap <= literal.length; cap++) {
  const partitioned = new BoundedOutput(cap);
  for (const byte of literal) partitioned.append(Buffer.of(byte));
  if (cap === literal.length) assert.equal(partitioned.text(), literal.toString());
  else {
    const [head, tail] = partitioned.text().split(/\n\n\[truncated \d+ bytes; preserved beginning and end\]\n\n/);
    assert.doesNotMatch(head + tail, /\ufffd/);
    assert(literal.toString().startsWith(head) && literal.toString().endsWith(tail));
    assert.equal(partitioned.truncatedBytes, literal.length - Buffer.byteLength(head + tail));
  }
}

const capacity = 128;
const chunk = Buffer.alloc(4 * 1024 * 1024, 120);
const stream = new ProcessOutputStream(capacity);
const output = new BoundedOutput(capacity, { headBytes: 40 });
const originalConcat = Buffer.concat;
try {
  Buffer.concat = (buffers, length) => {
    assert(buffers.reduce((sum, bytes) => sum + bytes.length, 0) <= capacity,
      "output append allocated discarded producer bytes");
    return originalConcat(buffers, length);
  };
  stream.append(chunk);
  output.append(chunk);
  output.append(chunk);
} finally { Buffer.concat = originalConcat; }
for (const bytes of [stream.buffer, output.head, output.tail]) {
  assert(bytes.buffer.byteLength <= Math.max(Buffer.poolSize * 2, capacity),
    "retained output kept an oversized backing allocation");
  assert.notEqual(bytes.buffer, chunk.buffer, "retained output aliases the producer allocation");
}
chunk.fill(121);
assert.equal(stream.read(0, capacity).data, "x".repeat(capacity));
assert(output.text().startsWith("x".repeat(40)) && output.text().endsWith("x".repeat(88)),
  "producer mutation changed a retained output snapshot");
assert.equal(stream.baseOffset, chunk.length - capacity);
assert.equal(output.truncatedBytes, chunk.length * 2 - capacity);

const amplificationCapacity = 1024 * 1024;
const amplificationStream = new ProcessOutputStream(amplificationCapacity);
const amplificationOutput = new BoundedOutput(amplificationCapacity);
const amplificationChunk = Buffer.alloc(4096, 97);
let concatenatedBytes = 0;
try {
  Buffer.concat = (buffers, length) => {
    concatenatedBytes += buffers.reduce((sum, bytes) => sum + bytes.length, 0);
    return originalConcat(buffers, length);
  };
  for (let index = 0; index < 513; index += 1) {
    amplificationStream.append(amplificationChunk);
    amplificationOutput.append(amplificationChunk);
  }
} finally { Buffer.concat = originalConcat; }
assert(concatenatedBytes < amplificationCapacity * 4,
  `bounded output re-copied retained windows instead of only incoming bytes (${concatenatedBytes} bytes concatenated)`);

fc.assert(fc.property(
  fc.integer({ min: 1, max: 128 }),
  fc.array(fc.string({ unit: fc.constantFrom("a", "b", "c"), maxLength: 200 }), { maxLength: 25 }),
  (maximum, chunks) => {
    const all = Buffer.from(chunks.join(""));
    const retained = new ProcessOutputStream(maximum);
    const diagnostic = new BoundedOutput(maximum);
    for (const part of chunks) { retained.append(part); diagnostic.append(part); }
    const expected = all.subarray(Math.max(0, all.length - maximum));
    assert.deepEqual(retained.buffer, expected);
    assert.equal(retained.totalBytes, all.length);
    assert.equal(retained.baseOffset, all.length - expected.length);
    const read = retained.read(0, maximum);
    assert.equal(read.data, expected.toString());
    assert.equal(read.next_offset, all.length);
    if (all.length <= maximum) assert.equal(diagnostic.text(), all.toString());
    else {
      assert(diagnostic.text().startsWith(all.subarray(0, diagnostic.headLimit).toString()));
      if (diagnostic.tailLimit) assert(diagnostic.text().endsWith(all.subarray(-diagnostic.tailLimit).toString()));
      assert.equal(diagnostic.truncatedBytes, all.length - maximum);
    }
  },
), { numRuns: 200, seed: 201 });
console.log("output allocation bounds, ownership and partition properties ok");
