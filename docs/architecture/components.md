# Component reference

> Generated from repository source layout. Do not edit manually; run `npm run components-doc:generate`.

See [Architecture](../ARCHITECTURE.md) for trust boundaries, request lifecycle, and module DAG rules enforced by `tests/architecture/module-boundaries.mjs`.

## Summary

| Area | Files | Source location |
|---|---:|---|
| Local daemon domains | 182 | `src/local/` |
| Cloudflare Worker domains | 61 | `src/worker/` |
| Shared contracts and protocol | 33 | `src/shared/` |
| Packaged Chromium extension | 16 | `browser-extension/` |
| CLI entrypoints | 1 | `bin/` |

## Shared contracts (`src/shared/`)

| Module | Lines | `@ts-check` | Exports |
|---|---:|---:|---:|
| `src/shared/access-contract.json` | 39 | no | 0 |
| `src/shared/activation-recovery.mjs` | 49 | yes | 3 |
| `src/shared/admin-auth.mjs` | 37 | yes | 3 |
| `src/shared/authority-revocation.mjs` | 44 | yes | 2 |
| `src/shared/daemon-auth.mjs` | 80 | yes | 9 |
| `src/shared/device-session-auth.mjs` | 59 | yes | 4 |
| `src/shared/error-guidance.mjs` | 62 | yes | 2 |
| `src/shared/foreground-timeout.mjs` | 80 | yes | 9 |
| `src/shared/help-resources-content.json` | 6 | no | 0 |
| `src/shared/help-resources.mjs` | 67 | yes | 4 |
| `src/shared/log-redaction.mjs` | 92 | yes | 2 |
| `src/shared/mcp-protocol.mjs` | 392 | yes | 24 |
| `src/shared/mcp-task-contract.mjs` | 141 | yes | 19 |
| `src/shared/numbers.mjs` | 48 | yes | 4 |
| `src/shared/path-containment.mjs` | 18 | yes | 2 |
| `src/shared/policy-contract.json` | 77 | no | 0 |
| `src/shared/progress-reporter.mjs` | 63 | yes | 3 |
| `src/shared/project-overview-projection.mjs` | 106 | yes | 2 |
| `src/shared/prompt-projection.mjs` | 123 | yes | 5 |
| `src/shared/published-package.mjs` | 35 | yes | 3 |
| `src/shared/records.mjs` | 40 | yes | 4 |
| `src/shared/relay-contract.json` | 50 | no | 0 |
| `src/shared/result-projection.json` | 4 | no | 0 |
| `src/shared/result-projection.mjs` | 61 | yes | 3 |
| `src/shared/sensitive-value-patterns.mjs` | 23 | yes | 1 |
| `src/shared/server-metadata.json` | 17 | no | 0 |
| `src/shared/tool-argument-validation.mjs` | 424 | yes | 4 |
| `src/shared/tool-call-capacity.mjs` | 68 | yes | 4 |
| `src/shared/tool-catalog.json` | 6404 | no | 0 |
| `src/shared/tool-groups.mjs` | 169 | yes | 5 |
| `src/shared/tool-security-contract.json` | 225 | no | 0 |
| `src/shared/tool-security.mjs` | 30 | yes | 1 |
| `src/shared/trusted-origin.mjs` | 22 | yes | 1 |

## Local runtime domains (`src/local/`)

### `src/local/agent/` (6 files)

Project AGENTS/skill/command discovery, capability ranking, routing, symbol outlines, and bounded context projections.

| Module | Lines | `@ts-check` | Exports |
|---|---:|---:|---:|
| `src/local/agent/agent-context.mjs` | 577 | no | 2 |
| `src/local/agent/agent-contract.mjs` | 483 | yes | 24 |
| `src/local/agent/agent-memory.mjs` | 115 | yes | 2 |
| `src/local/agent/agent-skill-discovery.mjs` | 284 | yes | 6 |
| `src/local/agent/default-instructions.mjs` | 258 | no | 2 |
| `src/local/agent/symbol-outline.mjs` | 591 | yes | 5 |

