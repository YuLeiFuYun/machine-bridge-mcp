import catalog from "../src/shared/tool-catalog.json" with { type: "json" };
import {
  JSON_SCHEMA_2020_12,
  ToolArgumentValidationError,
  ToolSchemaContractError,
  compileToolArgumentValidators,
} from "../src/shared/tool-argument-validation.mjs";

const validators = compileToolArgumentValidators(catalog);
assert(validators.names.length === catalog.length, "not every tool schema was compiled");
assert(validators.validate("list_dir", { path: "." }).valid, "valid list_dir arguments were rejected");
assertIssue(validators.validate("list_dir", { path: ".", unexpected: true }), "/unexpected", "additionalProperties");
assertIssue(validators.validate("read_file", { path: "x", start_line: 0 }), "/start_line", "minimum");
assertIssue(validators.validate("list_files", { max_files: "10" }), "/max_files", "type");
assert(validators.validate("server_info", {}).valid && validators.validate("server_info", { detail: "summary" }).valid
  && validators.validate("server_info", { detail: "full" }).valid, "server_info detail modes were rejected");
assertIssue(validators.validate("server_info", { detail: "verbose" }), "/detail", "enum");
// The catalog is the MCP boundary: an option that is missing here is rejected with
// additionalProperties before any handler can read it, however well the handler parses it.
for (const args of [{ allow_tab_switch: true }, { allow_tab_switch: false }, { tab_id: 7, allow_tab_switch: false }]) {
  assert(validators.validate("browser_screenshot", args).valid,
    `browser_screenshot rejected documented arguments ${JSON.stringify(args)}`);
}
assertIssue(validators.validate("browser_screenshot", { allow_tab_switch: "false" }), "/allow_tab_switch", "type");
assertIssue(validators.validate("write_file", { path: "x", content: "y", expected_sha256: "secret-value" }), "/expected_sha256", "pattern");
const observedRef = { surface: "browser", snapshot_id: "cu_fixture01" };
const formField = { ref: "observed-1", action: "fill", value: "synthetic sample" };
const locateButton = { role: "button", name: "Advanced options", state: "enabled" };
const semanticObserveCases = [
  [true, { locate: { role: "textbox", name: "城市", wait_ms: 500 } }],
  [false, { locate: { wait_ms: 500 } }],
  [false, { locate: { name: "*", wait_ms: 15_001 } }],
  [true, { view: "full", include_values: true }],
  [true, { view: "compact", locate: locateButton }],
  [true, { view: "compact", locate: { ...locateButton, within_row: "May 2026" } }],
  [false, { view: "compact", locate: { ...locateButton, within_row: "" } }],
  [false, { locate: { ...locateButton, within_row: "x".repeat(161) } }],
  [false, { locate: { ...locateButton, within_row: "May 2026", role: "link" } }],
  [false, { locate: { ...locateButton, within_row: "May 2026", state: "unchecked" } }],
  [false, { locate: { within_row: "May 2026" } }],
  [false, { surface: "application", locate: { ...locateButton, within_row: "May 2026" } }],
  [false, { include_screenshot: true, locate: { ...locateButton, within_row: "May 2026" } }],
  [false, { include_values: true, locate: { ...locateButton, within_row: "May 2026" } }],
  [false, { all_frames: false, locate: { ...locateButton, within_row: "May 2026" } }],
  [false, { focus_query: "May", locate: { ...locateButton, within_row: "May 2026" } }],
  [true, { view: "changes", since_snapshot_id: observedRef.snapshot_id }],
  [false, { view: "changes" }],
  [false, { view: "changes", since_snapshot_id: "fixture0000" }],
  [false, { view: "changes", since_snapshot_id: observedRef.snapshot_id, locate: locateButton }],
  [false, { since_snapshot_id: observedRef.snapshot_id }],
  [false, { view: "compact", include_screenshot: true }],
  [false, { view: "compact", set_of_marks: true }],
  [false, { view: "compact", include_marks: true }],
  [false, { view: "changes", since_snapshot_id: observedRef.snapshot_id, include_values: true }],
];
for (const [valid, args] of semanticObserveCases)
  assert(validators.validate("computer_observe", { surface: "browser", ...args }).valid === valid, "semantic observation schema mismatch");
