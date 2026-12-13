import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { ResourceCoordinator } from "../../src/local/process/resource-admission.mjs";
import { resourceCommandProfile } from "../../src/local/process/resource-command-profile.mjs";
import { createResourceWaiter, selectedResourceWaiter } from "../../src/local/process/resource-waiters.mjs";
import { healthyResourceHost } from "./healthy-resource-host.mjs";

const request = resourceCommandProfile("cargo", ["test", "--workspace"]);
const clock = Date.now();
const options = {
  sampleHost: async () => ({ ...await healthyResourceHost(), sampled_at_ms: clock }),
  now: () => clock, sampleProcessStarts: async () => ({}), sampleProcessParents: async () => ({}),
};

export async function assertAdmissionCompensation(mode) {
  const root = mkdtempSync(join(tmpdir(), "mbm-compensate-"));
  try {
    class Fault extends ResourceCoordinator {
      createLease(...args) {
        const lease = super.createLease(...args);
        const file = join(this.waitersDir, readdirSync(this.waitersDir)[0]);
        const other = "9".repeat(64);
        if (mode === "throw") writeFileSync(file, Buffer.alloc(20 * 1024));
        else writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file)), token: other }));
        if (mode === "both") writeFileSync(this.leasePath(lease.lease_id), JSON.stringify({ ...lease, token: other }));
        return lease;
      }
    }
    const coordinator = new Fault({ ...options, root, evaluate: () => ({ admitted: true }) });
    await assert.rejects(coordinator.acquire(request, { cwd: root }), (error) => {
      if (mode === "both") assert.ok(error instanceof AggregateError && error.errors.length === 2);
      return true;
    });
    assert.equal(readdirSync(coordinator.leasesDir).length, mode === "both" ? 1 : 0);
    assert.equal(readdirSync(coordinator.waitersDir).length, 1);
    if (mode === "both") assert.equal(JSON.parse(readFileSync(join(coordinator.leasesDir, readdirSync(coordinator.leasesDir)[0]))).token, "9".repeat(64));
  } finally { rmSync(root, { recursive: true, force: true }); }
}

export async function measureAdmissionQueue(count) {
  const root = mkdtempSync(join(tmpdir(), "mbm-admission-bounded-"));
  const costs = { count, scans: 0, reads: 0, writes: 0, decisionCalls: 0, lockWait: 0, lockHeld: 0, schedule: 0 };
  try {
    class Instrumented extends ResourceCoordinator {
      pruneAndReadWaiters(...args) {
        const waiters = super.pruneAndReadWaiters(...args);
        costs.scans++; costs.reads += waiters.length;
        return waiters;
      }
      writeJson(...args) { costs.writes++; return super.writeJson(...args); }
      withLock(callback, ...args) {
        const pending = performance.now();
        return super.withLock(() => {
          const entered = performance.now();
          costs.lockWait += entered - pending;
          try { return callback(); } finally { costs.lockHeld += performance.now() - entered; }
        }, ...args);
      }
    }
    const coordinator = new Instrumented({ ...options, root, evaluate: () => {
      costs.decisionCalls++; return { admitted: false, reason: "cpu_reservation" };
    } });
    coordinator.ensureRoot();
    const lease = coordinator.createLease(request, root);
    const waiting = Array.from({ length: count - 1 }, (_, i) => createResourceWaiter(coordinator.waitersDir,
      { ...request, priority: i % 2 ? "ordinary" : "background" }, 300_000, clock - i));
    const start = performance.now();
    for (let i = 0; i < count; i++) await assert.rejects(coordinator.acquire(request, { cwd: root }), { code: "MBM_RESOURCE_BUSY" });
    costs.elapsed = performance.now() - start;
    assert.equal(costs.reads, count * count);
    const pickStart = performance.now();
    for (let i = 0; i < count; i++) {
      const chosen = selectedResourceWaiter(waiting, [lease], {}, () => ({ admitted: true }), clock);
      assert.equal(chosen.waiter_id, waiting.filter((w) => w.request.priority === "ordinary").at(-1).waiter_id);
    }
    costs.schedule = performance.now() - pickStart;
    return costs;
  } finally { rmSync(root, { recursive: true, force: true }); }
}