### `src/local/automation/` (30 files)

Loopback browser broker, pairing, extension protocol/operations, desktop AppKit/JXA automation, and Computer Use snapshots.

| Module | Lines | `@ts-check` | Exports |
|---|---:|---:|---:|
| `src/local/automation/app-automation.mjs` | 798 | no | 2 |
| `src/local/automation/app-macos-jxa.mjs` | 506 | yes | 4 |
| `src/local/automation/app-support.mjs` | 354 | no | 52 |
| `src/local/automation/browser-bridge.mjs` | 522 | no | 1 |
| `src/local/automation/browser-broker-routes.mjs` | 282 | no | 2 |
| `src/local/automation/browser-broker.mjs` | 443 | no | 22 |
| `src/local/automation/browser-commands.mjs` | 374 | no | 31 |
| `src/local/automation/browser-computer-row.mjs` | 120 | no | 2 |
| `src/local/automation/browser-extension-protocol.mjs` | 305 | yes | 22 |
| `src/local/automation/browser-observation.mjs` | 209 | no | 3 |
| `src/local/automation/browser-operation-service.mjs` | 538 | no | 1 |
| `src/local/automation/browser-pairing.mjs` | 188 | no | 6 |
| `src/local/automation/computer-use-capture.mjs` | 319 | no | 1 |
| `src/local/automation/computer-use-compact.mjs` | 281 | no | 3 |
| `src/local/automation/computer-use-contracts.mjs` | 528 | yes | 40 |
| `src/local/automation/computer-use-diff.mjs` | 496 | no | 10 |
| `src/local/automation/computer-use-dispatch.mjs` | 500 | no | 8 |
| `src/local/automation/computer-use-form.mjs` | 297 | no | 1 |
| `src/local/automation/computer-use-geometry.mjs` | 543 | no | 34 |
| `src/local/automation/computer-use-locator.mjs` | 262 | no | 10 |
| `src/local/automation/computer-use-marks.mjs` | 191 | yes | 2 |
| `src/local/automation/computer-use-observation.mjs` | 321 | no | 7 |
| `src/local/automation/computer-use-policies.mjs` | 444 | no | 22 |
| `src/local/automation/computer-use-result-budget.mjs` | 144 | no | 7 |
| `src/local/automation/computer-use-row.mjs` | 245 | no | 2 |
| `src/local/automation/computer-use-verification.mjs` | 587 | no | 22 |
| `src/local/automation/computer-use-verify.mjs` | 233 | no | 4 |
| `src/local/automation/computer-use-wait-target.mjs` | 163 | no | 2 |
| `src/local/automation/computer-use.mjs` | 443 | no | 1 |
| `src/local/automation/macos-background-input.mjs` | 487 | no | 2 |

### `src/local/cli/` (15 files)

Top-level CLI command dispatch, argument parsing, verify/pair admin actions, idle-sleep control, and account management.

| Module | Lines | `@ts-check` | Exports |
|---|---:|---:|---:|
| `src/local/cli/cli-account.mjs` | 155 | no | 4 |
| `src/local/cli/cli-activate.mjs` | 565 | no | 10 |
| `src/local/cli/cli-admin.mjs` | 581 | no | 7 |
| `src/local/cli/cli-idle-sleep.mjs` | 17 | yes | 1 |
| `src/local/cli/cli.mjs` | 883 | no | 17 |
| `src/local/cli/state-inventory.mjs` | 170 | no | 4 |
| `src/local/cli/stdio.mjs` | 473 | no | 3 |
| `src/local/cli/usage-analysis.mjs` | 241 | no | 2 |
| `src/local/cli/usage-chart.mjs` | 238 | no | 4 |
| `src/local/cli/usage-dashboard.mjs` | 255 | no | 3 |
| `src/local/cli/usage-overview.mjs` | 131 | no | 1 |
| `src/local/cli/usage-report.mjs` | 114 | no | 3 |
| `src/local/cli/usage-style.mjs` | 201 | no | 1 |
| `src/local/cli/usage-table.mjs` | 75 | no | 1 |
| `src/local/cli/workspace-profile-migration.mjs` | 606 | yes | 7 |