const continuationCases = [
  [true, { locate: locateButton }],
  [false, { locate: { ...locateButton, within_row: "May 2026" } }],
  [false, { locate: { ...locateButton, wait_ms: 500 } }],
  [false, { locate: { state: "visible" } }],
  [false, { locate: locateButton, url_changed: true }],
];
for (const [valid, expect] of continuationCases)
  assert(validators.validate("computer_act", {
    ...observedRef, action: "click", target: { ref: formField.ref }, expect,
  }).valid === valid, "semantic continuation schema mismatch");
assert(validators.validate("computer_act", { ...observedRef, action: "form", fields: [formField] }).valid);
assert(validators.validate("computer_act", { ...observedRef, action: "click", target: { ref: formField.ref } }).valid);
for (const args of [
  { ...observedRef, action: "form" },
  { ...observedRef, action: "form", fields: [{ ref: "observed-1", action: "fill" }] },
  { ...observedRef, action: "form", fields: [formField], post_screenshot: "always" },
  { ...observedRef, action: "form", fields: [{ ...formField, action: "submit" }] },
  { ...observedRef, action: "form", fields: [{ ...formField, action: "check" }] },
  { ...observedRef, action: "form", fields: [formField], key: "Enter" },
  { ...observedRef, action: "form", fields: [formField], surface: "application" },
  { ...observedRef, action: "click", fields: [formField] },
]) assert(!validators.validate("computer_act", args).valid, "form schema accepted unsupported mutation arguments");

const oversizedGitPath = "x".repeat(32769);
for (const name of ["git_status", "git_diff", "git_log", "git_show", "git_commit"]) {
  const args = name === "git_commit" ? { path: oversizedGitPath, message: "fix: bounded" } : { path: oversizedGitPath };
  assertIssue(validators.validate(name, args), "/path", "maxLength");
}
assertIssue(validators.validate("git_show", { revision: "r".repeat(257) }), "/revision", "maxLength");
const sensitive = validators.validate("write_file", { path: "x", content: "private-content", unexpected: "secret-value" });
assert(!JSON.stringify(sensitive).includes("private-content") && !JSON.stringify(sensitive).includes("secret-value"),
  "validation issues exposed argument values");

const largeUnboundedContent = "x".repeat(8 * 1024 * 1024);
assert(validators.validate("write_file", { path: "x", content: largeUnboundedContent }).valid,
  "large schema-unbounded content was rejected or could not be validated within bounded memory");

const budgeted = compileToolArgumentValidators([{
  name: "budgeted",
  inputSchema: {
    type: "object", additionalProperties: false,
    properties: { values: { type: "array", items: { type: "string" } } },
  },
}], { maximumValidationSteps: 3 });
assertIssue(budgeted.validate("budgeted", { values: ["a", "b", "c", "d"] }), "", "validationBudget");
const objectBudgeted = compileToolArgumentValidators([{
  name: "object_budgeted",
  inputSchema: { type: "object" },
}], { maximumValidationSteps: 4 });
assertIssue(objectBudgeted.validate("object_budgeted", { a: 1, b: 2, c: 3, d: 4 }), "", "validationBudget");

let validationError;
try { validators.assert("list_dir", { path: ".", unexpected: true }); }
catch (error) { validationError = error; }
assert(validationError instanceof ToolArgumentValidationError && validationError.code === "invalid_request"
  && validationError.details.validation_issues[0].instancePath === "/unexpected",
"assert did not return a typed, bounded validation error");

