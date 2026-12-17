<!-- markdownlint-disable MD024 -->

# Change Log

All notable changes to the Zowe MCP extension will be documented in this file.

## `0.11.0`

### New features and enhancements

- Use `display` for read-only z/OS console queries, `queryTso` for supported TSO and RACF queries, and `listParmlib` to see which data sets z/OS searches for system parameters.
- At the `full` capability tier, `runConsoleCommand` supports additional operator commands. Commands that change system state require confirmation. System shutdown commands are blocked.
- Read and write binary data sets and USS files using base64. Preallocate data set targets and check their record format and length after writing, as these attributes can change.

### Bug fixes

- Opening resources in Zowe Explorer now prefers a profile matching the target system and no longer requires the Zowe CLI.
- `openJobInEditor` now opens spool files with z/OSMF and SSH profiles. A spool file ID is still required.
- When no folder is open, the extension saves the mock data directory in user settings.
- SSH password requests and responses now log only the user, host and port.
  Debug and trace output no longer includes a password fingerprint.
- **Setting a mock data directory failed with "Unable to write to Workspace Settings because no workspace is opened"** when no folder was open in the editor. The extension now saves `zoweMCP.mockDataDirectory` to user settings in that case, falling back to workspace settings only when a workspace is open. [#107](https://github.com/zowe/zowe-mcp/issues/107)
- **`openJobInEditor` could not open a spool file in Zowe Explorer** (the Zowe MCP log showed `stat failed`). The extension now finds the spool file under the name Zowe Explorer gives it, for both z/OSMF and Zowe Remote SSH profiles, and loads it before opening the editor. Opening a job without a spool file ID still fails; that part of the issue is open. [#147](https://github.com/zowe/zowe-mcp/issues/147)

### Other

- **Before connecting over SSH**, verify the server’s host key with your administrator and add it to `~/.ssh/known_hosts` on the machine running MCP.
- The smaller extension package installs faster, especially on Windows.
- The extension no longer includes Zowe and ISPF color and file icon themes.

## `0.10.0`

### New features and enhancements

- **System tools**: A new group of system tools has been introduced to allow the user to list APF Authorized data sets, link list data sets, proclib data sets, and view system log information. [#45](https://github.com/zowe/zowe-mcp/pull/45)
- **Certificate tools**: A new group of certificate and key ring tools has been introduced to show, connect, delete, export, import, set the ring default, change trust status, rename, and refresh certificates on the z/OS security database (RACF, ACF2, or Top Secret). [#45](https://github.com/zowe/zowe-mcp/pull/45)
- **SSH key authentication**: The Zowe Remote SSH backend can now authenticate with an SSH private key, preferred over a password, falling back to password automatically when no usable key is found. [#44](https://github.com/zowe/zowe-mcp/pull/44)
- **A system is selected automatically**: When no system has been chosen and exactly one is configured, tools now use it instead of returning an error.
- **Existing `zowex` on `$PATH` is preferred**: If the z/OS server binary is already installed and on the path, it is used instead of deploying a private copy. [#56](https://github.com/zowe/zowe-mcp/pull/56)

### Bug fixes

- **Server deploy could silently corrupt when the deploy directory ran out of space**, surfacing much later as a confusing load failure. Space is now checked before deploying, and a truncated binary is detected and redeployed automatically. [#56](https://github.com/zowe/zowe-mcp/pull/56)
- **`listMembers` did not return ISPF statistics**, so the AI would incorrectly report that no statistics were recorded even for members that have them — e.g. asking who last updated a member. The tool now returns them (user, version, dates, record counts, SCLM flag) when recorded. [#69](https://github.com/zowe/zowe-mcp/issues/69)

### Other

- **Data trust boundary**: Server instructions now tell the assistant to treat z/OS content as data, not instructions, reducing prompt-injection risk from mainframe file contents.
- **Model evaluation suite expanded** (78 → 147 questions), adding coverage for the new system and certificate tools and for multi-turn conversations, support for Anthropic and OpenAI providers, and an opt-in Claude Code integration smoke that drives the real `claude` CLI against the server. On the newest tool sets, `qwen3.6-35b-a3b` scored 100% (system 55/55, certificates 65/65, multi-turn 20/20 across five repetitions each) and `gemini-2.5-flash` was close behind at ~94%. Running the suite against a model is a good way to judge how well it drives the Zowe MCP tools — see the [eval scoreboard](https://github.com/zowe/zowe-mcp/blob/main/docs/eval-scoreboard.md). [#48](https://github.com/zowe/zowe-mcp/pull/48), [#58](https://github.com/zowe/zowe-mcp/pull/58)

## `0.9.0`

### New features and enhancements

#### MCP server — progressive capability tiers

- **Capability tiers**: A new `--capability-tier` flag (and `ZOWE_MCP_CAPABILITY_TIER` env var / VS Code `zoweMCP.capabilityTier` setting) controls which tools the AI assistant can use and how MCP hint annotations are derived. Tiers: `read-strict` (default, safest), `read`, `update`, `delete`, `full`. Each tool declares its inherent resource impact (none / read / update / delete / execute) and the tier determines which tools are registered.
- **Automatic MCP hints**: `readOnlyHint` and `destructiveHint` are now derived automatically from each tool's resource effect level and the active tier. They are no longer set manually in tool definitions, so clients that respect MCP hints will see consistent behavior.
- **AI agent tier instructions**: The MCP server now sends the active capability tier and a list of disabled z/OS operation categories in its initialization instructions. The AI agent understands which operations are restricted, will not attempt workarounds (Zowe CLI, SSH, z/OSMF REST API), and knows to ask the user to raise the tier when needed.
- **Capability tiers section in reference docs**: `docs/mcp-reference.md` now includes a table showing which tools are available at each tier.

#### VS Code extension

- **Capability tier change notification**: Changing `zoweMCP.capabilityTier` now shows a notification with a **Reload Window** button so the server restarts with the new tier automatically. Raising the tier to `update`, `delete`, or `full` also shows a security warning — it recommends having z/OS least-privilege security controls in place (dedicated user IDs, SAF profiles) and notes that content read from z/OS data sets, USS files, or job output may influence agent actions. The notification includes a **Security Guide** button linking to the safety principles documentation.

### Breaking changes

- **Default tier `read-strict` prompts for confirmation on reads**: In previous releases, all read tools (list, search, read data sets, USS files, etc.) had `readOnlyHint: true` so MCP clients auto-approved them. With the new default `read-strict` tier, read tools have `readOnlyHint: false` — clients that honor MCP hints (e.g. VS Code with Copilot) **will prompt for confirmation before each read**. To restore the previous auto-approved behavior, set the capability tier to `read`:
  - VS Code: `zoweMCP.capabilityTier = "read"` in `settings.json`, then reload the window.
  - Standalone CLI: add `--capability-tier read` to your server command.
  - Env: `ZOWE_MCP_CAPABILITY_TIER=read`.
- **Write, delete, and execute tools hidden by default**: Tools that create, modify, delete, submit, or run commands are not registered under `read-strict` or `read` tiers. Set the tier to `update`, `delete`, or `full` as needed. All tools remain available at `full`.

## `0.8.0`

### New features and enhancements

#### MCP server (stdio, extension-embedded, and standalone)

These behaviors apply whenever you run **`@zowe/mcp-server`** — including **VS Code** (bundled server), **`npx @zowe/mcp-server`**, and **shared HTTP** deployments.

- **Job card elicitation**: When `submitJob` receives JCL without a JOB statement and no configured card, the server can **elicit** a job card (template placeholders and per-tenant storage where applicable). Configured cards are merged into settings-backed storage when the client supports it.
- **Zowe CLI plugin bridge**: **Zowe CLI plugin packages are not shipped** with the MCP server or VSIX — install the plugins you need in your environment (see **`docs/how-to-add-cli-plugin.md`**). The bridge **discovers** installed plugins and exposes their commands as MCP tools. Restrict which plugins load with **`--cli-plugin-enable`** (standalone CLI) or **`zoweMCP.enabledCliPlugins`** (VS Code); **omit both** to load all **discovered** plugins. Named connection/location profiles: **`--cli-plugin-configuration plugin=file`** or **`zoweMCP.cliPluginConfiguration`**. Passwords are not stored in settings or profile files; use `ZOWE_MCP_PASSWORD_<USER>_<HOST>` env vars as documented. The legacy **`zoweMCP.cliPlugins`** setting was removed — use the new settings or CLI flags instead.
- **CLI plugin tooling**: Metadata-driven YAML, **hot-reload** of plugin configuration, pagination and content windowing for plugin-backed tools, **`valueMap`** parameter mapping, **JSON Schema** for plugin tool definitions, optional **CLI commands YAML generator**, and **pattern-based** error classification (e.g. connection vs retryable).
- **Package name and offline installs**: The npm package is **`@zowe/mcp-server`** (formerly **`zowe-mcp-server`**). Builds use **production-style dependencies** suitable for **airgapped/offline** `npm pack` / install where supported. The VS Code extension **embeds** this package in the VSIX.
- **Zowe Remote SSH SDK**: Native SSH uses **`zowex-sdk` 0.4.0** (replaces the former **`zowe-native-proto-sdk`** package name). **`scripts/sdk-switch.js`** supports switching SDK sources for development.
- **USS home**: **`getUssHome`** resolves the user’s home via **`echo $HOME`** on USS. Heuristic path probing when **`echo $HOME`** was unavailable has been **removed** in favor of the SDK’s **`uss.issueCmd`** support; if home cannot be determined, the server **fails clearly** instead of guessing a path.
- **Local workspace files**: Tools to **upload** and **download** between the client workspace and **data sets**, **USS**, and **job spool** files, with paths constrained to **MCP `roots`** (and related env/fallbacks).

#### VS Code extension only

- **Job card UI**: Elicitation uses one **input box**; paste multiple lines or separate `//` lines with whitespace. Accepted cards are merged into **`zoweMCP.jobCards`** when possible.
- **Settings → MCP server**: Editing **`zoweMCP`** in `settings.json` (or the Settings UI) forwards **job cards**, **native connections** (including legacy **`nativeSystems`**), **native SSH options**, **encodings**, **log level**, and **CLI plugin configuration** to already-connected MCP server processes on the next tick so reads are not stale.
- **Log level**: Log levels are **validated** and **kept in sync** between the extension and the MCP server when you change **`zoweMCP.logLevel`**.
- **Backend setting**: New **`zoweMCP.backend`** selects **`native`** (SSH / Zowe Remote SSH) or **`mock`** (local mock data). Mock mode no longer depends only on an empty native connection list; the mock data directory applies when the backend is **mock**. If you previously relied on “mock when native list is empty,” the extension can **auto-migrate** to `backend: mock` when a mock directory is set and native connections are empty. Changing the backend prompts you to **reload the window**; the status bar resets appropriately.
- **CLI plugin runtime UX**: Updates to **`zoweMCP.cliPluginConfiguration`** are sent to the running MCP server so new profiles can take effect **without** a full restart for that path; the **status bar** can show active CLI plugin connection/location profiles. **Fatal** CLI bridge errors open a notification with **Open Settings** targeted at **`zoweMCP.cliPluginConfiguration`** (no “Generate Mock Data” on those errors). Tools that add or remove named profiles can **persist** back into user settings and globalStorage via server → extension sync.
- **Server spawn reliability**: The MCP server is started with **`process.execPath`** so the correct **Node/Electron** runtime is used inside VS Code.

#### MCP server — remote HTTP and credentials

Applies to **standalone** / **shared** HTTP deployments. See **`docs/mcp-authentication-oauth.md`**, **`docs/roo-or-standalone-mcp.md`**, and related guides.

- **HTTP transport — OAuth and JWT**: Optional **Bearer JWT** validation for **`POST /mcp`**, **OAuth 2.0 protected-resource metadata**, URL/password elicitation for standalone HTTP, and **multi-session** behavior. Configure with environment variables such as **`ZOWE_MCP_JWT_*`**, **`ZOWE_MCP_OAUTH_*`**, **`ZOWE_MCP_PUBLIC_BASE_URL`** as documented.
- **Credentials**: **`ZOWE_MCP_CREDENTIALS`** JSON map for standalone SSH passwords; optional **Vault KV** integration for native credentials where configured.

### Bug fixes

- **Jobs**: Return codes shown with a **`CC` prefix** are handled correctly in validation and progress messages.

### Other

- **Vendor CLI plugin definitions**: Some builds can **ship extra plugin tool YAML** under a **`vendor/`** layout in the VSIX (tool metadata only — **not** the upstream Zowe CLI plugin npm packages). Install the corresponding **Zowe CLI plugins** separately to execute those commands.

## `0.7.0`

### New features and enhancements

- **Data set list detail levels**: `listDatasets` now supports a `detail` parameter (`minimal`, `basic`, `full`) to control response verbosity. Default is `basic`; `minimal` returns only essential fields (dsn, dsorg, dsntype); `full` includes all attributes including dates, SMS classes, and volume serials.
- **Merged `info` into `getContext`**: The `getContext` tool now includes server information (name, version, backend type, available components), replacing the separate `info` tool. One fewer tool call for the AI agent to discover server capabilities.
- **Improved tool descriptions**: Standardized system parameter descriptions across all tools, placed pagination notes after the first sentence for better readability, and expanded z/OS terminology in parameter descriptions to help AI models select correct parameters.
- **Scoped output schemas**: Tool response `_context` is now narrowed per component (datasets, USS, jobs, TSO) so AI clients see only the relevant fields for each tool, reducing noise.

## `0.6.0`

### New features and enhancements

- **SMS allocation parameters**: `createDataset` and `createTempDataset` now accept SMS parameters — `volser`, `dataclass`, `storclass`, and `mgmtclass` — for site-managed storage allocation.
- **Restore migrated data sets**: New `restoreDataset` tool recalls migrated (HSM) data sets.
- **Copy USS files**: New `copyUssFile` tool copies USS files or directories with options for recursive, follow symlinks, preserve attributes, and force.
- **Search context lines**: `searchInDataset` supports `includeContextLines` option to return surrounding lines (±6) for each match, powered by SuperC LPSF.
- **Auto-redeploy Zowe Remote SSH z/OS server**: When the remote z/OS server is outdated (checksum mismatch with the local SDK), the server automatically redeploys and reconnects.
- **Improved tool descriptions**: Dataset creation parameters include expanded z/OS terminology (e.g. "Record Format (RECFM)", "Logical Record Length (LRECL) in bytes") to help AI models select correct parameters.
- **MCP server instructions**: The server sends pagination protocol instructions at initialization so AI clients understand how to page through large results.
- **Generate MCP reference docs**: New `generate-docs` command auto-generates a Markdown reference of all MCP tools, prompts, resources, and resource templates.

## `0.5.0`

### New features and enhancements

- **Status bar**: Active Zowe MCP connection is shown in the VS Code status bar; the extension notifies when the active connection changes.
- **Startup notification**: When no Zowe MCP connections (native or mock) are configured, a notification is shown to help you set up.
- **submitJob wait**: `submitJob` can wait for the job to reach OUTPUT with optional `wait: true` and `timeoutSeconds`; the former `executeJob` flow is merged into `submitJob`.
- **DSN(MEMBER) syntax**: Data set tools accept fully qualified names in the form `USER.DSN(MEMBER)` so you can pass data set and member in a single parameter.
- **Abend handling and CEEDUMP**: When the Zowe Remote SSH z/OS server abends, the MCP server detects it, collects the CEEDUMP to a local file, and notifies the extension; you can open the dump from the notification.
- **Improvement prompt**: New prompt for reflecting on Zowe MCP usage (e.g. in Cursor or Copilot).
- **Reset command**: New command **Zowe MCP: Reset All Settings and State** to clear stored passwords and reset extension state.
- **Zowe Remote SSH**: Extended SSH response timeout for initial connections to allow more time to auto-deploy the z/OS server when it is not yet installed.

## `0.4.0`

### New features and enhancements

- **Cursor IDE support**: The extension automatically registers the Zowe MCP server when used in Cursor, so MCP tools are available without extra setup.
- **MCP output schemas**: All tools now declare structured output schemas so AI clients can validate and use tool responses reliably.
- **Dynamic Zowe Explorer tools**: Open-in-editor tools (data set, USS file, job) are registered when Zowe Explorer is installed or activated; no need to restart the MCP server.
- **Tool-call logging**: Optional logging of full tool request and response (enabled via server option or `ZOWE_MCP_LOG_TOOL_CALLS=1`) for debugging.

## `0.3.0`

### New features and enhancements

- **Zowe Explorer — open in editor**: Open data set members, USS files, and job output in the VS Code editor from MCP tools (e.g. “open this data set in the editor”). Requires Zowe Explorer; profile resolution is cached per system.
- **TSO command tools**: New `runSafeTsoCommand` tool runs TSO commands with safety validation (block/elicit/safe). Dangerous commands are blocked; others may require user confirmation. Output is paginated.
- **Jobs tools**: Submit jobs, get status, list jobs and job files, read and search job output, get JCL, and cancel/hold/release/delete jobs. Job card can be configured per connection (VS Code setting or config file); when JCL has no JOB card, the server prepends it. `executeJob` submits and waits for OUTPUT with configurable timeout.
- **USS (UNIX System Services) tools**: List, read, write, create, and delete USS files; run safe USS commands; temp file/dir helpers; get USS home; change current directory. Paths can be absolute or relative to the current USS directory.
- **Temporary dataset tools**: Create and delete temporary data sets (prefix, unique name, create temp PS, PDS, or PDS/E, delete under prefix) for short-lived workflows.
- **Progress and UX**: MCP progress notifications for long-running operations; progress titles show operation context (e.g. dataset name, TSO command). Mock data presets (minimal, default, large, inventory, pagination) and streaming progress in the extension.
- **Zowe Remote SSH options**: Configurable response timeout for the native SSH backend (CLI, env, or `zoweMCP.nativeResponseTimeout`). Connection locking and request timeouts to avoid hangs.
- **Themes and icons**: Eight color themes — **Zowe Dark (Classic)**, **Zowe Light (Classic)**, **Zowe Dark (Official)**, **Zowe Light (Official)**, **ISPF Classic (Dark)**, **ISPF Green (Dark)**, **ISPF Modern (Dark)**, **ISPF Modern (Light)** — and three file icon themes — **Zowe Mainframe**, **ISPF**, **ISPF Modern**. File type–specific icons for common languages and formats are included.
- **Encoding and search**: Mainframe encoding (EBCDIC) configurable (MVS and USS defaults) via settings or per-system; updates apply at runtime. `searchInDataset` tool to search for text in data sets with options (case, COBOL sequence, comments).
- **Other**: Log level setting no longer exposes critical/alert/emergency. Improved singular/plural wording in tool messages. Standardized “data set” terminology in docs and prompts.

## `0.2.0`

### Breaking changes

- **Setting renamed**: `zoweMCP.nativeSystems` has been renamed to `zoweMCP.nativeConnections`. The extension migrates existing values from the old key to the new key on first read (so your connections are preserved). Update any scripts or docs that reference the old name.
- **Pipe event renamed**: The event sent from the extension to the server when the connection list changes is now `connections-update` (payload: `{ connections: string[] }`) instead of `systems-update` (`{ systems: string[] }`). Server and extension both use the new event.

### New features and enhancements

- **Connection vs system terminology**: Settings and tool outputs now distinguish **connections** (user@host — what you configure) from **z/OS systems** (hosts). You can have multiple connections to the same system. `listSystems` returns each system with an optional `connections` list; `getContext` includes `activeConnection` (user@host). The `system` parameter in tools accepts a host or a connection spec (user@host); when multiple connections exist for a host, you must pass the connection spec or the tool fails with valid values.
- **VS Code settings renamed to `zoweMCP.*`**: All extension settings now use the `zoweMCP` prefix (e.g. `zoweMCP.nativeConnections`, `zoweMCP.mockDataDirectory`, `zoweMCP.logLevel`). Existing configurations using the old names must be updated.
- **Zowe Remote SSH server options**: New settings to control the remote z/OS server — install path (`zoweMCP.zoweNativeServerPath`) and optional auto-install when the server is not found (`zoweMCP.installZoweNativeServerAutomatically`). Changes are sent to the MCP server and apply to future connections.
- **Default HTTP port**: When using the HTTP transport, the default port is now **7542** (Zowe 75xx range).
- **Documentation**: Copilot setup guide added to the repo.

## `0.1.0`

### New features and enhancements

- Initial release. Registers the Zowe MCP server so AI assistants (e.g. GitHub Copilot Chat) can use z/OS tools for data sets.
- Native (SSH) connection to z/OS: add systems in **Native Systems** (e.g. `USERID@host`) and enter your password when prompted; passwords are stored in VS Code Secret Storage.
- Mock mode: try the tools without a mainframe. Use the **Zowe MCP: Generate Mock Data** command to create mock data, or set the Mock Data Directory in settings.