### `src/local/core/` (15 files)

Policy evaluation, operation risk/reversibility, errors, timing, exclusive files, filesystem identity, and logging primitives.

| Module | Lines | `@ts-check` | Exports |
|---|---:|---:|---:|
| `src/local/core/authority.mjs` | 469 | yes | 16 |
| `src/local/core/errors.mjs` | 248 | yes | 5 |
| `src/local/core/exclusive-file.mjs` | 585 | no | 19 |
| `src/local/core/filesystem-identity.mjs` | 187 | yes | 10 |
| `src/local/core/idle-sleep-assertions.mjs` | 374 | no | 10 |
| `src/local/core/log-home-paths.mjs` | 35 | yes | 1 |
| `src/local/core/log.mjs` | 174 | no | 5 |
| `src/local/core/operation-risk.mjs` | 494 | no | 7 |
| `src/local/core/patch.mjs` | 360 | no | 4 |
| `src/local/core/policy.mjs` | 309 | yes | 25 |
| `src/local/core/runtime-node.mjs` | 144 | no | 4 |
| `src/local/core/secure-file.mjs` | 182 | no | 11 |
| `src/local/core/timing.mjs` | 54 | yes | 6 |
| `src/local/core/tool-result.mjs` | 56 | yes | 2 |
| `src/local/core/trusted-executable.mjs` | 86 | no | 4 |

### `src/local/deploy/` (15 files)

Hardened npm wrapper, Cloudflare project/Worker deployment, platform autostart services, and platform shell helpers.

| Module | Lines | `@ts-check` | Exports |
|---|---:|---:|---:|
| `src/local/deploy/cf-network-integrity.mjs` | 125 | no | 7 |
| `src/local/deploy/cf-project.mjs` | 167 | no | 6 |
| `src/local/deploy/cloudflare-cli.mjs` | 73 | no | 4 |
| `src/local/deploy/hardened-npm.mjs` | 528 | no | 16 |
| `src/local/deploy/npm.mjs` | 92 | no | 3 |
| `src/local/deploy/service-contracts.mjs` | 101 | yes | 4 |
| `src/local/deploy/service-handoff.mjs` | 108 | no | 4 |
| `src/local/deploy/service-owner.mjs` | 164 | yes | 0 |
| `src/local/deploy/service-platforms.mjs` | 272 | no | 13 |
| `src/local/deploy/service-runtime.mjs` | 152 | yes | 6 |
| `src/local/deploy/service-support.mjs` | 343 | no | 15 |
| `src/local/deploy/service.mjs` | 754 | no | 22 |
| `src/local/deploy/windows-service-convergence.mjs` | 45 | yes | 4 |
| `src/local/deploy/worker-deployment.mjs` | 317 | no | 5 |
| `src/local/deploy/wrangler-toolchain.mjs` | 429 | no | 9 |

### `src/local/files/` (7 files)

Canonical workspace path containment, file search, bounded reads/writes, transactional patches, and workspace checkpoints.

| Module | Lines | `@ts-check` | Exports |
|---|---:|---:|---:|
| `src/local/files/project-metadata.mjs` | 68 | yes | 4 |
| `src/local/files/project.mjs` | 194 | no | 6 |
| `src/local/files/workspace-file-service.mjs` | 627 | no | 9 |
| `src/local/files/workspace-paths.mjs` | 103 | yes | 8 |
| `src/local/files/workspace-read-window.mjs` | 140 | yes | 2 |
| `src/local/files/workspace-search.mjs` | 272 | yes | 3 |
| `src/local/files/workspace-transaction.mjs` | 252 | yes | 11 |

### `src/local/git/` (4 files)

Structured Git status/diff/log/show inspection, plumbing, and staged commits.