const advanced = compileToolArgumentValidators([{
  name: "advanced",
  inputSchema: {
    $schema: JSON_SCHEMA_2020_12,
    type: "object",
    additionalProperties: false,
    properties: {
      mode: { enum: ["read", "write"] },
      count: { type: "integer", minimum: 1, maximum: 4 },
      labels: { type: "array", minItems: 1, maxItems: 2, items: { type: "string", minLength: 1, maxLength: 2 } },
      choice: { oneOf: [{ type: "string", pattern: "^x" }, { type: "integer" }] },
    },
    required: ["mode", "choice"],
    if: { properties: { mode: { const: "write" } }, required: ["mode"] },
    then: { required: ["count"] },
  },
}]);
assert(advanced.validate("advanced", { mode: "read", choice: "x1" }).valid, "composition-valid input was rejected");
assertIssue(advanced.validate("advanced", { mode: "write", choice: 2 }), "", "required");
assertIssue(advanced.validate("advanced", { mode: "read", choice: false }), "/choice", "oneOf");
assertIssue(advanced.validate("advanced", { mode: "read", choice: "x", labels: ["ok", "太长了"] }), "/labels/1", "maxLength");
assertIssue(advanced.validate("advanced", { mode: "read", choice: "x", labels: [] }), "/labels", "minItems");
assertIssue(advanced.validate("advanced", { mode: "read", choice: "x", labels: ["a", "b", "c"] }), "/labels", "maxItems");
assertIssue(advanced.validate("advanced", { mode: "read", choice: "x", count: 0 }), "/count", "minimum");
assertIssue(advanced.validate("advanced", { mode: "read", choice: "x", count: 5 }), "/count", "maximum");

const exhaustive = compileToolArgumentValidators([{
  name: "exhaustive",
  inputSchema: {
    type: "object", minProperties: 2, maxProperties: 4, required: ["name", "number"],
    properties: {
      name: { type: "string", minLength: 2, maxLength: 3, pattern: "^a" },
      number: { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 10, multipleOf: 0.5 },
      value: {
        allOf: [{ type: "number" }, { minimum: 0 }],
        anyOf: [{ const: 2 }, { const: 4 }],
        oneOf: [{ multipleOf: 2 }, { multipleOf: 3 }],
        not: { const: 6 },
        if: { minimum: 3 }, then: { maximum: 4 }, else: { maximum: 2 },
      },
      flag: true,
      forbidden: false,
      exact: { const: { nested: [1, 2] } },
      variant: { type: ["null", "boolean"] },
    },
    additionalProperties: { type: "boolean" },
  },
}]);
assert(exhaustive.has("exhaustive") && !exhaustive.has("missing"), "validator name lookup drifted");
assert(exhaustive.validate("exhaustive", { name: "ab", number: 1.5, value: 2 }).valid, "exhaustive valid input was rejected");
assertIssue(exhaustive.validate("exhaustive", { name: "a", number: 1 }), "/name", "minLength");
assertIssue(exhaustive.validate("exhaustive", { name: "abcd", number: 1 }), "/name", "maxLength");
assertIssue(exhaustive.validate("exhaustive", { name: "zz", number: 1 }), "/name", "pattern");
assertIssue(exhaustive.validate("exhaustive", { name: "ab", number: 0 }), "/number", "exclusiveMinimum");
assertIssue(exhaustive.validate("exhaustive", { name: "ab", number: 10 }), "/number", "exclusiveMaximum");
assertIssue(exhaustive.validate("exhaustive", { name: "ab", number: 1.2 }), "/number", "multipleOf");
assertIssue(exhaustive.validate("exhaustive", { name: "ab", number: 1, value: -1 }), "/value", "minimum");
assertIssue(exhaustive.validate("exhaustive", { name: "ab", number: 1, value: 5 }), "/value", "anyOf");
assertIssue(exhaustive.validate("exhaustive", { name: "ab", number: 1, value: 6 }), "/value", "oneOf");
assertIssue(exhaustive.validate("exhaustive", { name: "ab", number: 1, value: 6 }), "/value", "not");
assertIssue(exhaustive.validate("exhaustive", { name: "ab", number: 1, value: 8 }), "/value", "maximum");
assertIssue(exhaustive.validate("exhaustive", { name: "ab", number: 1, forbidden: "x" }), "/forbidden", "falseSchema");
assertIssue(exhaustive.validate("exhaustive", { name: "ab", number: 1, exact: { nested: [1, 3] } }), "/exact", "const");
assertIssue(exhaustive.validate("exhaustive", { name: "ab", number: 1, custom: "no" }), "/custom", "type");
assertIssue(exhaustive.validate("exhaustive", { name: "ab" }), "", "required");
assertIssue(exhaustive.validate("exhaustive", { name: "ab", number: 1, flag: true, variant: null, custom: true }), "", "maxProperties");
assertIssue(exhaustive.validate("exhaustive", { name: "ab", number: Number.POSITIVE_INFINITY }), "/number", "type");

