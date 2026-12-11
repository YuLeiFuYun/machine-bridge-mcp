# Threat model

This document defines the security claims Machine Bridge is designed to make and the claims it explicitly does not make. It complements [SECURITY.md](../SECURITY.md) and [LOCAL_AUTHORIZATION.md](LOCAL_AUTHORIZATION.md). Detailed implementation architecture remains source-repository maintenance material.

## Scope

Machine Bridge combines:

- a public OAuth and MCP endpoint on a Cloudflare Worker;
- an authenticated relay to a high-authority local daemon;
- optional local stdio transport;
- filesystem, Git, process, browser, and application automation;
- persistent managed jobs and registered local resources;
- a browser extension operating in an existing user profile.

The local runtime executes as the current OS user. Application policies restrict Machine Bridge behavior, but they do not replace kernel, account, VM, container, browser-profile, or endpoint-security isolation.

## Assets

Protected assets include:

- workspace files and other files reachable by the local OS user;
- process execution authority, process sessions, retained output, and inherited environment values;
- the device root, root-certified ephemeral session keys, OAuth account password verifiers, authorization codes, access tokens, refresh-token families, DPoP bindings, and trusted-client records;
- Machine Bridge state, locks, service metadata, native broker files, audit-chain state, registered-resource metadata, and managed-job plans/output;
- browser pairing state, cookies, authenticated sessions, tabs, page content, form values, screenshots, and upload authority;
- Worker and Durable Object routing, nonce, account, client, token, and pending-call state;
- release candidate hashes, package contents, acceptance records, and source-release integrity;
- logs and diagnostics that could reveal paths, credentials, arguments, output, or user content.

## Trust boundaries

### Hosted client to Worker

The hosted MCP client, its prompts, tools, extensions, and retrieved content are not automatically trusted. The Worker validates:

- OAuth state, PKCE, redirect URI, resource binding, and request size;
- account status, account version, account role, trusted client binding, token expiry, and refresh-family state;
- DPoP proof method, target URL, timestamp, unique identifier, access-token hash, and key thumbprint when DPoP is used;
- MCP `2026-07-28` per-request protocol metadata, valid positive `Accept` quality values, actual `/mcp` Origin, header/body consistency for version/method/name/declared primitive parameters, request IDs, role-visible tool exposure, raw argument schemas, and response-stream cancellation. Removed initialization/session/replay requests receive bounded upgrade guidance and cannot dispatch tool work.
- The daemon HTTPS fallback is a transport failover surface, not an MCP endpoint or alternate authority. Each POST is authenticated by the same root-certified ephemeral P-256 device session as the daemon, and its signature binds the fixed route, Worker origin, server/version, a 30-second nonce/timestamp window, and exact body SHA-256. Nonces are one-time and bounded; request/response bodies, queue count/bytes, request frequency, and liveness are bounded independently. The Worker normally admits the fallback only when no verified-ready WSS exists. A signed same-instance takeover naming the exact incumbent connection generation may retire a zombie WSS after candidate preconditions pass; a stale generation or invalid candidate cannot evict it. The fallback preserves the same daemon-instance/pending-call ownership, and does not expose the fallback as ready until the daemon has acknowledged all probing controls and returned the sequenced `https_ready` proof. Bidirectional contiguous transport sequences reject gaps and suppress duplicate delivery before business side effects, so an HTTP response retry does not become a mutation retry.

A client registration is not authority. Authority begins only after successful account authorization binds the client to one account and role version.

Capability discovery is also an authorization boundary. Task routing and application/browser metadata are built from the effective account/daemon policy intersection, not from the daemon ceiling. Route scores and fallbacks are advisory and cannot manufacture authority; direct Bash remains available only when the effective policy already exposes it. A restricted account must not learn hidden local application inventory or receive names of unavailable execution tools through the resolver.