| Module | Lines | `@ts-check` | Exports |
|---|---:|---:|---:|
| `src/local/git/git-content.mjs` | 77 | no | 3 |
| `src/local/git/git-contracts.mjs` | 117 | yes | 5 |
| `src/local/git/git-safety.mjs` | 262 | no | 4 |
| `src/local/git/git-service.mjs` | 205 | no | 2 |

### `src/local/jobs/` (21 files)

Detached managed-job plans, dependency waits, lock/directory persistence, resource/worktree isolation, runners, and retention.

| Module | Lines | `@ts-check` | Exports |
|---|---:|---:|---:|
| `src/local/jobs/capacity-maintenance.mjs` | 39 | yes | 2 |
| `src/local/jobs/capacity.mjs` | 57 | yes | 9 |
| `src/local/jobs/dependencies.mjs` | 236 | yes | 12 |
| `src/local/jobs/directory.mjs` | 487 | no | 26 |
| `src/local/jobs/execution.mjs` | 304 | no | 13 |
| `src/local/jobs/listing.mjs` | 90 | yes | 4 |
| `src/local/jobs/manager.mjs` | 648 | no | 7 |
| `src/local/jobs/plan-compatibility.mjs` | 37 | no | 3 |
| `src/local/jobs/plan.mjs` | 331 | no | 7 |
| `src/local/jobs/projection.mjs` | 287 | yes | 13 |
| `src/local/jobs/redaction.mjs` | 309 | no | 13 |
| `src/local/jobs/retention.mjs` | 228 | no | 9 |
| `src/local/jobs/runner-claim.mjs` | 147 | no | 7 |
| `src/local/jobs/runner-inputs.mjs` | 123 | no | 2 |
| `src/local/jobs/runner-lifecycle.mjs` | 148 | no | 5 |
| `src/local/jobs/runner-worktree.mjs` | 94 | no | 4 |
| `src/local/jobs/runner.mjs` | 586 | no | 0 |
| `src/local/jobs/step-outcome.mjs` | 89 | no | 6 |
| `src/local/jobs/terminal-base.mjs` | 236 | no | 21 |
| `src/local/jobs/terminal-evidence.mjs` | 106 | yes | 5 |
| `src/local/jobs/transient-recovery-capacity.mjs` | 143 | no | 3 |

### `src/local/process/` (26 files)

Argv execution contracts, settlement classification, tree signals/supervision, interactive sessions, and resource admission.

| Module | Lines | `@ts-check` | Exports |
|---|---:|---:|---:|
| `src/local/process/bounded-output.mjs` | 115 | yes | 2 |
| `src/local/process/execution-limits.mjs` | 62 | yes | 13 |
| `src/local/process/execution.mjs` | 384 | no | 10 |
| `src/local/process/identity.mjs` | 345 | no | 18 |
| `src/local/process/process-sessions.mjs` | 323 | no | 1 |
| `src/local/process/resource-admission-policy.mjs` | 220 | no | 10 |
| `src/local/process/resource-admission.mjs` | 509 | no | 5 |
| `src/local/process/resource-build-concurrency.mjs` | 278 | no | 10 |
| `src/local/process/resource-command-profile.mjs` | 477 | no | 30 |
| `src/local/process/resource-host-window.mjs` | 33 | yes | 2 |
| `src/local/process/resource-host.mjs` | 292 | no | 10 |
| `src/local/process/resource-lang-concurrency.mjs` | 237 | no | 6 |
| `src/local/process/resource-leases.mjs` | 332 | no | 17 |
| `src/local/process/resource-light-command.mjs` | 30 | yes | 2 |
| `src/local/process/resource-metrics.mjs` | 141 | yes | 9 |
| `src/local/process/resource-process-admission.mjs` | 60 | no | 4 |
| `src/local/process/resource-release-control.mjs` | 108 | no | 4 |
| `src/local/process/resource-waiters.mjs` | 463 | no | 19 |
| `src/local/process/resource-xcode.mjs` | 39 | yes | 2 |
| `src/local/process/session-helpers.mjs` | 223 | no | 9 |
| `src/local/process/settlement.mjs` | 496 | yes | 21 |
| `src/local/process/shell-exec.mjs` | 164 | no | 4 |
| `src/local/process/tracker.mjs` | 194 | no | 1 |
| `src/local/process/tree-facade.mjs` | 16 | yes | 9 |
| `src/local/process/tree-snapshot.mjs` | 136 | yes | 6 |
| `src/local/process/tree.mjs` | 138 | no | 5 |

