# Changelog

## 3.0.0-beta.235 - 2026-12-14

- Run offline Computer Use Chromium tests serially, give sandboxed Linux startup a separate bounded deadline, and read synthetic report downloads through one bounded descriptor. Make usage-report script assertions match the case-insensitive HTML parser.

## 3.0.0-beta.234 - 2026-12-14

- Keep macOS window-list ownership in the JavaScript for Automation bridge. Calculator window-state reads no longer crash on macOS 27.3, and observations and actions still require matching process and window identity. Give slower native target rechecks more time within the caller’s existing action deadline.

## 3.0.0-beta.233 - 2026-12-14

- Reject late, incomplete or wrong-history snapshots rather than authorizing input. When final form verification cannot finish, only effects independently verified in the final state remain confirmed. Keep next-target constraints after dropping oversized media and restore Set-of-Marks output types.
- Recognize Chromium's cached pairing document URL only when it identifies the same active, cleaned loopback tab and matches the submitted bootstrap. The explicit confirmation, pinned extension and broker proof still apply.
- Keep usable records after malformed rows or pagination metadata; preserve precise source timestamps and distinguish a known subtotal from a complete total. Scope model rankings to the selected time range, preserve source intervals across daylight-saving transitions, correct coverage end dates, fit narrow layouts and load the reporting code only for usage commands.
- Require matching durable result evidence before treating an upstream job as successful, and use valid recorded timestamps with their full precision in Tasks. Keep file-edit near-match hints on one real, bounded candidate line.
- Bind GitHub decisions to real backlog pages, exact content digests and CI results received within the deadline. Do not accept malformed or skipped verification as successful.

- Bind Computer Use actions and target effects to the same observed window in every view, including the final macOS keyboard handoff. Start browser row lookup on a cold connection; wait read-only for actionable controls without weakening explicit dispatch. Keep snapshot-bound staged forms and next-control verification.
- Import explicit API and ccusage daily exports without merging separate Anthropic projects or summing overlapping teams. Preserve known subtotals across time grains, recover valid JSONL records, and add strict import exit status.
- Link bilingual offline usage filters, trend, model breakdown, and exact detail. Keep real observed periods distinct from display buckets and announce missing coverage rather than treating it as zero.
- Share local and relay file-read window logic, emit usable next-page arguments, and preserve actual stdio task update times.
- Require evidence that critical tests ran before writing a full-verification receipt. Bind the frozen source generation to the candidate manifest and include browser behavior in extension change checks.
- Reject contradictory managed-job dependency records without waiting through the transient read-recovery grace.

## 3.0.0-beta.227 - 2026-12-13

- Await stdio child closure before removing installed-smoke directories, including on Windows after forced shutdown. Keep the smoke failure visible if cleanup also fails.
- Make regular-file creation owner-only at open, independent of the process umask. Preserve existing descriptor, path identity and link checks.

## 3.0.0-beta.226 - 2026-12-13

- Separate business completion, cleanup, delivery and cancellation. Preserve per-step dispatch and cleanup evidence, reject unsupported retained plan versions, confirm prior child settlement before recovery cleanup, and check isolated worktree identity. Keep legacy V1 and terminal records readable.
- Align native Tasks, cancellation, cache hints and bounded response streams across the Worker and stdio. Keep Gemini's stateless 2025 endpoint separate. Preserve safe receipts on stdio output pressure, bound first relay readiness, and honor explicit state roots and stderr log format.
- Share patch work across files and hunks, correct numbered read windows, allocate output windows on demand, and propagate partial browser effects through the broker. Review multi-file changes as optimistic transactions, not cross-process compare-and-swap.
- Refresh the generated tool catalog and SDK projections with offline service samples, durable job evidence and effective policy routing. Tighten deterministic Agent Eval, simplify operator help and consolidate release instructions.
- Update both pinned dependency trees and Worker type seed. Bind consumer evidence to canonical package bytes, reuse same-run coverage producers and staged release artifacts, and clear the completed installation shutdown timer.

## 3.0.0-beta.225 - 2026-12-11