Mirrored MCP headers are an intermediary-routing boundary. The Worker compares every required native current header with the JSON-RPC body before authorization-dependent dispatch; a mismatch fails with `-32020` before the daemon can observe the call. The reserved mirror namespace is closed as well: an inapplicable `Mcp-Name` or a `Mcp-Param-*` header that is not declared by the selected tool schema is rejected rather than ignored. Tool schemas are compiled from a bounded JSON Schema 2020-12 subset at startup and runtime traversal charges every array item and own object property to a fixed work budget. Open request metadata/capability JSON also has a fixed structural-node/depth/key budget. Remote HTTP advertises `tools.listChanged=true`. A supported `toolsListChanged` subscription receives the correlated acknowledgement and an initial list-change notification, then retains only bounded authority-scoped in-memory stream state until cancellation, revocation, observable abort, or the advertised ten-second lease. A request with no supported notification filter is acknowledged with an empty subset and completed immediately. Default full stdio advertises `listChanged=false` and completes validated subscription requests immediately. Session-history-dependent tool exposure is rejected; capability resolution never mutates the policy-visible catalog. Unsupported dialects or keywords fail closed, external network `$ref` values are not dereferenced, and validation diagnostics omit argument values and unbounded caller identifiers.

Current response-stream cancellation deliberately crosses the OAuth boundary only through an unguessable internal stream capability. The public Worker strips caller-provided control headers before the service binding, the cancellation request contains no bearer token or DPoP proof, and the Durable Object consumes the capability before OAuth only to cancel a currently indexed call. Guessing remains bounded by 256-bit randomness; a compromised service binding or Worker runtime is already inside this trust boundary.

### Worker to local daemon

The Worker is a relay and authorization layer, not the source of local OS authority.

The daemon connection requires:

1. a root-signed ephemeral device-session certificate;
2. a signed, nonce-bound WebSocket preflight using that session key;
3. a fresh Worker challenge bound to the daemon instance;
4. version compatibility;
5. an end-to-end readiness probe delivered through the same result path as real calls.

A replacement candidate does not displace a healthy daemon until those checks complete.

Each remote tool call carries account ID, account version, OAuth client ID, refresh-family ID, and role. The local runtime recomputes effective authority and applies object ownership and operation classification before dispatch.

### MCP host to local stdio process

Stdio is a local-owner transport. It does not use remote OAuth accounts or the relay device root. The local MCP host can invoke every tool allowed by the selected local policy.

The host, model output, repository instructions, and retrieved content may be malicious or prompt-injected. A permissive local policy therefore grants meaningful local-user authority.

### Local runtime to operating system

The runtime relies on OS-user identity, filesystem permissions, process controls, macOS TCC/SIP, Windows ACLs, endpoint controls, and any VM/container boundary.

Arbitrary remote process execution and process-session controls are owner-only, and non-owner relayed sessions are clamped to `execMode: "off"` after policy intersection. A workspace sandbox cannot protect credentials inside the permitted workspace from arbitrary code or network export. Retained restricted-process sandbox probes remain defense in depth and must prove their negative boundary; they do not grant delegated OAuth execution authority. Owner execution is not sandboxed by Machine Bridge. Fixed implementation-owned Git operations are not caller-selected process authority: they use code-constructed argv, no shell, literal pathspecs, an isolated minimal environment, bounded deadlines/output, and ordinary cancellation/process tracking. Fixed UI launch/JXA/native-input helpers likewise use code-constructed argv rather than caller-selected script source. For those mutation-capable helpers a failure before process start remains definite; once process start is established, timeout, cancellation, process error, or lost settlement is non-retryable unknown evidence because the UI mutation may already have happened. Before a restricted principal reaches Git, filesystem-first discovery checks metadata roots and recursive alternate stores and rejects symbolic-link/special-file descendants in the metadata trees; repository configuration that can execute helpers, redirect external files, or enable lazy object fetching is rejected. This protects the authenticated principal boundary but is not a hostile same-UID filesystem transaction: another local process with the owner's OS authority can still race metadata after inspection.

### Local runtime to browser extension

The broker is loopback-only, but loopback is not treated as a per-user authentication boundary. The authoritative extension/runtime tokens stay in Machine Bridge owner-only state; the extension also retains its extension-token copy in Chromium `chrome.storage.local` so pairing survives browser restarts. That browser-profile copy is protected by the browser/OS-user boundary rather than Machine Bridge's owner-only state-file mode. These tokens serve only as HMAC keys: already-paired clients first prove possession of the role key with an init HMAC before the broker allocates challenge state, then verify a broker proof before WebSocket upgrade and present a five-second one-time role-bound proof. The fixed public pairing URL and HTTP document carry no credential. An explicit pair action first binds a one-shot OS-random loopback listener owned by the current process, then places a 30-second bootstrap only in that temporary URL fragment; the `document_start` content script strips it before page scripts, the broker rejects `/pair-auth` requests carrying a non-matching `Origin` header (`403`), and the broker must prove knowledge derived from the owner-only extension token before the extension accepts that token. Successful bootstrap exchanges and toolbar-icon bootstrap handoffs are consumed once. Extension origin, protocol/build version, capabilities, owner/client route, and handshake state are also validated. A same-OS-user malicious process remains outside the repository-only isolation guarantee, and process/URL UI visibility still relies on the operating system and browser boundary.