### `src/local/runtime/` (18 files)

LocalRuntime orchestrator, tool-executor pipeline, loop/taint detection, observability metrics, diagnostics, and SHA-256 audit log.

| Module | Lines | `@ts-check` | Exports |
|---|---:|---:|---:|
| `src/local/runtime/call-helpers.mjs` | 361 | no | 24 |
| `src/local/runtime/call-registry.mjs` | 524 | yes | 7 |
| `src/local/runtime/full-access-probe.mjs` | 240 | no | 1 |
| `src/local/runtime/observability.mjs` | 267 | yes | 17 |
| `src/local/runtime/resource-operations.mjs` | 80 | no | 1 |
| `src/local/runtime/runtime-activation.mjs` | 686 | no | 2 |
| `src/local/runtime/runtime-diagnostics.mjs` | 488 | no | 15 |
| `src/local/runtime/runtime-projections.mjs` | 364 | yes | 16 |
| `src/local/runtime/runtime-relay-drain.mjs` | 53 | no | 2 |
| `src/local/runtime/runtime-relay.mjs` | 331 | no | 8 |
| `src/local/runtime/runtime-services.mjs` | 307 | no | 5 |
| `src/local/runtime/runtime.mjs` | 696 | no | 5 |
| `src/local/runtime/security-audit-log.mjs` | 389 | no | 4 |
| `src/local/runtime/security-audit-store.mjs` | 466 | no | 16 |
| `src/local/runtime/tool-executor.mjs` | 518 | no | 5 |
| `src/local/runtime/usage-ccusage.mjs` | 177 | yes | 2 |
| `src/local/runtime/usage-model.mjs` | 378 | yes | 1 |
| `src/local/runtime/usage-providers.mjs` | 253 | yes | 6 |

### `src/local/state/` (12 files)

Workspace state persistence, multi-account access control, device-root identity, locking, and OAuth/Worker secret storage.

| Module | Lines | `@ts-check` | Exports |
|---|---:|---:|---:|
| `src/local/state/account-admin.mjs` | 313 | no | 14 |
| `src/local/state/device-identity.mjs` | 227 | no | 13 |
| `src/local/state/device-root-provider.mjs` | 75 | no | 5 |
| `src/local/state/macos-trust-broker.mjs` | 417 | no | 8 |
| `src/local/state/ssh-key.mjs` | 310 | no | 3 |
| `src/local/state/state-locks-meta.mjs` | 27 | yes | 1 |
| `src/local/state/state-locks.mjs` | 437 | no | 15 |
| `src/local/state/state-secrets.mjs` | 136 | no | 4 |
| `src/local/state/state-storage.mjs` | 481 | no | 31 |
| `src/local/state/state.mjs` | 192 | no | 34 |
| `src/local/state/worker-identity-contract.mjs` | 19 | yes | 3 |
| `src/local/state/worker-secret-file.mjs` | 163 | no | 2 |

### `src/local/transport/` (13 files)

WebSocket relay connection lifecycle, liveness/heartbeat monitoring, HTTP fallback, call recovery, proxy selection, and stdio transport.

