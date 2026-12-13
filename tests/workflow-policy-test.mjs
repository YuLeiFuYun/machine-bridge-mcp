import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyWorkflowPolicy } from "../.github/scripts/workflow-policy.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const verified = verifyWorkflowPolicy(root);
assert.deepEqual(verified.files, [
  "ci.yml",
  "codeql.yml",
  "dependency-review.yml",
  "governance.yml",
  "scorecard.yml",
  "workflow-policy.yml",
]);
assert(verified.actions >= 20, "workflow policy action inventory unexpectedly shrank");

verifyCheckoutAttributes();

for (const [from, to, failure] of [
  ["    name: Ubuntu / full", "    name: Ubuntu / smoke", "lost required full job name"],
  ["    name: Ubuntu / full", "    name: Ubuntu / full\n    if: false", "missing or conditional"],
  ["      - run: npm run check:full", "      - run: npm run check:full\n      - run: npm run install:test", "exactly one post-install gate"],
  ["        run: npm run consumer-security:test -- --verify-acceptance", "        run: npm run consumer-security:test", "lost required executable run command"],
  ["      - run: npm audit signatures", "      - run: npm audit signatures\n        continue-on-error: true", "missing or conditional"],
]) {
  withFixture((fixture) => {
    replace(fixture, "ci.yml", from, to);
    expectFailure(fixture, failure);
  });
}

withFixture((fixture) => {
  replace(
    fixture,
    "ci.yml",
    "      - run: npm run check:full",
    "      # run: npm run check:full\n      - run: npm run check:fast",
  );
  expectFailure(fixture, "lost required executable run command: npm run check:full");
});

withFixture((fixture) => {
  replace(
    fixture,
    "ci.yml",
    "      - run: npm run check:platform",
    "      - run: npm run check:platform -- --help",
  );
  expectFailure(fixture, "lost required executable run command: npm run check:platform");
});

withFixture((fixture) => {
  replace(
    fixture,
    "dependency-review.yml",
    "          fail-on-severity: moderate",
    "          # fail-on-severity: moderate\n          license-check: allow",
  );
  expectFailure(fixture, "action actions/dependency-review-action lost required input fail-on-severity: moderate");
});

withFixture((fixture) => {
  replace(
    fixture,
    "codeql.yml",
    "          queries: security-extended,security-and-quality",
    "          # queries: security-extended,security-and-quality\n          queries: default",
  );
  expectFailure(fixture, "action github/codeql-action/init lost required input queries: security-extended,security-and-quality");
});

withFixture((fixture) => {
  replace(
    fixture,
    "workflow-policy.yml",
    "      - name: Run workflow policy fault injection\n        run: node tests/workflow-policy-test.mjs",
    "      - name: node tests/workflow-policy-test.mjs\n        run: node --version",
  );
  expectFailure(fixture, "lost required executable run command: node tests/workflow-policy-test.mjs");
});

withFixture((fixture) => {
  replace(
    fixture,
    "workflow-policy.yml",
    "name: Workflow Policy Gate",
    "# name: Workflow Policy Gate\nname: Workflow Policy Disabled",
  );
  expectFailure(fixture, "lost required top-level name: Workflow Policy Gate");
});

withFixture((fixture) => {
  replaceAction(fixture, "ci.yml", "actions/checkout", "actions/checkout@v7");
  expectFailure(fixture, "dynamic, malformed, or unpinned action reference");
});

withFixture((fixture) => {
  replace(fixture, "ci.yml", "  pull_request:\n", "  pull_request_target:\n");
  expectFailure(fixture, "prohibited pull_request_target");
});

withFixture((fixture) => {
  replace(fixture, "governance.yml", "          persist-credentials: false\n", "");
  expectFailure(fixture, "checkout must disable persisted credentials");
});

withFixture((fixture) => {
  replace(fixture, "workflow-policy.yml", "    timeout-minutes: 5", "    timeout-minutes: 31");
  expectFailure(fixture, "timeout from 1 to 30 minutes");
});

withFixture((fixture) => {
  replace(fixture, "governance.yml", "            node scripts/commit-message-check.mjs --title \"$PR_TITLE\"", "            node scripts/commit-message-check.mjs --title \"${{ github.event.pull_request.title }}\"");
  expectFailure(fixture, "interpolates github.event data directly");
});

withFixture((fixture) => {
  replace(fixture, "codeql.yml", "      contents: read\n      packages: read", "      contents: write\n      packages: read");
  expectFailure(fixture, "grants unreviewed contents: write");
});

