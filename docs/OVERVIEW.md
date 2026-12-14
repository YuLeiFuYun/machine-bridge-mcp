# System overview

Machine Bridge is one local authority surface with two MCP transports. The architecture is organized around four independent questions:

1. **Who may request an operation?** Remote OAuth account/client identity and role, or the local process identity that launched stdio.
2. **Which tools are exposed?** The shared tool catalog, policy profile, and account-role intersection.
3. **Is this remote effect inside the current authority?** The daemon ceiling, account role, trusted client, account version, refresh family, operation invariants, and object owner must all agree.
4. **What can an authorized tool actually do?** The local runtime, workspace/path rules, operating-system user authority, and platform security controls.

Transport authentication does not create an operating-system sandbox. The local daemon executes with the authority of its OS user.

## Components

```mermaid
flowchart LR
  HC[Hosted MCP client] -->|HTTPS + OAuth 2.1 / PKCE| W[Cloudflare Worker]
  W --> DO[Durable Object room]
  DO -->|root-certified ephemeral P-256 session| R[LocalRuntime]

  LC[Local MCP client] -->|stdio| S[stdio adapter]
  S --> R

  R --> PG[PolicyGate + account access]
  PG --> OA[OperationAuthorizer]
  OA --> TE[ToolExecutor]
  TE --> FS[Workspace file service]
  TE --> PS[Process services]
  TE --> MJ[Managed jobs]
  TE --> AC[Agent context]
  TE --> BA[Browser/app automation]

  BA --> BB[Loopback browser broker]
  BB --> EX[Packaged Chromium extension]

  R --> OS[Local OS user authority]
  MJ --> ST[Owner-only local state]
```

## Authority flow

### Remote transport

1. The Worker validates OAuth client, token, account state, role, resource binding, and the MCP request/version/media contract.
2. The Worker exposes a stable account-role discovery catalog, then independently intersects each execution with the current end-to-end-ready daemon capability ceiling.
3. The Durable Object relays a bounded tool envelope carrying account, account-version, OAuth-client, refresh-family, and role identity over the root-certified ephemeral daemon socket.
4. The local runtime revalidates account authorization, policy, call lifecycle, timeout, and cancellation.
5. The local authority gate permits work only inside the immutable role ceiling. Consequential effects are classified for hard enforcement and audit; they never create a temporary elevation path.
6. The selected local service executes with the daemon OS user's authority.

The Worker never receives ambient filesystem or process authority. It receives only explicit request/result messages.

### Local stdio transport

The MCP host launches the package as a subprocess. There is no remote OAuth layer. The selected local policy still controls catalog exposure and execution, while the OS process identity supplies the underlying filesystem and process authority.

## Shared contracts

The core protocol and policy single sources of truth are:

- `src/shared/tool-catalog.json` — tool names, schemas, policy requirements, and model-visible annotations;
- `src/shared/policy-contract.json` — canonical profiles and capability composition;
- `src/shared/server-metadata.json` — server identity and protocol metadata.

Additional bounded contracts are `access-contract.json` (roles and owner-only tools), `relay-contract.json` (relay timing and reconnect budgets), `result-projection.json` (result mirroring limits), and `tool-security-contract.json` (non-model-facing tool family/effect classification). The last one is intentionally separate from the model-visible catalog: security classification must not become prompt content.

Local and Worker code consume these contracts. Generated references and drift tests prevent documentation and implementation from silently diverging.

## Local runtime boundaries

`LocalRuntime` is an orchestrator, not a low-level implementation module. It composes:

- policy and account authorization;
- request-scoped effective authority, hard role ceilings, operation classification, and principal-bound object ownership;
- call registration, timeout, cancellation, and observability;
- workspace and path services;
- direct and shell process execution;
- Git operations;
- managed jobs and local resources;
- Agent context and capability resolution;
- application/browser automation and snapshot-bound Computer Use;
- remote relay adaptation.

Low-level responsibilities remain in focused modules. Architecture tests enforce an acyclic local import graph, domain/adapter direction, and module-size budgets. Behavior and fault-injection tests remain authoritative; source-shape checks are supplementary.

## State and lifecycle

Each canonical workspace has independent profile state, Worker identity, trusted clients, account/token state, audit-chain state, locks, service metadata, and managed jobs. State mutations use owner-only files where supported, bounded reads, atomic replacement, and process-identity-aware locks.