| Module | Lines | `@ts-check` | Exports |
|---|---:|---:|---:|
| `src/local/transport/daemon-http-relay-protocol.mjs` | 200 | no | 6 |
| `src/local/transport/daemon-http-relay.mjs` | 420 | no | 1 |
| `src/local/transport/daemon-process.mjs` | 322 | no | 4 |
| `src/local/transport/network-proxy.mjs` | 573 | no | 18 |
| `src/local/transport/relay-classification.mjs` | 347 | no | 28 |
| `src/local/transport/relay-connection.mjs` | 705 | no | 8 |
| `src/local/transport/relay-diagnostics.mjs` | 265 | no | 10 |
| `src/local/transport/relay-heartbeat.mjs` | 583 | no | 10 |
| `src/local/transport/relay-recovery.mjs` | 553 | yes | 15 |
| `src/local/transport/resilient-relay.mjs` | 400 | no | 1 |
| `src/local/transport/stdio-output.mjs` | 195 | no | 1 |
| `src/local/transport/stdio-task-projection.mjs` | 47 | yes | 2 |
| `src/local/transport/system-network-route.mjs` | 77 | yes | 3 |

## Cloudflare Worker domains (`src/worker/`)

### `src/worker/index.ts` (1 files)

Worker Durable Object entrypoint and bindings.

| Module | Lines | Exports |
|---|---:|---:|
| `src/worker/index.ts` | 514 | 1 |

### `src/worker/core/` (6 files)

Shared Worker HTTP framing, errors, policy evaluation, observability, WebSocket protocol, and timeout budgets.

| Module | Lines | Exports |
|---|---:|---:|
| `src/worker/core/errors.ts` | 136 | 9 |
| `src/worker/core/http.ts` | 391 | 35 |
| `src/worker/core/observability.ts` | 214 | 3 |
| `src/worker/core/policy.ts` | 83 | 4 |
| `src/worker/core/tool-timeout.ts` | 156 | 15 |
| `src/worker/core/websocket-protocol.ts` | 48 | 7 |

### `src/worker/daemon/` (13 files)

Connected daemon registry, pending-call lifecycle, channel readiness probing, ready waiters, and Worker-side continuity evidence.

| Module | Lines | Exports |
|---|---:|---:|
| `src/worker/daemon/auth.ts` | 181 | 7 |
| `src/worker/daemon/channel.ts` | 111 | 11 |
| `src/worker/daemon/continuity-evidence.ts` | 177 | 9 |
| `src/worker/daemon/http-channel.ts` | 241 | 4 |
| `src/worker/daemon/http-controller.ts` | 325 | 4 |
| `src/worker/daemon/liveness.ts` | 72 | 11 |
| `src/worker/daemon/pending-calls.ts` | 472 | 25 |
| `src/worker/daemon/ready-messages.ts` | 139 | 9 |
| `src/worker/daemon/ready-waiters.ts` | 210 | 17 |
| `src/worker/daemon/registry.ts` | 103 | 2 |
| `src/worker/daemon/relay-diagnostics.ts` | 348 | 4 |
| `src/worker/daemon/sockets.ts` | 142 | 2 |
| `src/worker/daemon/websocket-controller.ts` | 355 | 1 |

### `src/worker/mcp/` (21 files)

MCP HTTP contract, JSON-RPC framing, tool catalog projection, SSE response proxy, and Jobs UI Monitor integration.

| Module | Lines | Exports |
|---|---:|---:|
| `src/worker/mcp/access.ts` | 59 | 2 |
| `src/worker/mcp/controller.ts` | 339 | 3 |
| `src/worker/mcp/http-contract.ts` | 334 | 11 |
| `src/worker/mcp/http-request.ts` | 75 | 1 |
| `src/worker/mcp/job-monitor-store.ts` | 172 | 3 |
| `src/worker/mcp/job-monitor.ts` | 333 | 32 |
| `src/worker/mcp/jsonrpc.ts` | 83 | 10 |
| `src/worker/mcp/managed-job-contract.ts` | 68 | 5 |
| `src/worker/mcp/prompts.ts` | 43 | 2 |
| `src/worker/mcp/request-cancellation.ts` | 117 | 2 |
| `src/worker/mcp/response-proxy.ts` | 219 | 12 |
| `src/worker/mcp/response-stream.ts` | 127 | 3 |
| `src/worker/mcp/sse-frames.ts` | 93 | 5 |
| `src/worker/mcp/stale-schema.ts` | 128 | 1 |
| `src/worker/mcp/subscriptions.ts` | 244 | 8 |
| `src/worker/mcp/task-projection.ts` | 98 | 1 |
| `src/worker/mcp/task-store.ts` | 349 | 6 |
| `src/worker/mcp/tasks.ts` | 187 | 11 |
| `src/worker/mcp/tool-authority.ts` | 60 | 3 |
| `src/worker/mcp/tool-call-dispatch.ts` | 119 | 4 |
| `src/worker/mcp/tool-catalog.ts` | 300 | 11 |