- Fix CLI entrypoint `MAX_TOOL_RESULT_BYTES` import, restore lint/typecheck/architecture cleanliness, bound `job_id` schemas/regexes (`^job_[A-Za-z0-9_-]{24,128}$`) and `activate_tool_groups` `maxItems`, and enforce `Number.isSafeInteger`, JSON Schema `-0 === +0` equality, and `maximumIssues` early termination in shared argument validation.
- Harden browser and desktop automation security: single-use `/pair` toolbar bootstrap handoff, `/pair-auth` `Origin` rejection (`403`), DOM-clobbering-safe form submission, open Shadow DOM hit-testing and text search, isolated `create()` extension module scope, strict Swift trust-broker CLI parsing and Secure Enclave Data Protection keychain queries, `withExtendedLifetime` + 0x0 window filtering in macOS background input, atomic digest sidecar publication and 30 s failure-probe cooldown, and `CFRelease` / truncation fixes in JXA inspection.
- Harden Worker and local runtime boundaries (`src/worker/core/` and runtime domains): per-network-source admission before stateful/global rate limits, `family_authorities` refresh-store compaction, DPoP JTI hashing and future-clock-skew separation, DO channel backpressure/takeover cleanup, non-owner `execMode: "off"` clamping, `account:version` taint/loop isolation, process/lock/symlink/SSH-key safety, and resilient stdio/HTTP-fallback/WS handover lifecycle.
- Expand Computer Use verification/result-budget/diff/marks edge-case handling, align architecture named-import and `AccountAccessGate` checks, add coverage gates for `computer-use-diff.mjs`, `computer-use-marks.mjs`, and `shell-exec.mjs`, and sync docs and component inventory.
- Update dependencies for security and maintenance (`ws` to `8.23.1`, `cross-spawn` override to `7.1.2`, `minimatch` override to `11.0.12`, `eslint` to `10.16.0`, and `fast-check` to `4.11.0`) while keeping the audited `cf` (`1.0.0-rc.2`) and `wrangler` (`4.166.0`) toolchain pin unchanged, update GitHub Actions workflows (`github/codeql-action` `v4.39.4`, `actions/dependency-review-action` `v5.0.1`, `ossf/scorecard-action` `v2.6.0`), and isolate the detached managed-job resource coordinator in `full-access-test.mjs`.

## 3.0.0-beta.223 - 2026-11-22

- Refactor `src/local/` and `src/worker/` into focused domain submodules (`src/local/{agent,automation,cli,core,deploy,files,git,jobs,process,runtime,state,transport}`, `src/worker/{daemon,mcp,oauth,room}`), expand `@ts-check` coverage, and split large automation/runtime/job modules into single-purpose units.
- Add `browser_network_log` (bounded 200-entry CDP ring buffer with credential/header redaction and 10 s command timeout), per-caller `tab_owner` / `owned_by_caller` tracking, `computer_observe` `include_marks` Set-of-Marks and `unlabeled_interactive_count` DOM telemetry, plus standalone `verify` and `pair` CLI commands.
- Add operation reversibility classification (`classifyReversibility`), cached privacy denylist loading (`loadPrivacyDenylistCached`), session taint advisories, 4-pattern `StuckLoopDetector` loop detection, bounded per-tool telemetry and `cost_warning`, `server_info` `schema_drift` / `authority_delta`, and detached `isolated_worktree` support for managed jobs.
- Deduplicate operator docs (`PROJECT_STANDARDS.md` merged into `ENGINEERING.md`, generated `docs/architecture/components.md`, externalized `docs/help/*.md` resources), sync architecture/coverage/budget guards, and remove redundant scripts and catalog boilerplate.

## 3.0.0-beta.221 - 2026-11-21

- Align `/mcp/gemini` `server_info` projection with the active Gemini endpoint (`mcp_url: .../mcp/gemini`), exclude unexposed MCP Apps job-monitor tools (`render_job_monitor`, `claim_job_monitor`, `read_job_monitor`) from Gemini `server_info` tool counts/lists, and strip `_meta.ui` from `read_job` in Gemini `tools/list` while preserving native `/mcp` behavior.

## Historical releases

Historical prerelease entries remain available from Git tags and repository history. From a source checkout, inspect the changelog of a prior revision with `git show <revision>:CHANGELOG.md`. This current file intentionally describes only the active candidate and the history location.
