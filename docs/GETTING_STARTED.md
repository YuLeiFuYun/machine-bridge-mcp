# Installation and first-use guide

If your host runs locally, follow sections 1–5, then [configure stdio](#9-configure-a-local-stdio-client). For a hosted client, continue to [the first remote start](#6-first-remote-start). Use [Client configuration](CLIENTS.md) for protocol requirements and client-specific settings.

## 1. Decide which connection mode you need

Machine Bridge has two transports. Choose one before installing:

| Requirement | Use | Cloudflare required | Process that must remain available |
|---|---|---:|---|
| ChatGPT, Claude, Grok, Copilot Studio, a hosted agent, or another device must reach this computer | Remote Streamable HTTPS/OAuth | Yes | Machine Bridge daemon or installed login service |
| Claude Desktop, Cursor, Codex, ChatGPT Desktop, or another local host runs on this computer | Local stdio | No | The MCP host launches Machine Bridge as a subprocess |
| The local coding client already has equivalent file, Git, patch, and terminal tools | Neither | No | None |

Remote and stdio modes use the same local runtime and policy model. The remote Worker authenticates and relays calls; it does not read files or execute processes by itself.

## 2. Understand the authority you are granting

A new workspace uses the `full` profile unless another profile is selected explicitly. `full` preserves the complete tool catalog, shell execution, paths outside the selected workspace, absolute paths, browser/application automation, and the complete parent process environment. It is intended for a trusted owner using a trusted MCP host. Delegated accounts remain permanently inside their role ceilings; unsupported effects are denied and cannot be enabled by a terminal approval or lease. The default portable root does not access Keychain or request user presence. A separately installed and provisioned macOS trust broker may request user presence once when its Secure Enclave root signs an ephemeral daemon session. See [LOCAL_AUTHORIZATION.md](LOCAL_AUTHORIZATION.md).

Profiles:

| Profile | Reads | File changes | Direct processes | Shell | Direct filesystem scope |
|---|---:|---:|---:|---:|---|
| `full` | Yes | Yes | Yes | Yes | Unrestricted |
| `agent` | Yes | Yes | Yes | No | Selected workspace |
| `edit` | Yes | Yes | No | No | Selected workspace |
| `review` | Yes | No | No | No | Selected workspace |

A profile is a Machine Bridge policy ceiling. The MCP host, operating system, endpoint-security software, container, and cloud platform may impose additional restrictions.

## 3. Prerequisites

Required for every installation:

- Node.js 26 or newer;
- npm 12 or newer;
- macOS, Linux, or Windows;
- a local user account permitted to read or modify the selected workspace.

Remote mode additionally requires:

- a Cloudflare account permitted to deploy Workers and Durable Objects;
- a browser available for Wrangler sign-in;
- outbound HTTPS and WebSocket access from the computer running the daemon.

Browser automation additionally requires:

- a Chromium-based browser that can load an unpacked Manifest V3 extension;
- the extension loaded into the browser profile whose tabs and login state should be controlled.

Check the installed runtimes:

```sh
node --version
npm --version
```

Do not continue with an older runtime. This repository intentionally rejects unsupported Node/npm versions.

## 4. Install the released package

This guide targets the 3.0 beta line. Check `npm view machine-bridge-mcp dist-tags` before installing; do not assume `latest` and `beta` are interchangeable.

Use a temporary package-free directory. An older npm front-end can inspect metadata in the current directory before it launches npm 12; the isolated bootstrap prevents an unrelated project configuration from breaking installation.

### macOS and Linux

```sh
install_dir="$(mktemp -d)"
(
  cd "$install_dir"
  npx --yes npm@12.0.2 install --global npm@12.0.2
  npx --yes npm@12.0.2 install --global --omit=optional --allow-scripts=esbuild,workerd,sharp machine-bridge-mcp@beta
)
rm -rf "$install_dir"

npm --version
machine-mcp doctor
```

### Windows Command Prompt

```bat
set "MBM_INSTALL_DIR=%TEMP%\machine-bridge-mcp-install-%RANDOM%-%RANDOM%"
mkdir "%MBM_INSTALL_DIR%"
pushd "%MBM_INSTALL_DIR%"
npx --yes npm@12.0.2 install --global npm@12.0.2
npx --yes npm@12.0.2 install --global --omit=optional --allow-scripts=esbuild,workerd,sharp machine-bridge-mcp@beta
popd
rmdir /s /q "%MBM_INSTALL_DIR%"

npm --version
machine-mcp doctor
```

Reopen the terminal if `npm --version` still resolves to an older global installation.

For source development, use Node 26 and npm 12 with `npm ci` in the checkout. Run `./mbm` on macOS/Linux or `.\mbm.cmd` in Windows Command Prompt.

## 5. Interpret the initial doctor result

Run:

```sh
machine-mcp doctor
```

The command checks the local runtime, package layout, Wrangler availability, Cloudflare login state, and known Worker health. Before the first remote deployment, a missing Cloudflare login or Worker is expected; local runtime failures are not.

Common installation failures:

| Message or symptom | Meaning | Corrective action |
|---|---|---|
| `Unknown cli config "--allow-scripts"` | npm 11 or older executed the install | Repeat the isolated npm 12 bootstrap |
| `Invalid property "node"` or `Invalid property "devEngines.node"` | An old npm parser inspected incompatible project metadata | Run the install from a new empty temporary directory |
| `machine-mcp: command not found` | The global npm binary directory is not on `PATH` | Reopen the terminal, inspect `npm prefix -g`, and add its binary directory to `PATH` |
| Native package install warning | npm did not approve reviewed native build scripts | Use the documented `--allow-scripts` and `--omit=optional` command exactly |
| Worker deployment completed, then health verification timed out | The independent `/healthz` route is blocked, mis-proxied, or temporarily unavailable; the upload may already be valid | Keep the recorded Worker name, run `machine-mcp status` and `machine-mcp doctor` from the same proxy environment, then retry normally. Do not invent a suffixed `--worker-name`; the saved fingerprint prevents a duplicate upload. |

## 6. First remote start

Choose exactly what to expose. The first command uses the default `full` policy for a new workspace; the second is a narrower alternative. Run **one**:

```sh
machine-mcp --workspace /path/to/project
machine-mcp --workspace /path/to/project --profile review
```

The command remembers the canonical workspace, sets up owner-only state, authenticates to Cloudflare if needed, deploys and verifies a Worker, and installs a login service unless you specify `--no-autostart`. It establishes a signed outbound relay. A WebSocket opening is not readiness: the daemon must complete authentication and a round-trip probe. Signed HTTPS is the fallback, not a separate deployment.

The foreground command remains attached to the terminal. Keep it running while testing. The remote Worker cannot execute local tools when no authenticated daemon is connected.

The Worker name is a persistent workspace identity, not a retry counter. A successful Wrangler upload is recorded before health verification, so a later timeout does not require a new name and does not make the next start upload again. Supplying a different `--worker-name` for an initialized workspace requires `--force-worker` because it intentionally creates/replaces a separate Cloudflare Worker identity. The printed `workers.dev` MCP URL is the standard public endpoint and requires no separately owned domain.

To run only in the background after setup:

```sh
machine-mcp service start
machine-mcp service status
```

To avoid installing autostart during a temporary test:

```sh
machine-mcp --workspace /path/to/project --no-autostart
```

## 7. Connect a hosted MCP client

Machine Bridge prints the remote endpoint and, only when creating the first account, a one-time owner password:

```text
MCP Server URL: https://<worker>.<account>.workers.dev/mcp
Account: owner
Password: account_password_...
```

Save the generated password immediately in a password manager. It is not printed again. Never put credentials in a chat, repository, issue or screenshot.

Use the exact printed `/mcp` URL for native clients. Gemini Cloud MCP uses the separate `/mcp/gemini` URL. Before authorizing, check the client, redirect and requested resource. For a managed workspace, review allowed actions and enable the connection for its intended users. See [client differences](CLIENTS.md#remote-hosted-client-connection).

## 8. Verify the first connection

Ask the MCP host to call these tools in order:

1. `server_info` — proves the request reached the Worker and reports whether a daemon is authenticated;
2. `project_overview` — proves the relay reached the selected local runtime;
3. `diagnose_runtime` — runs fixed policy, filesystem, process, shell, managed-job, and resource probes permitted by the active profile.

For an explicit local acceptance test of the canonical `full` profile:

```sh
machine-mcp full-test --workspace /path/to/project
```

A successful local test does not prove that a hosted MCP client exposes every advertised tool. Hosts can independently hide tools or require approvals.

## 9. Configure a local stdio client

Generate configurations rather than manually guessing the Node path or package entrypoint:

```sh
machine-mcp client-config --client all --workspace /path/to/project
```

Choose `--profile review` for a read-only client. If you keep separate local state, pass `--state-dir "/path/to/private state"` at generation time. The generated arguments preserve that path across GUI launches. Local stdio needs a client supporting MCP `2026-07-28` request metadata; older initialization handshakes are not translated.

## 10. Enable existing-browser automation

Run once after installation:

```sh
machine-mcp browser setup
machine-mcp browser status
```

Then:

1. Open the extensions page in the Chromium profile you actually use.
2. Enable Developer mode.
3. Load the unpacked extension directory printed by `browser setup`.
4. Complete the local pairing page.
5. Confirm that `machine-mcp browser status` reports the expected packaged version, protocol, and an authenticated connection.

Machine Bridge does not launch a separate browser profile. The extension controls the profile into which it was loaded, including its open tabs and logged-in sessions. Reload the unpacked extension after every Machine Bridge upgrade.

## 11. Routine commands

```sh
machine-mcp status
machine-mcp doctor
machine-mcp workspace show
machine-mcp service status
machine-mcp browser status
machine-mcp account list
machine-mcp resource list
machine-mcp job list
```

For a retained job, use `machine-mcp job read JOB_ID` or `machine-mcp job inspect JOB_ID`. Request cancellation with `machine-mcp job cancel JOB_ID`; check status separately. A missing reply does not establish that a job was never submitted. See [Managed Jobs](MANAGED_JOBS.md).

`rotate-secrets` invalidates every account access token and requires all clients to authorize again. For targeted revocation, disable an account, change its role, rotate its password, or remove it.

## 12. Work with more than one workspace

Each canonical workspace receives independent state, policy, credentials, Worker name, resource registry, job directory, startup lock, and daemon lock. Select workspaces explicitly:

```sh
machine-mcp --workspace /path/to/project-a
machine-mcp --workspace /path/to/project-b
```

Do not point two logical trust domains at one broad parent directory merely to reduce configuration. A workspace is an authorization boundary for confined profiles and an operational identity even when `full` permits paths outside it.

## 13. Upgrade

Follow [Upgrading](UPGRADING.md) for coordinated Worker, daemon and extension replacement. Preserve the state root. Repeat the isolated installation in [section 4](#4-install-the-released-package), reload any unpacked browser extension and regenerate local client configuration if the executable path changed.

## 14. Troubleshooting by layer

| Symptom | First check |
|---|---|
| Local host never starts | Compare `node --version`, `npm --version` and the absolute command in `client-config`. Only JSON-RPC belongs on stdout; use `--log-format json` on stdio for stderr logs. |
| Remote startup fails | Inspect `machine-mcp status`, `machine-mcp doctor` and `machine-mcp service status`. A single refused route can still leave a usable fallback. The initial relay wait is bounded to 60 seconds; deployment time is separate. A running daemon can reconnect after that window. |
| OAuth succeeds but tools do not run | Check the daemon connection and the exact endpoint. A Worker can authorize clients without a connected daemon. Do not rotate credentials or force a deployment on timeout. |
| One chat cannot invoke a tool | Compare a fresh conversation, host routing, approval UI and workspace action review. No structured response means dispatch is unconfirmed. |
| A local probe fails | Check OS permissions, shell availability and endpoint controls. A broader profile cannot override them. |
| Browser unavailable | Verify the extension version, intended profile and authenticated connection with `machine-mcp browser status`. |

See [Operations](OPERATIONS.md) for recovery procedures.

## 15. Remove Machine Bridge

Uninstall can remove **all known profiles and Workers under the state root**, not just the most recently selected workspace. Review active jobs and service ownership first. To retain deployed Workers, use `machine-mcp uninstall --keep-worker` instead of the first command:

```sh
machine-mcp uninstall
npm uninstall -g machine-bridge-mcp
```

Uninstall is fail-closed. If a verified daemon, active managed job, unreadable lock, or service removal cannot be resolved safely, Machine Bridge retains state for diagnosis instead of deleting only part of the installation.

## 16. Before sharing access

The current release supports named accounts with targeted revocation and four roles: `reviewer`, `editor`, `operator`, and `owner`. Roles are enforced in the Worker and local runtime, but all accounts still share one daemon and OS user. Use separate deployments and external isolation for mutually untrusted users or hard tenant boundaries. Read [MULTI_ACCOUNT.md](MULTI_ACCOUNT.md) before sharing a deployment.