withFixture((fixture) => {
  rmSync(join(fixture, ".github", "workflows", "workflow-policy.yml"));
  expectFailure(fixture, "required workflow is missing: workflow-policy.yml");
});

withFixture((fixture) => {
  replaceAction(fixture, "workflow-policy.yml", "actions/setup-node", "example/unreviewed-action@" + "a".repeat(40));
  expectFailure(fixture, "uses unreviewed action example/unreviewed-action");
});

withFixture((fixture) => {
  replaceAction(fixture, "workflow-policy.yml", "actions/setup-node", "${{ matrix.action }}");
  expectFailure(fixture, "dynamic, malformed, or unpinned action reference");
});

withFixture((fixture) => {
  const path = workflowPath(fixture, "governance.yml");
  writeFileSync(path, Buffer.from([0xff, 0xfe, 0xfd]));
  expectFailure(fixture, "is not valid UTF-8");
});

withFixture((fixture) => {
  replace(fixture, "dependency-review.yml", "group: dependency-review-${{ github.workflow }}-${{ github.ref }}", "group: dependency-review-${{ github.ref }}");
  expectFailure(fixture, "must bind github.workflow and github.ref");
});

withFixture((fixture) => {
  const path = workflowPath(fixture, "governance.yml");
  const target = join(fixture, "outside.yml");
  writeFileSync(target, readFileSync(path));
  unlinkSync(path);
  try {
    symlinkSync(target, path);
  } catch (error) {
    if (["EPERM", "EACCES", "ENOTSUP"].includes(error?.code)) return;
    throw error;
  }
  expectFailure(fixture, "must be a regular file and not a symbolic link");
});

withFixture((fixture) => {
  const path = workflowPath(fixture, "governance.yml");
  const target = join(fixture, "hard-linked-governance.yml");
  try {
    linkSync(path, target);
  } catch (error) {
    if (["EPERM", "EACCES", "ENOTSUP"].includes(error?.code)) return;
    throw error;
  }
  expectFailure(fixture, "must not have multiple hard links");
});

for (const expression of [
  "$" + "{{ github.event.pull_request.title }}",
  "$" + "{{ github['event'].pull_request.title }}",
  "$" + "{{ github.event['pull_request']['title'] }}",
  "$" + "{{ format('{0}', github.event.pull_request.title) }}",
  "$" + "{{ toJSON(github.event) }}",
  "$" + "{{ (github.event.pull_request.title) }}",
  "$" + "{{ github . event . pull_request . title }}",
  "$" + "{{ GitHub.EVENT.pull_request.title }}",
  "$" + "{{ github[format('ev{0}', 'ent')].pull_request.title }}",
  "$" + "{{ toJSON(github) }}",
]) {
  for (const body of [`echo "${expression}"`, `|\n          echo "${expression}"`, `\n          echo "${expression}"`, `"echo\n          ${expression}"`]) {
    withFixture((fixture) => {
      const prefix = body.startsWith("\n") ? "      - run:" : "      - run: ";
      replace(fixture, "ci.yml", "      - run: npm --version", prefix + body);
      expectFailure(fixture, "interpolates github.event data directly");
    });
  }
}

for (const expression of [
  "$" + "{{ github.event_name }}", "$" + "{{ github['ref'] }}",
  "$" + "{{ format('github.event') }}", "$" + "{{ format('''github.event'' }}') }}",
]) {
  withFixture((fixture) => {
    replace(fixture, "ci.yml", "      - run: npm --version", `      - run: npm --version\n      - run: echo "${expression}"`);
    verifyWorkflowPolicy(fixture);
  });
}

for (const count of [80, 8_000]) {
  withFixture((fixture) => {
    replace(fixture, "ci.yml", "      - run: npm --version", "      - run: echo $" + "{{ " + "'".repeat(count));
    expectFailure(fixture, "unterminated shell expression");
  });
}

for (const permissions of ["{ contents: write }", "read-all"]) {
  withFixture((fixture) => {
    replace(fixture, "ci.yml", "    timeout-minutes: 20",
      `    timeout-minutes: 20\n    permissions: ${permissions}`);
    expectFailure(fixture, "uses unreviewed inline permissions");
  });
}
withFixture((fixture) => {
  replace(fixture, "ci.yml", "    timeout-minutes: 20", "    timeout-minutes: 20\n    permissions: {}");
  verifyWorkflowPolicy(fixture);
});
withFixture((fixture) => {
  replace(fixture, "ci.yml", "      - run: npm --version",
    "      - run: npm --version\n        env:\n          PR_TITLE: $" + "{{ github.event.pull_request.title }}");
  verifyWorkflowPolicy(fixture);
});


