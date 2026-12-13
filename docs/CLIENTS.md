# Client configuration and model ownership

The host supplies the model, conversation and approvals. Machine Bridge runs tools as the local OS user. Installing it in a local client does not connect that client to a separate ChatGPT web conversation.

## Choosing a transport

| Where the host runs | Connection | What to configure |
|---|---|---|
| Same computer, needs shared tools or durable jobs | stdio | Launch the generated Node command. No Worker or OAuth. |
| Hosted client or another device | Streamable HTTPS | Connect to the Worker and authorize a Machine Bridge account. |
| Gemini Cloud MCP | Dedicated HTTPS endpoint | Use `/mcp/gemini`, not the native route. |
| Local client already has everything needed | None | Keep the native tool and approval flow. |

A configuration snippet does not prove protocol support. Check the client's version before granting access. For installation and the first remote start, see [Getting Started](GETTING_STARTED.md).

## Current protocol requirements

Machine Bridge uses MCP `2026-07-28` for stdio and the native remote `/mcp` endpoint.
Requests carry version and capabilities in `_meta`; `server/discover` replaces initialization, there is no MCP protocol session, and an HTTP response stream belongs to exactly one request.
`initialize`, `Mcp-Session-Id`, `Last-Event-ID`, replay markers, and other removed protocol-session markers receive bounded upgrade guidance and cannot dispatch tool work. There is no stdio compatibility shim; clients must use request-scoped metadata and `server/discover`.
Remote `/mcp` is POST-only, so GET returns 405 rather than acting as a recovery channel.
This applies to native endpoints only. Stdio uses UTF-8, one JSON-RPC object per line. Request IDs are strings or exactly representable integers; never reuse one with a response outstanding. For example:

```json
{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}
```

Neither `--compat` nor an environment setting can supply missing metadata. `tools/list`, `prompts/list`, `resources/list`, `resources/templates/list` and `resources/read` return private, zero-TTL complete results over stdio. Do not reuse them across authorities. Static tool discovery does not require a resolver call.

### Cancellation and delivery

On stdio, send a notification with **no id of its own** and the original request ID, including its type:

```json
{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}
```

Only send it while the request is outstanding. The server asks active execution to stop and suppresses unsent progress, errors and results for that request. Bytes already handed to stdout may still arrive. Closing an HTTP response stream cancels that request. Neither act undoes an effect or cancels an accepted durable job. The Gemini route also accepts best-effort cancellation notifications. Independent HTTP requests can reuse an ID; when it cannot identify a unique active request, ID-only cancellation does not guess which to stop.

Keep draining stdout until the server exits. Stdio stops waiting on a blocked write after 30 seconds; at EOF it allows up to five seconds for handlers and five more for output before runtime cleanup. A queue refusal (`-31900`) is distinct from a tool response omitted after dispatch (`-31901`). For the latter, inspect `error.data.tool_outcome`, any settlement fields and an available job or process handle. A handler returning is not proof that a background job succeeded. If even a bounded receipt cannot fit, delivery can fail altogether. **Never repeat a mutation based only on a lost reply.**

### Tasks extension