### `src/worker/oauth/` (15 files)

OAuth 2.1/PKCE controller, client registration, DPoP proof verification, sharded token issuance, and account administration.

| Module | Lines | Exports |
|---|---:|---:|
| `src/worker/oauth/account-admin.ts` | 198 | 4 |
| `src/worker/oauth/authority-revocations.ts` | 203 | 9 |
| `src/worker/oauth/authority.ts` | 278 | 12 |
| `src/worker/oauth/authorization-page.ts` | 130 | 3 |
| `src/worker/oauth/client-admin.ts` | 49 | 1 |
| `src/worker/oauth/contracts.ts` | 99 | 28 |
| `src/worker/oauth/controller.ts` | 406 | 2 |
| `src/worker/oauth/device-session-verifier.ts` | 128 | 6 |
| `src/worker/oauth/dpop.ts` | 264 | 7 |
| `src/worker/oauth/legacy-pbkdf2.ts` | 134 | 1 |
| `src/worker/oauth/oauth-tokens.ts` | 303 | 4 |
| `src/worker/oauth/refresh-families.ts` | 323 | 9 |
| `src/worker/oauth/state.ts` | 561 | 39 |
| `src/worker/oauth/store-validation.ts` | 133 | 1 |
| `src/worker/oauth/token-issuance.ts` | 301 | 16 |

### `src/worker/room/` (5 files)

BridgeRoom Durable Object fetch/alarm routing, hosted managed-job orchestration, and server_info projections.

| Module | Lines | Exports |
|---|---:|---:|
| `src/worker/room/entry.ts` | 320 | 20 |
| `src/worker/room/hosted-tool.ts` | 70 | 1 |
| `src/worker/room/managed-job-hosted.ts` | 140 | 3 |
| `src/worker/room/runtime-alarm.ts` | 176 | 4 |
| `src/worker/room/server-info.ts` | 350 | 12 |

## Browser extension (`browser-extension/`)

| Module | Lines | Exports |
|---|---:|---:|
| `browser-extension/broker-auth.js` | 98 | 0 |
| `browser-extension/broker-liveness.js` | 35 | 0 |
| `browser-extension/browser-computer-actions.js` | 505 | 0 |
| `browser-extension/browser-computer-observation.js` | 432 | 0 |
| `browser-extension/browser-error-boundary.js` | 116 | 0 |
| `browser-extension/browser-operation-contract.js` | 109 | 0 |
| `browser-extension/browser-operations.js` | 1109 | 0 |
| `browser-extension/devtools-input.js` | 319 | 0 |
| `browser-extension/devtools-observation.js` | 688 | 0 |
| `browser-extension/devtools-session.js` | 63 | 0 |
| `browser-extension/manifest.json` | 34 | 0 |
| `browser-extension/page-automation.js` | 1387 | 0 |
| `browser-extension/page-row.js` | 194 | 0 |
| `browser-extension/pairing-bootstrap.js` | 41 | 0 |
| `browser-extension/pairing.js` | 69 | 0 |
| `browser-extension/service-worker.js` | 367 | 0 |

## CLI entrypoints (`bin/`)

| Module | Lines | Exports |
|---|---:|---:|
| `bin/machine-mcp.mjs` | 21 | 0 |