for (const [before, after] of [
  ["      - run: npm --version", '      - "run": echo $' + "{{ github.event.pull_request.title }}"],
  ["      - run: npm --version", "      - 'run': echo $" + "{{ github.event.pull_request.title }}"],
  ["      - run: npm --version", "      - { run: 'echo $" + "{{ github.event.pull_request.title }}' }"],
  ["      - run: npm --version", '      - "uses": example/unreviewed@v1'],
  ["    timeout-minutes: 20", '    timeout-minutes: 20\n    "permissions":\n      contents: write'],
  ["    timeout-minutes: 20", '    timeout-minutes: 20\n    permissions:\n      "contents": write'],
  ["  pull_request:\n", '  pull_request:\n  "pull_request_target":\n'],
  ["      - run: npm --version", "      - run: &command echo $"+ "{{ github.event.pull_request.title }}"],
  ["      - run: npm --version", "      - ? run\n        : echo $"+ "{{ github.event.pull_request.title }}"],
  ["    steps:\n", "    steps: [{ run: echo unsafe }]\n"],
  ["      - run: npm --version", "      - &command { run: 'echo $"+ "{{ github.event.pull_request.title }}' }"],
  ["      - run: npm --version", "      - *command"],
  ["      - run: npm --version", "      - !<tag:yaml.org,2002:map> { run: echo unsafe }"],
]) {
  withFixture((fixture) => {
    replace(fixture, "ci.yml", before, after);
    expectFailure(fixture, "must use plain keys and block mappings");
  });
}
withFixture((fixture) => {
  replace(fixture, "ci.yml", "      - run: npm --version",
    '      - run: npm --version\n      - run: |\n          printf "%s\\n" \'"run": literal\' \'{ contents: write }\' \'*alias\'');
  verifyWorkflowPolicy(fixture);
});

console.log(`workflow policy test ok (${verified.files.length} workflows, ${verified.actions} pinned action references)`);

function verifyCheckoutAttributes() {
  const paths = [
    ".github/workflows/ci.yml",
    ".github/workflows/example.yaml",
    "toolchain/worker-runtime-types-seed.b64",
  ];
  const result = spawnSync("git", ["check-attr", "text", "eol", "--", ...paths], {
    cwd: root,
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
  });
  assert.equal(result.status, 0, `git check-attr failed: ${result.stderr || result.error?.message || "unknown error"}`);
  const values = new Map(result.stdout.trim().split(/\r?\n/).map((line) => {
    const match = line.match(/^(.*): (text|eol): (.*)$/);
    assert(match, `unexpected git check-attr output: ${line}`);
    return [`${match[1]}:${match[2]}`, match[3]];
  }));
  for (const file of paths) {
    assert.equal(values.get(`${file}:text`), "set", `${file} is not normalized as text`);
    assert.equal(values.get(`${file}:eol`), "lf", `${file} is not forced to LF at checkout`);
  }
}

function withFixture(callback) {
  const fixture = mkdtempSync(join(tmpdir(), "mbm-workflow-policy-"));
  try {
    cpSync(join(root, ".github"), join(fixture, ".github"), { recursive: true });
    callback(fixture);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}

function workflowPath(fixture, name) {
  return join(fixture, ".github", "workflows", name);
}

function replace(fixture, name, before, after) {
  const path = workflowPath(fixture, name);
  const source = readFileSync(path, "utf8");
  assert(source.includes(before), `fixture mutation anchor missing in ${name}: ${before}`);
  writeFileSync(path, source.replace(before, after));
}

function replaceAction(fixture, name, action, replacement) {
  const source = readFileSync(workflowPath(fixture, name), "utf8");
  const reference = source.match(new RegExp(escapeRegex(action) + "@[0-9a-f]{40}\\b"));
  assert(reference, "fixture is missing the pinned action " + action);
  replace(fixture, name, reference[0], replacement);
}

function expectFailure(fixture, expected) {
  assert.throws(() => verifyWorkflowPolicy(fixture), error => {
    assert.match(String(error?.message || error), new RegExp(escapeRegex(expected)));
    return true;
  });
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