On every native request using [Tasks](https://tasks.extensions.modelcontextprotocol.io/specification/2026-07-28/tasks), include `"extensions":{"io.modelcontextprotocol/tasks":{}}` inside client capabilities. The server decides whether an eligible tool call returns a task; clients must still accept ordinary complete results. Stdio exposes eligible retained jobs by their job ID, not a second job store. When using native HTTP, set `Mcp-Name` to `taskId` and `Mcp-Method` to the request method.

- `tasks/get` takes `taskId`. Read the nested result even for status `completed`: `isError: true` indicates a tool error. Recovery cleanup does not establish execution success.
- `tasks/cancel` acknowledges intent with an empty complete result. Inspect `tasks/get` for the actual outcome. A concurrent completion can win.
- `tasks/update` requires an `inputResponses` object. No input is outstanding for local jobs; stale keys have no effect.
- Missing capability (including task notification filters): `-32021`. Invalid or unavailable task: `-32602`. Staged drafts use job tools, not Tasks. `tasks/list` and `tasks/result` are not native methods (`-32601`).

## Automatic capability selection

Use `session_bootstrap` or `resolve_task_capabilities` when you need refreshed project instructions, skill matches, registered commands or route advice. For straightforward file, Git or shell work, call a visible tool directly. A matching `known_refresh_fingerprint` omits repeated static material, not fresh task ranking. Advice neither authorizes a tool nor changes the available catalog.

## Generate local configuration

```sh
machine-mcp client-config --client all --workspace /path/to/project
machine-mcp client-config --client codex --workspace /path/to/project --profile review --state-dir "/path/to/private state"
```

The default is `full`. The JSON and TOML snippets use absolute paths for Node and the entry script. An explicit `--state-dir` becomes a single absolute argument; omission preserves normal state discovery. Use `--json` to collect both formats. `stdio --log-format json` writes structured logs only to stderr. Treat generated paths and debug logs as local information.

## JSON stdio configuration

Claude Desktop, Cursor, and many generic clients use a shape similar to:

```json
{
  "mcpServers": {
    "machine-bridge": {
      "command": "/absolute/path/to/node",
      "args": [
        "/absolute/path/to/machine-mcp.mjs",
        "stdio",
        "--workspace",
        "/path/to/project",
        "--profile",
        "full"
      ]
    }
  }
}
```

MCP 2026-07-28 stdio discovery exposes a stable policy-visible catalog. `--progressive` and `MBM_PROGRESSIVE_TOOLS=1` are rejected before runtime creation; remove the legacy setting or use `--all-tools` to override the environment. Capability resolution is advisory, and legacy activation arguments do not mutate `tools/list`. Tool-definition discovery for model context belongs to the host. Stdio advertises `tools.listChanged=false` and completes validated subscription requests immediately.

Use the exact output of `client-config`; application-specific configuration locations and UI flows can change.

## Codex configuration

Codex supports both local stdio servers and Streamable HTTP servers. A local configuration is:

```toml
[mcp_servers.machine_bridge]
command = "/absolute/path/to/node"
args = ["/absolute/path/to/machine-mcp.mjs", "stdio", "--workspace", "/path/to/project", "--profile", "full"]
```

Codex CLI, the Codex IDE extension, and supported ChatGPT Desktop Codex hosts can share MCP configuration on the same Codex host.
ChatGPT web does not read local Codex configuration files; web use requires a hosted plugin/connector or a reachable remote MCP endpoint.

## Remote hosted-client connection

Run:

```sh
machine-mcp --workspace /path/to/project
```

Enter the printed `/mcp` URL in the remote MCP connector.
During OAuth authorization, verify the displayed client name and redirect URI before entering a Machine Bridge account name and password.
The Worker exposes Streamable HTTP plus protected-resource discovery, authorization-server discovery, dynamic client registration, PKCE S256, `offline_access`, and rotating refresh tokens.

Supported configuration paths are:

- **ChatGPT and Grok:** enter the `/mcp` URL in the corresponding remote connector. The Worker has exact built-in CORS response support for `https://chatgpt.com`, `https://grok.com`, and the X-hosted Grok surface at `https://x.com`.
- **Claude custom connectors:** add the exact `/mcp` URL under Claude's connector settings and leave static OAuth client credentials empty so Claude can use DCR. Hosted Claude surfaces use `https://claude.ai/api/mcp/auth_callback`; the Worker accepts that exact registered redirect and rotates refresh tokens for the public client. See Anthropic's [remote custom connector guide](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) and [authentication contract](https://claude.com/docs/connectors/building/authentication).
- **Gemini Cloud MCP:** choose **Cloud MCP** in Gemini's custom connected app settings and enter `https://<worker-host>/mcp/gemini`. Leave the OAuth client ID and secret empty so Gemini can register dynamically. Sign in on the Machine Bridge authorization page with a Machine Bridge account. You can reuse an account or create a separate delegated account to limit tool access and revoke Gemini independently.
- **Microsoft Copilot Studio:** from the agent's **Tools** page, select **Add a tool > New tool > Model Context Protocol**, enter the `/mcp` URL, then select **OAuth 2.0 > Dynamic discovery**. Create the connection and add it to the agent. See Microsoft's [existing MCP server guide](https://learn.microsoft.com/en-us/microsoft-copilot-studio/mcp-add-existing-server-to-agent).

The Gemini route implements the `2025-11-25` initialization handshake, tool listing and tool calls on a single Streamable HTTP endpoint. It returns JSON results, exposes the authorized role's ordinary tools, and leaves out MCP Apps job monitor tools. Follow durable jobs with their standard job handles. The endpoint has its own OAuth audience. Gemini's registered Google callback selects that audience when the OAuth request omits the resource parameter.

Multiple OAuth clients and accounts can share one daemon. Their permissions intersect with local policy; this is not OS isolation. For roles and targeted revocation, see [Multi-account operation](MULTI_ACCOUNT.md).

## Profile guidance

- `full` is the default capability ceiling and prioritizes immediate usability. It is a canonical contract exposing every catalog tool, shell execution, unrestricted direct filesystem paths, absolute path output, and the full parent environment. Any individual narrowing is represented as `custom`. Remote accounts remain further constrained by immutable role, trusted-client, token-family, operation-invariant, and object-ownership checks.
- `agent` retains file mutation and direct process execution but removes shell parsing, confines direct filesystem tools to the workspace, and isolates the process environment.
- `edit` permits deterministic file mutation without process execution.
- `review` is read-only and workspace-confined.

A client configuration is an authorization decision. Anyone who controls an authorized host can invoke every tool exposed by the selected profile.

## Host-side safety rules

Machine Bridge cannot override host approval, operating system controls or remote-target authorization. Keep [local authorization](LOCAL_AUTHORIZATION.md) separate from troubleshooting:

1. Call `server_info` with `detail: "summary"` for readiness, effective policy and limits. Request full detail only for exact membership or counters. A successful `project_overview` verifies that the local runtime answered.
2. No structured result? Check host routing and approvals. Compare a harmless invocation in a fresh conversation. For a governed workspace, compare the Workspace **Action control** snapshot after supported refresh/review. A stale host-side listing alone is not evidence of daemon failure; opaque host-internal cache inspection is not acceptance evidence.
3. A structured `diagnose_runtime` failure points to the reported layer. A child exit code means execution started; do not confuse a nested command's refusal with a dispatch denial.
4. Never log arguments, file contents, passwords or recovery capabilities. Delegated remote roles may have tighter file restrictions than the local profile.

Expected file-operation failures arrive as ordinary MCP tool-error results, not JSON-RPC transport failures.
Clients should branch first on `structuredContent.error.code`, then optionally on the bounded `details.reason`.
For example, `conflict/already_exists`, `conflict/hash_mismatch`, `conflict/text_ambiguous`, and `conflict/context_not_found` require a fresh read and reconciliation; `not_found/text_not_found` means the requested edit fragment is absent; `invalid_request` means the request or patch syntax must change.
Do not log or display tool arguments to reconstruct diagnostics: public error details intentionally omit paths, file content, edit fragments, and compared hashes.

## Hosted execution and recovery

Remote configurable browser/application foreground tools default to 20 seconds, compound `computer_observe`/`computer_act` default to 30 seconds, and all configurable foreground tools advertise a 45-second maximum.
Hosted browser content/action calls require an explicit `tab_id` obtained from `browser_list_tabs`, and hosted `computer_observe(surface="browser")` requires the same explicit target before it issues a snapshot; they do not silently retarget to whichever shared Chromium tab happens to be active.
Those values bound daemon execution; the Worker records its settlement deadline five seconds later.
Remote `exec_command`, `run_process`, and `run_local_command` use a separate durable 10-second acceptance contract with independently bounded detached execution.
Hosted `read_process` supports paced same-response follow-up: the actual output/exit blocking wait is at most one second, while a repeated would-block request inside the fifteen-second cooldown remains inside that same MCP call until output/exit or the cooldown boundary instead of returning a rapid running checkpoint.

For durable work, register credentials locally as aliases, submit one complete plan with `finally_steps`, and retain its identifiers privately. Hosted `start_job` requires a caller-held `idempotency_key`; reuse **only the same logical arguments and key** to resolve uncertain acceptance within the retention window. Never switch to CLI submission after ambiguous acceptance.

- Preserve `job_id` with `recovery_key` for reads, separate `control_key` for cancellation and exact `dependency_recovery` mappings for dependencies. Hosted `list_jobs` returns aggregates, not recovery credentials or IDs. Local admin tools can inspect retained jobs.
- Prefer a repository umbrella command or one multi-step job. If work still needs its result, continue bounded same-response `read_job` calls while accepted. Hosted reads default to 40 seconds, cap at 60 seconds and coalesce nonterminal progress for at least 30 seconds. Reserve `wait_ms=0` for an explicit checkpoint. A single call's duration is not a turn deadline.
- After a real host boundary, resume the original job. `not_found` means recovery evidence is absent, not that execution never began. Do not use diagnostic tools to poll around pacing.
- An operator can use `machine-mcp job list`, `job read JOB_ID` or `job inspect JOB_ID`. Submit a plan locally only if it is known not to have been dispatched. See [Managed Jobs](MANAGED_JOBS.md).

### Code Mode TypeScript SDK resource

Read `machine-bridge://sdk/tools.d.ts` for TypeScript declarations matching the current policy-visible `tools/list`. Hosted discovery describes the role ceiling, not daemon readiness or permission to bypass local policy. Check `server_info` for the current intersection; every invocation rechecks authority. Refresh both after an authority change. The host runs orchestration code, not the server. Every invocation is still authorized separately.