const edgeCases = compileToolArgumentValidators([{
  name: "edge",
  inputSchema: {
    type: "object",
    properties: {
      intVal: { type: "integer" },
      zeroConst: { const: 0 },
      zeroEnum: { enum: [0] },
      list: { type: "array", items: { type: "integer" } },
    },
  },
}], { maximumIssues: 2 });
assertIssue(edgeCases.validate("edge", { intVal: Number.MAX_SAFE_INTEGER + 1 }), "/intVal", "type");
assert(edgeCases.validate("edge", { zeroConst: -0, zeroEnum: -0 }).valid, "-0 failed JSON Schema equality with 0");
const cappedIssues = edgeCases.validate("edge", { list: ["a", "b", "c", "d", "e"] });
assert(cappedIssues.issues.length === 2, "maximumIssues cap did not bound array issues");

expectSchemaFailure({ type: "object", $schema: "http://json-schema.org/draft-07/schema#" }, "unsupported JSON Schema dialect");
expectSchemaFailure({ type: "object", $ref: "https://example.com/schema.json" }, "unsupported JSON Schema keyword: $ref");
expectSchemaFailure({ type: "object", pattern: "[" }, "valid ECMAScript regular expression");
expectSchemaFailure({ type: "object", mysteryKeyword: true }, "unsupported JSON Schema keyword");
expectSchemaFailure({ type: "object", required: ["x", "x"] }, "required contains duplicates");
expectSchemaFailure({ type: "object", enum: [1, 1] }, "enum contains duplicate values");
expectSchemaFailure({ type: "object", multipleOf: 0 }, "multipleOf must be greater than zero");
expectSchemaFailure({ type: [] }, "type is invalid");
expectSchemaFailure({ type: ["object", "object"] }, "type contains duplicates");
expectSchemaFailure({ type: "object", minItems: -1 }, "must be a non-negative integer");
expectSchemaFailure({ type: "object", minimum: Number.POSITIVE_INFINITY }, "must be a finite number");
expectSchemaFailure({ type: "object", anyOf: [] }, "must be a non-empty array");
expectSchemaFailure({ type: "object", properties: { nested: { type: "object", properties: { leaf: { type: "string" } } } } }, "maximum schema depth", { maximumDepth: 1 });
expectSchemaFailure({ type: "object", properties: { a: { type: "string" }, b: { type: "string" } } }, "maximum schema node count", { maximumNodes: 2 });

console.log("tool argument validation test ok");

function expectSchemaFailure(inputSchema, message, options) {
  let error;
  try { compileToolArgumentValidators([{ name: "invalid", inputSchema }], options); }
  catch (caught) { error = caught; }
  assert(error instanceof ToolSchemaContractError && error.message.includes(message), `expected schema failure containing: ${message}`);
}

function assertIssue(result, instancePath, keyword) {
  assert(result.known && !result.valid, `expected invalid result for ${instancePath} ${keyword}`);
  assert(result.issues.some((issue) => issue.instancePath === instancePath && issue.keyword === keyword),
    `missing validation issue ${instancePath} ${keyword}: ${JSON.stringify(result.issues)}`);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