The relay distinguishes a root-certified ephemeral session, signed preflight, challenge authentication, readiness probing, and active service. A candidate daemon must prove possession of the certified session key and complete an end-to-end probe before replacing an incumbent. A transient socket loss detaches ordinary calls for the bounded same-daemon reconnect window; only explicit cancellation, timeout, reconnect-grace expiry, runtime shutdown, or a non-recoverable daemon replacement terminates their local process trees.

Managed jobs use a separate durable lifecycle. Their plans are integrity-bound, runners are process-identity checked, transitions are lock-protected, terminal plans are scrubbed, and recovery is bounded.

## Browser execution model

The local browser broker binds only to loopback and authenticates the packaged extension with local pairing state and a versioned capability handshake. Additional runtime processes may proxy through the machine-level broker rather than opening competing extension connections.

The extension controls the Chromium profile into which it is loaded. Machine Bridge does not launch, isolate, or prove the identity of that profile. Browser cookies, sessions, tabs, and page content therefore remain part of the local user's browser authority.

Computer Use is a higher-level state/verification layer over these existing browser and application backends, not a second automation engine. `computer_observe` publishes bounded process-local snapshot authority with semantic evidence and optional native image content; `computer_act` consumes the exact snapshot once, revalidates the target and returns post-state plus separate dispatch/effect settlement. A snapshot can authorize at most one mutation; staged form apply obtains fresh snapshots between individually verified actions. Snapshot-bound points never become caller-supplied raw CDP or unrestricted pixel APIs.

## Verification layers

The repository uses several complementary layers:

- unit and behavior tests for policy, parsing, state, lifecycle, and services;
- fault injection and property tests for security-sensitive boundaries;
- live stdio and Worker/OAuth/MCP integration tests;
- cross-platform service and installation tests;
- per-module critical coverage thresholds;
- architecture/import/line-budget checks;
- privacy, package, release-impact, interactive-candidate-acceptance, CodeQL, dependency, and Scorecard gates.

`npm run check:quick` is the shortest developer loop and `npm run check:fast` is a preflight. Only `npm run check` (alias `check:full`) on the frozen tree produces the matching verification receipt for candidate preparation. That receipt does not establish release acceptance.

## Canonical contract ownership

Use these sources when changing externally observable behavior. Other documents may explain, summarize, or link to the contract, but must not introduce a competing rule.

| Contract | Authoritative implementation and policy source | Normative operator/client documentation |
|---|---|---|
| MCP protocol and Tasks | `src/shared/mcp-protocol.mjs`, `src/shared/mcp-task-contract.mjs`, `src/shared/server-metadata.json` | [Client contract](CLIENTS.md) |
| Authorization and role ceilings | `src/shared/access-contract.json`, `src/shared/policy-contract.json`, `src/local/core/authority.mjs` | [Local authorization](LOCAL_AUTHORIZATION.md), generated [policy reference](POLICY_REFERENCE.md) |
| Managed-job lifecycle and recovery | `src/local/jobs/terminal-base.mjs`, `src/local/jobs/directory.mjs`, `src/local/jobs/projection.mjs`, and the job-runner/recovery modules | [Managed jobs](MANAGED_JOBS.md); [Operations](OPERATIONS.md) is the runbook, not a second lifecycle specification |
| Computer Use | `src/local/automation/computer-use-contracts.mjs`, `src/local/automation/computer-use.mjs`, and the observation/verification/capture modules | [Computer Use](COMPUTER_USE.md) |
| Release and migration gates | `package.json`, `scripts/`, and the release workflow definitions | repository `docs/RELEASING.md`; [Upgrading](UPGRADING.md) documents the supported migration path |

`MULTI_AGENT.md` and `COMPARATIVE_REVIEW.md` are explanatory/research material. Their examples and external references do not override the current protocol, authorization, recovery, or release contracts above.

## Read next

- [Computer Use](COMPUTER_USE.md) for snapshot identity, verified UI actions, visual grounding, and retry settlement
- [Threat model](THREAT_MODEL.md) for assets, attackers, non-goals, and residual risks
- [Security policy](../SECURITY.md) for reporting and supported security boundaries
- [Operations](OPERATIONS.md) for runtime diagnosis and recovery
- [Upgrading](UPGRADING.md) for the supported current migration path

Detailed architecture, engineering, and test-design documents are maintained in the source repository rather than the consumer package.