The extension still operates inside a real browser profile. It can reach tabs, authenticated sessions, and origins granted by browser permissions. Its manifest also holds the `debugger` extension permission, which is equivalent to full control of an attached tab: arbitrary CDP commands, httpOnly cookie reads, and page CSP/origin bypass. That boundary is the browser profile and the OS user, not the host-permission list, so a leaked extension token is a full-session compromise rather than a read-only one. Only the `owner` role may use browser-session control or export local data into it. Computer Use does not increase that role ceiling: its browser observations bind semantic refs, document/frame epochs, optional screenshot evidence, and private backend-node identity to one bounded snapshot, then consume that snapshot as one-shot mutation authority. Transport loss after a browser mutation is attempted is explicitly unknown and never safe replay evidence. Screenshot-bound point actions additionally require exact current screenshot/viewport/document evidence; callers cannot submit raw CDP methods, backend-node IDs, or coordinates that are not bound to the referenced snapshot.

### Package runtime to Cloudflare deployment

The deployment toolchain has local-owner code execution and Cloudflare upload authority. The published consumer dependency graph excludes cf, Wrangler, and Miniflare; a private owner-only toolchain retains exact registry-backed versions and lockfile bytes. [Engineering's toolchain integrity contract](https://github.com/YuLeiFuYun/machine-bridge-mcp/blob/main/docs/ENGINEERING.md#cloudflare-toolchain-integrity) defines the current guarantee: `cf-network-integrity.mjs` verifies the unchanged upstream bundle's exact identity, hash, contained path and file modes before execution. Unknown bytes or filesystem identity/mode violations stop execution. The former compatibility transformation has been removed; root dependency overrides do not replace code already embedded in the upstream bundle. Registry signatures, audits and the request-free connector/TLS regression are separate evidence, not proof that all bundled code is safe.

Unattended activation requires positive structured cf authentication before any live Worker/service mutation. CLI exit status alone, Wrangler login, malformed/truncated JSON, a truthy non-boolean value, or an explicitly invalid token cannot satisfy that gate. Account ambiguity is rejected. A bounded immutable source snapshot supplies both the deployment HMAC and the private build, and the generated manifest must retain the selected Worker name, the `BridgeRoom` SQLite export/self-binding, rate-limit identities, and explicit secret/plain-text/JSON binding preservation. Successful upload evidence is recorded before the subsequent health read; a transient health failure cannot authorize a duplicate upload. Local output checks cannot prove provider-side namespace continuity or successful live authentication, so candidate-bound deployed-edge canary and acceptance remain separate requirements.

### Local runtime to persistent state

State paths, roots, locks, plans, resources, native broker files, and service definitions are security-sensitive.

Machine Bridge uses bounded reads, canonical path resolution, owner-only modes where supported, atomic replacement, process-identity locks, schema validation, and explicit lifecycle transitions. Security/destructive inventory treats only `ENOENT` as absence, refuses symbolic-link profile/job roots before traversal, and treats malformed/wrong-type entries inside reserved `profiles/`, public `job_...`, or retired cleanup namespaces as blockers rather than disposable unknown files. Whole-directory managed-job and state-root deletion is generation-bound: the exact inspected directory is moved to a reserved quarantine namespace, the moved filesystem identity and domain safety evidence are revalidated, and only that generation may be recursively deleted; crash residue is reclaimed only when the encoded generation still matches. Generic path-based tools cannot target Machine Bridge control-plane roots, even under `owner/full`. An authorized owner shell remains equivalent to same-user code execution and is outside that path boundary.

### Device root to ephemeral session

The default root is portable owner-only P-256 material, including on macOS, and is therefore readable by a determined same-user process. A non-exportable Secure Enclave root is available only through an explicitly configured app-like broker with provisioning-profile-validated Keychain access, a strict Apple code signature, stable Team ID, canonical non-symlink path with no group/other write access, and a successful real key probe. Either root signs a bounded ephemeral session certificate at daemon startup. Ordinary WebSocket reconnect and account-administration requests use the in-memory session key. The portable provider may use its root to renew that session before expiry without stopping the runtime; Secure Enclave roots do not receive unattended renewal because signing may require user presence. Renewal failure remains fail closed, as described in [Operations](OPERATIONS.md#relay-interruption-messages).

The portable provider stores an exportable private JWK in owner-only state and therefore provides weaker theft resistance. `server_info` reports the provider and exportability.

Broker binding detects path, identifier, Team ID, signature, and capability drift. It does not protect against a malicious replacement signed by the same trusted Apple team and identifier. Production broker installations should therefore be root-owned or otherwise non-writable by the daemon user, with signing-key protection and update governance treated as external trust dependencies.

### Maintainer to release infrastructure

Repository checks reduce package drift and accidental release mistakes. Source hosting, npm ownership, Apple signing identities, protected environments, maintainer accounts, and independent review remain external trust dependencies.

The local signature binds the self-hosted broker bytes used by this installation. Public third-party binary distribution would be a separate trust model and is outside the current package workflow.

## Attacker models

Machine Bridge considers:

1. **A malicious or compromised hosted MCP client** attempting unauthorized tools, account switching, token theft/replay, OAuth redirect abuse, request duplication, cancellation races, or resource exhaustion.
2. **A malicious local MCP host or model output** attempting destructive operations, credential access, shell injection, persistence, or data export through an allowed local-owner policy.
3. **Malicious repository content** including instructions, package scripts, Git hooks/configuration, symlinks, generated metadata, or files designed to influence an agent or execution boundary.
4. **Malicious web or browser content** attempting prompt injection, deceptive selectors, sensitive-field disclosure, unsafe navigation, ambiguous input dispatch, or extension-protocol abuse.
5. **A local same-user process** attempting to read state, race locks, replace files, inspect memory, impersonate stale processes, or interfere with loopback services.
6. **A network attacker or misconfigured proxy** attempting interception, redirect manipulation, stale deployment evidence, connection truncation, replay, or ambiguous timeout outcomes.
7. **A compromised dependency or build input** attempting package substitution, install-script abuse, workflow mutation, release drift, or sensitive artifact inclusion.
8. **Operational faults** including abrupt termination, PID reuse, clock anomalies, partial writes, permission errors, Keychain failures, service-manager races, stale extension builds, and daemon replacement during active calls.

## Security objectives

The implementation aims to preserve these invariants:

- unknown, malformed, stale, replayed, duplicated, unauthorized, and over-limit input is rejected;
- an intermediary cannot authorize or route one current method/name while the Worker executes another body; mirrored-header mismatch is rejected before dispatch;
- JSON-RPC request IDs are not global identities across clients sharing one bearer token; response-stream cancellation instead uses a request-scoped unguessable internal capability that is never accepted from the public caller;
- the stable account-role discovery catalog is not treated as execution authority; every call is intersected with the current end-to-end-ready daemon policy and fails closed when that authority is absent;
- remote authority is the intersection of daemon policy and account role, never the union;
- no approval record, token refresh, or local migration state can elevate a delegated role;
- OAuth clients are bound to one account/version/role and can be revoked independently;
- long-lived runtime objects are bound to account, account version, OAuth client, and refresh family;
- generic path-based remote tools cannot target Machine Bridge control-plane state;
- sensitive paths, persistence targets, browser/desktop control, data export, and persistent job creation are owner-only;
- arbitrary process execution and process-session controls are rejected for delegated OAuth accounts before dispatch;
- direct argv execution is used unless the explicit shell tool is authorized;
- confined paths are canonicalized and symbolic-link write escape is rejected;
- request bodies, files, messages, output, logs, state, retained results, concurrency, and error-cause traversal are bounded; byte limits stop further source consumption rather than merely truncating retained data;
- cancellation, timeout, disconnect, replacement, revocation, and shutdown have explicit process ownership and cleanup semantics; an asynchronous child `error` does not by itself release tracker/resource ownership before close/exit settlement, post-spawn start failures retain internal ownership until close, and a failed direct termination request cannot be reported as a successful forced kill or completed authority revocation; streamed MCP calls retain bounded in-memory ownership and deadlines only while their initiating response remains live, while hibernation-safe daemon attachments retain socket metadata rather than a persistent call/replay log; per-WebSocket generations reject delayed results or close events from an obsolete connection;
- candidate daemons and browser extensions cannot replace healthy incumbents before compatibility and readiness verification;
- default logs, audit records, discovery warnings, browser responses, and administration errors omit secrets, arguments, contents, raw paths, form values, raw local exception text, and output;
- multi-stage mutations are atomic or recoverable and do not silently claim partial success;
- device-root rotation is two-phase and does not promote an undeployed key;
- supply-chain actions are pinned, minimally permissioned, reviewed, and separately gated.

## Non-goals

Machine Bridge does not claim to provide:

- kernel-enforced sandboxing for `owner`, universal syscall filtering, or universal network isolation;
- OS CPU, memory, disk, or bandwidth quotas;
- hard multi-tenant isolation between mutually untrusted humans sharing one daemon and OS account;
- protection from root, an administrator, or a fully compromised same-user account;
- complete prevention of prompt injection when an authorized tool can perform the requested action;
- semantic detection of every secret, transformed credential, private document, or dangerous command;
- proof that the browser extension is loaded in an isolated profile;
- rollback of a browser or external-system action after ambiguous dispatch;
- an atomic rollback transaction spanning Cloudflare Worker deployment and every local service manager;
- repair or node selection inside a third-party system VPN/TUN;
- guaranteed cleanup after power loss, kernel failure, filesystem corruption, or an uncooperative external platform;
- hardware-backed key storage on every operating system;
- third-party public binary-store identity or independent distributor attestations;
- independent human review while the project has only one active maintainer.

### Untrusted project memory and lexical indexing

Memory and symbol outlines use bounded protected regular-file reads, request-scoped path authority and cancellation. Memory must remain canonically inside its project scope; symbolic/hard links, changing identities, oversized inputs and invalid metadata fail closed or return an explicit unavailable/invalid status without a body. It is loaded only on demand and does not become execution authority. Lexical indexing bounds traversal entries, depth, per-file bytes, aggregate bytes and rendered lines; parameter values and hidden external paths are not copied into its output. These controls do not certify that user-authored instructions, skill content or memory are trustworthy.

## Residual risks

### Owner and canonical `full`

`full` intentionally preserves the complete catalog, unrestricted local-user paths, shell execution, parent environment, browser/application authority, managed jobs, and absolute path output.

A compromised active owner client can exercise the daemon ceiling without a second per-operation prompt. The design reduces prompt fatigue and avoids insecure copy-and-retry approval ceremonies, but it makes client trust, token protection, DPoP support, account revocation, and endpoint isolation critical.

Use a narrower profile, separate OS account, container, or VM when prompts, repositories, clients, or workloads are mutually untrusted.

### Public Worker endpoint and quota guards

The default public endpoint remains the automatically provisioned `workers.dev` origin so ordinary users need no DNS zone or custom domain. The in-Worker Rate Limiting bindings are deliberately Durable Object burst guards, not authentication boundaries or exact global quota accountants. They run after a Worker invocation begins and are scoped by Cloudflare location. A high-capacity route/Worker bucket bounds aggregate stateful pressure, while a lower route/subject bucket isolates a presented credential or an anonymous network identity through an internal truncated SHA-256 key. Raw credentials and addresses are not logged or returned by diagnostics; the network-address hash is a bucketing mechanism, not cryptographic anonymization of low-entropy IP space. Random invalid credentials cannot bypass the aggregate bucket. Distributed traffic can still consume the account-wide Workers request allowance, and a sufficiently concentrated source can exhaust its own local subject bucket. Binding failure is fail-open to avoid turning a quota helper into an account outage. Operators who already control an external edge may add pre-Worker filtering independently, but the public package does not require or assume a private domain.

### Bearer clients

DPoP is optional for interoperability. A Bearer token can be used by whoever possesses it until expiry or revocation. Short access-token lifetime, rotating refresh families, client binding, account versioning, a bounded identity-equivalent concurrency window, and post-window replay-family revocation reduce but do not eliminate token theft risk.

### Same-user interference

Owner-only permissions, optional provisioned Secure Enclave roots, control-plane path denial, process-identity locks, and audit chains reduce several attacks. They cannot prevent a determined same-user process from reading portable credentials, inspecting process memory, changing source before execution, or interfering with local services.

Ordinary workspace file tools canonicalize confined paths, reject observed symbolic-link targets, serialize in-process mutations, and recheck source generations during commit. They do not provide a cross-platform directory-handle transaction over every ancestor component: a determined same-user process that can replace writable ancestor directories can still race path-based filesystem operations between those checks. Security-sensitive control-plane state uses stronger owner-only and generation/identity primitives; mutually hostile local processes should use separate OS accounts, containers, or VMs.

### Delegated sandbox availability

Delegated execution is unavailable when the platform sandbox cannot pass the negative-boundary probe. This is an intentional availability trade-off. Replacing fail-closed behavior with an unverified path blacklist would create false isolation.

### Browser and application automation

UI state can change between inspection and action. Pages can present deceptive content, and authenticated profiles may contain high-value sessions. Protocol checks and trusted-input handling do not make arbitrary web content trustworthy. Computer Use narrows stale-target risk through one-shot snapshot authority, browser document/frame/semantic identity, and macOS PID-generation/owner-window revalidation, but it cannot make a multi-command visual/semantic observation atomic when the underlying OS/browser does not provide such a primitive.

Screenshots are user data and may contain credentials, personal information, private documents, or transient notifications even when semantic value fields are redacted. They are returned only as requested tool results and are not operational log data. Computer Use shares the ordinary 7 MiB tool-result boundary; an image that would overflow the result is omitted before publishing the observation snapshot, and the resulting snapshot loses pixel-action authority. This avoids an inaccessible snapshot ID while not pretending that an omitted image was never captured in local memory during the bounded operation.

The macOS experimental background visual backend uses fixed native code and exact process/window/screenshot bindings, but it depends on Accessibility/Automation/Screen Recording permissions and private WindowServer/SkyLight behavior that Apple does not guarantee as a stable public API. It is disabled unless explicitly configured and successfully probed. Probe failure must degrade to supported semantic/screenshot evidence rather than enabling pixel input. Same-UID local interference, OS compositor races, or a UI that changes after the last preflight remain residual risks; unknown outcomes require observation before any new mutation.

### Managed jobs

Synchronous identity and sandbox probes use `SIGKILL` when their declared deadline expires; a soft timeout signal is not treated as a bound because the caller can otherwise remain blocked. POSIX forced process-tree escalation requires a non-empty captured ownership set and exact PID/start-time continuity. If process inspection is unavailable or ambiguous, Machine Bridge may leave a resistant descendant for operator cleanup rather than risk signaling a reused process group.

Managed jobs outlive MCP calls and daemon reconnects. Plans and resources are validated and ownership-bound, but an authorized owner plan can still consume resources or perform destructive work. Finally steps must be idempotent because recovery may retry them. Process-tree escalation revalidates captured PID, start-time, and process-group identity so PID reuse cannot redirect `SIGKILL` to an unrelated process. Full and targeted process snapshots share one monotonic budget per ownership decision, preventing descendant count or a stalled process-table query from expanding shutdown latency without bound. Darwin additionally queries only the target PGID, reducing the chance that unrelated process-table load erases all ownership evidence and forces fail-closed descendant retention. A missing ChildProcess `close` event after observed `exit` receives a bounded output-drain fallback and cannot leave a managed-job runner permanently unresolved.

### Availability and resource exhaustion

Application-level limits bound many requests and outputs. An authorized owner process can still exhaust CPU, memory, disk, network, or external service quotas.

The current runtime uses cooperative admission to reduce accidental cross-agent resource storms, protected backfill and Linux PSI pressure evidence, and project contention scoped to provable shell working directories. None of these is a hostile-process containment boundary. A same-user process can ignore the coordinator, forge unrelated workload outside Machine Bridge, deliberately escape a process group, or consume more than its advisory reservation. The coordinator therefore protects cooperating Machine Bridge/workflow roots from accidental CPU/I/O/memory/disk oversubscription and starvation; account/container/VM/cgroup controls remain required against malicious or uncooperative local code. Persistent coordinator records contain no command text or raw project path, but their existence and coarse resource-family/timing metadata are local side channels to the same OS user. PSI reports system/cgroup stall history, not which particular cooperating process caused it.

### System VPN/TUN and distributed activation

A system VPN/TUN can remain administratively connected while its selected upstream route, synthetic DNS mapping, or transport path is temporarily unusable. Machine Bridge can detect missing inbound relay traffic, classify the socket close, bound retry delay, report outage history, and on macOS classify the default route as tunnel/VPN versus a coarse non-tunnel category. It cannot identify the failing upstream node or repair a third-party VPN. `system-network-stack` is therefore not a claim of direct routing. The route diagnostic deliberately omits interface identity, addresses, DNS answers, and endpoints. A Worker transport/liveness invalidation is treated as a retryable socket-generation failure; elevating it to a permanent protocol error would let an ordinary network fault restart the daemon and amplify the outage. Unknown protocol messages and authentication or version mismatch remain fail-closed.

Candidate activation verifies the foreground candidate before service handoff and records exact package/deployment evidence. It does not provide an atomic transaction spanning Cloudflare deployment and every local service manager. The machine-global service definition therefore has an owner-only pending/committed ledger, all service writers share one fixed per-user lock, and any path that also acquires a workspace startup lock uses machine-service-first ordering. Provider-active state is not authenticity evidence: the exact owner-bound service daemon must publish a token-protected readiness checkpoint after device authentication, relay probe, and `ready_ack`. Missing, corrupt, pending, mismatched, or unready ownership fails closed.

An explicit candidate device-authentication rejection permits one same-name redeployment with the unchanged selected identity; ambiguous network or health failure does not. After remote preparation, local compensation installs and starts the compatible candidate service rather than reviving a known-incompatible old daemon. Before remote preparation, restoration of an older service requires the same version and entrypoint to reappear as a verified service-mode daemon. The wrapper intentionally has no transaction-wide hard kill, because killing the parent could bypass cleanup and leave detached deployment helpers; each internal stage has its own deadline instead. Persistent Cloudflare, service-manager, filesystem, or process-inspection failure can still require operator diagnosis. Local cleanup errors are aggregated rather than hidden, and remote rollback is not fabricated.

### External governance and publication

GitHub tag/Release publication is an integrity and serialization boundary, not a user-presence ceremony. Standing repository authority may execute it after the exact accepted candidate, `main`/remote identity, required exact-commit workflows, package/release reconciliation, and the common-Git-dir process-identity publication lock all pass. npm registry publication is the sole explicit current-task owner authorization boundary and requires the `--owner-confirm` entrypoint flag. Neither boundary provides cryptographic separation from arbitrary code already executing as the same OS user; a protected release environment, hardware-backed user presence, or a separately isolated principal is required when adversarial same-user separation is part of the threat model.

Code cannot create a second independent reviewer, npm OIDC trust relationship, protected publication environment, Apple Developer identity, or external certification. These remain explicit operational requirements.

## Validation map

Regression suites cover:

- account roles, trusted clients, account-version revocation, refresh-family rotation/replay, DPoP proofs, and non-escalatable effective authority; request-scoped stream cancellation does not weaken that boundary because the outer Worker strips caller-supplied internal control headers, mints a random capability itself, sends no bearer token or DPoP proof on the private cancellation request, and binds the capability only to the currently indexed in-memory call.
- root-certified ephemeral sessions, preflight nonce replay, daemon challenge binding, readiness, reconnect, and candidate replacement;
- signed account administration, client revocation, bounded strict-JSON administration responses, and removal of the long-lived administration secret;
- control-plane path denial, path canonicalization, symlink handling, sensitive/persistence targets, and object ownership;
- delegated sandbox platform detection and non-owner policy unreachability;
- process/session cleanup, generated-key rollback including cleanup failure, managed-job lifecycle and recovery, state locks, atomic persistence, and destructive removal;
- browser pairing, version/capability handshake, broker routing, independent concurrency limits, public-error redaction, sensitive input, and navigation controls;
- audit-chain integrity, privacy redaction, package contents, installation, release impact, dependency integrity, CodeQL, Scorecard findings, and GitHub publication guard/lock behavior;
- malformed, over-limit, concurrent, replayed, stale, and fault-injected inputs.

See [AUDIT.md](AUDIT.md) for current audit conclusions and residual review requirements. Detailed test inventory and historical audit evidence remain in the source repository and tagged history.

## Reporting

Report suspected vulnerabilities through the private process in [SECURITY.md](../SECURITY.md). Do not include real credentials, private user data, browser session material, or sensitive local paths in public issues or test fixtures.
