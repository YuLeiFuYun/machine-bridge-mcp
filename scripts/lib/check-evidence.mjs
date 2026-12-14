import { relative } from "node:path";

// The Node reporter is paired with spec. IPC carries only bounded scenario IDs
// and counters, not paths, titles, error messages or untrusted test output.
const cases = [
  ["usage-view", "test:runtime", "tests/usage-visual-test.mjs", "offline usage: real CLI exports in isolated Chromium, four viewports, two languages and two themes"],
  ["navigation", "test:apps-computer", "tests/computer-use-navigation-test.mjs", "offline Chromium: use production DOM renderer, stop on document replacement and unknown dispatch"],
  ["report-export", "test:apps-computer", "tests/computer-use-report-export-test.mjs", "offline Chromium: select a report by row header and verify the actual CSV artifact"],
  ["report-refusal", "test:apps-computer", "tests/computer-use-report-export-test.mjs", "offline Chromium: decline incomplete rows, recheck binding at dispatch and never replay"],
];
const integrations = new Map([
  ["worker:integration-test", ["worker-loopback", "worker OAuth/MCP integration test ok", "worker integration test skipped"]],
  ["oauth-browser:test", ["oauth-navigation", "OAuth browser navigation test ok", "OAuth browser navigation test skipped"]],
]);

export const requiredScenarios = Object.freeze([...cases, ...integrations.values()].map(([id]) => id).sort());
export const nativeBuild = "macos-native-build";

export default async function* report(source) {
  const passed = new Set();
  let summary;
  let notApplicable = 0;
  for await (const { type, data } of source) {
    if (type === "test:summary" && !data.file) summary = data;
    if (type !== "test:pass" || data.nesting !== 0 || !data.file) continue;
    const file = relative(process.cwd(), data.file).replaceAll("\\", "/");
    const native = file === "tests/macos-native-build-test.mjs" && data.name === "macOS native Swift tools compile with optimization";
    if (native && data.skip !== undefined && process.platform !== "darwin") notApplicable++;
    if (data.skip !== undefined || data.todo !== undefined) continue;
    if (native) passed.add(nativeBuild);
    for (const [id, , path, title] of cases) {
      if (file === path && data.name === title) passed.add(id);
    }
  }
  if (summary?.success) process.send({
    type: "mbm-check-summary", counts: summary.counts, notApplicable, passed: [...passed],
  });
  yield "";
}

export function taskEvidence(task, nodeTest) {
  const integration = integrations.get(task);
  const scenarios = cases.filter(([, owner]) => owner === task).map(([id]) => id);
  const passed = new Set();
  let summary;
  let duplicate = false;
  let skipped = "";
  return {
    message(value) {
      if (value?.type !== "mbm-check-summary") return;
      if (summary) duplicate = true;
      summary = value;
    },
    line(value) {
      const line = value.replace(/^# /, "");
      const marker = "MBM_TEST_SKIP:";
      if (line.startsWith(marker)) skipped ||= line.slice(marker.length).trim().slice(0, 300) || "explicit skip";
      if (integration && line.startsWith(integration[2])) skipped ||= "required integration environment unavailable";
      if (integration && line === integration[1]) passed.add(integration[0]);
      // Also surface TAP from standalone scripts. Node --test uses structured
      // events, so its arbitrary diagnostic output cannot fake a skipped case.
      if (!nodeTest && (/^(?:ok|not ok)\s+\d+.* # (?:SKIP|TODO)\b/i.test(line)
          || /^(?:ℹ\s+)?(?:skipped|todo)\s+[1-9]\d*\s*$/u.test(line))) skipped ||= "Node skip or todo";
    },
    finish() {
      let notApplicable = 0;
      if (nodeTest) {
        const counts = summary?.counts;
        notApplicable = summary?.notApplicable;
        if (duplicate || !Array.isArray(summary?.passed)
            || ![counts?.passed, counts?.skipped, counts?.todo, notApplicable].every(n => Number.isSafeInteger(n) && n >= 0)
            || counts.failed !== 0 || counts.cancelled !== 0
            || notApplicable > counts.skipped || notApplicable > 1
            || (notApplicable && (task !== "test:platform-unit" || process.platform === "darwin"))) {
          throw new Error("missing or inconsistent Node test execution evidence: " + task);
        }
        if (counts.skipped > notApplicable || counts.todo) {
          skipped ||= (counts.skipped - notApplicable) + " skipped, " + counts.todo + " todo";
        }
        for (const id of scenarios) if (summary.passed.includes(id)) passed.add(id);
      }
      if (integration) scenarios.push(integration[0]);
      const missing = scenarios.filter(id => !passed.has(id));
      if (task === "test:platform-unit" && !notApplicable && !summary?.passed?.includes(nativeBuild)) missing.push(nativeBuild);
      if (missing.length && !skipped) throw new Error("missing required test evidence: " + missing.join(", "));
      if (missing.length && skipped) skipped += " (not run: " + missing.join(", ") + ")";
      return { skipped, passed: [...passed], notApplicable };
    },
  };
}
