<!-- markdownlint-disable MD024 -->

# Change Log

All notable, user-facing changes to Zowe MCP (the `@zowe/mcp-server` package and
the repository as a whole) are documented in this file. Per-component history
for the VS Code extension lives in
[`packages/zowe-mcp-vscode/CHANGELOG.md`](packages/zowe-mcp-vscode/CHANGELOG.md).

Add an entry under **Unreleased** in the same PR that makes the change. PRs that
don't warrant an entry (CI, chores, internal refactors, docs-only) can carry the
`no-changelog` label instead — see
[CONTRIBUTING.md](CONTRIBUTING.md#continuous-integration--branch-protection).

## [Unreleased]

### Added

- `docs/tools-list.json`: the server's `tools/list`, `prompts/list`, `resources/list` and `resources/templates/list` results as JSON (full capability tier, including the bundled Db2 CLI plugin tools), for clients and reviewers that need the complete input and output schemas. `generate-docs` writes it next to `docs/mcp-reference.md` (`--tools-list <path>` to change the location), and CI fails when it is out of date.

## [0.11.0] - 2026-12-17

### Added

- New `display` tool, available from capability tier `read`: runs a z/OS operator `DISPLAY` console command (e.g. `D IPLINFO`). This enables users with only `read`-level access to view system information. Operands are validated against an allowlist, `consoleName` is limited to 1-8 EMCS-name characters (also for `runConsoleCommand`), and a command z/OS rejects as invalid (`IEE305I`, `IEE453I`) is returned as a tool error. Console error guidance now refers to `zoa` (named `zoweax` before zowex 1.0).
- Added the `queryTso` tool, available at capability tier `read`: runs read-only TSO query commands (`LISTUSER`, `LISTGRP`, `LISTDSD`, `RLIST`, `SEARCH`, `LISTDS`, `LISTALC`, `LISTCAT`, `LISTBC`, `STATUS`, `TIME`, `HELP`, and their TSO abbreviations) without a confirmation prompt. The command is restricted to a fixed set of query verbs and a character allowlist (no `;`, newlines, or shell metacharacters), and must also be classified safe by the shared TSO safety patterns. The RACF query commands `LISTGRP`, `LISTDSD`, `RLIST`, and `SEARCH` were added to the safe list (see below for the forms that still require approval), so `runSafeTsoCommand` at tier `full` now runs them without prompting too. Approval is still required for RACF command direction (`AT`/`ONLYAT` and their abbreviations, which send the command to another node or user and write an `RRSFLIST` data set), `SEARCH` with the `CLIST` operand (matched only as a top-level keyword, so `SEARCH MASK(SYS1.CLIST)` is allowed), and `LISTCAT OUTFILE`/`OFILE`. When `queryTso` refuses a command, the error includes the reason. RACF output is limited to what the signed-in user is authorized to see.
- Enabled the `runConsoleCommand` tool (z/OS operator console commands) at capability tier `full`. Requires zowex 0.9.0+ on the host and the separately installed APF-authorized `zoweax` binary; each command is authorized by the site ESM (OPERCMDS). Safe DISPLAY commands run directly, state-changing commands require user confirmation via elicitation, and system-stopping commands are blocked. Failures map to actionable guidance (server too old, zoweax missing, not authorized).
- New `listParmlib` tool: lists the PARMLIB concatenation (the data sets searched for system parameter members like IEASYSxx), modeled on `listProclib` (`{ dsn }` entries, list-paginated). Requires the 0.9.0-nightly-2026-09-02+ SDK build.
- Binary (base64, no-conversion) transfer on `readDataset`, `writeDataset`, `readUssFile`, and `writeUssFile` via a new optional `binary` input: reads return `data.contentBase64`, writes take `contentBase64` instead of `lines`. For non-text content (tersed files, load modules) that the UTF-8/EBCDIC text path would corrupt. Binary dataset writes require a preallocated target. Note that the z/OS server writes the byte stream as fixed-length records, NUL-pads the last record, and does not preserve the target's RECFM/LRECL (validated on a real z/OS: an FB/1024 sequential data set came back FB/80 after a binary write) — the bytes read back through `readDataset` are exact, but re-check the DCB attributes if another z/OS program consumes the data set. USS binary transfer is byte-exact with no such caveat.

### Changed

- HTTP servers using JWT authentication now require passwords for native
  SSH connections. They no longer use SSH client keys from the server
  account. Local stdio sessions still support SSH keys.
- HTTP JWT sessions save CLI plugin profiles per signed-in user and leave
  startup configuration files unchanged. Other windows pick up edits on
  their next CLI operation. Set `ZOWE_MCP_TENANT_STORE_DIR` to enable edits.
- Update the bundled Zowe Remote SSH SDK to support the upstream rename from zowex to zo. The mock z/OS host currently rejects the new executable name, causing server startup and version checks to fail. This change supports zo while preserving compatibility with older zowex clients.
- Bundled zowex SDK pin moved to the 0.9.0 nightly (2026-08-25): brings the `consoleCommand` JSON-RPC support and the slimmed APF-authorized `zoweax` companion; hosts running older auto-deployed servers are redeployed on next connect. Also fixed the `sdk-switch.js nightly` resolver picking stale pre-rename artifacts (lexical sort) — it now filters to the current package name and sorts by datestamp.
- Bundled zowex SDK pin moved to the 0.9.0 nightly (2026-09-04). Also fixed `sdk-switch.js` recording the wrong version in `resources/zowex-pin.json`: it read the tarball's `package.json` with `tar --include=`, a bsdtar-only flag that GNU tar rejects outright, and the failure was swallowed so the function silently returned its fallback. Pins generated on CI therefore recorded `"version": "nightly"` and derived the doubled filename `zowe-zowex-for-zowe-sdk-nightly-nightly-<datestamp>.tgz`, while pins written on macOS were correct. It now extracts to stdout (`tar -xzOf`), which works on both, and warns instead of falling back silently. Also cleared the three CodeQL findings standing against `scripts/sdk-switch.js`: the tarball is read via `execFileSync` with an argument list so the path never reaches a shell, command-line arguments (version, PR number, branch name) are validated against an allow-list before being interpolated into any shell command, and `removeSdkIntegrityFromLockfile` no longer checks the lockfile's existence before reading it (a check-then-use file-system race) — it reads and treats `ENOENT` as "nothing to do".
- Console command elicitation (dormant tool) brought to parity with TSO: client-capability pre-check, form mode, and a required boolean confirmation.
- **The `@zowe/mcp-server` npm package is now bundled with esbuild.** Its production dependencies are compiled into `dist/` instead of being shipped as a full `node_modules` tree, so the published package drops from 26.6 MB to 8.2 MB packed (76.6 MB to 25.1 MB unpacked, 10,456 to 4,846 files). Installing offline takes 3.8 s instead of 13.5 s and the server reaches `tools/list` in ~210 ms instead of ~340 ms. `main`, `types`, and `bin` still point at `dist/index.js`, and the package remains self-contained for airgapped installs (`bundledDependencies`); only packages that cannot be bundled — `ssh2`, `hardstop-patterns`, `@zowe/zowex-for-zowe-sdk`, and the two packages zowex itself requires at runtime (`@zowe/imperative`, `@zowe/zos-uss-for-zowe-sdk`) — remain as real dependencies.
- Optional native dependencies are no longer shipped in the npm package (`npm install --omit=optional` at pack time). This drops `russh` (33 MB of prebuilt binaries for seven platforms, reachable only through zowex's `useNativeSsh` transport, which Zowe MCP never enables) and ssh2's optional `cpu-features`/`nan` accelerator. The default ssh2 transport is unaffected; enabling `useNativeSsh` in a future release would require restoring `russh`.
- Console authorization failures now distinguish the security-product cases instead of only matching "not authorized": an ESM profile denial (IEE345I `AUTHORITY INVALID, FAILED BY SECURITY PRODUCT`) asks for a permit on the matching `MVS.*` OPERCMDS profile, a no-profile-matched denial (`FAILED BY MVS`) asks for the profile to be defined, and a SAF console-activation denial (`service_rc 12`) points at `MVS.MCSOPER.<console-name>`. Each says not to retry until access is granted.
- Hardened the console command safety patterns (dormant tool): official abbreviations (`V`, `C`, `E`, `RO`, `K`, `T`, `M`, `U`, `G`, `I`), `DUMP`, `SLIP`, `CONFIG`/`CF`, dump/page management (`CHNGDUMP`/`CD`, `DUMPDS`/`DD`, `PAGEADD`/`PA`, `PAGEDEL`/`PD`, `IOACTION`/`IO`), and WTOR replies elicit confirmation; the SET pattern now also covers `SETPROG`/`SETXCF`/`SETSMF` and friends; system-stopping commands smuggled through `ROUTE` are blocked — including a routed `VARY XCF,...,OFFLINE` (sysplex partitioning) and the `RO T=nnn,...` and `RO (SYS1,SYS2),...` operand forms, which previously downgraded to a confirmation prompt.
- **Much faster installs: esbuild-bundled VSIX and slimmer npm tarball.** The
  VS Code extension no longer ships a full `npm install` of every production
  dependency (25,521 files, 172 MB unpacked): the extension host and the MCP
  server are now esbuild-bundled, with only native-binding packages (`ssh2`,
  `@zowe/zowex-for-zowe-sdk`) and `hardstop-patterns` kept as real
  `node_modules`, and files Node never loads at runtime (TypeScript sources,
  typings, sourcemaps, docs) pruned from what remains. The VSIX drops to
  7,575 files / 27 MB, which cuts install time substantially, especially on
  Windows. The `@zowe/mcp-server` release tarball gets the same pruning
  (minus `.mjs` files, which its unbundled ESM build still loads), shrinking
  it from ~19,000 to ~10,300 files. ([#54](https://github.com/zowe/zowe-mcp/issues/54))
- Bundled zowex SDK pin moved to the 1.1.0 nightly (2026-11-16). This build
  needs `@zowe/zos-uss-for-zowe-sdk` 8.42.0 or later, so the lockfile now
  resolves 8.43.0, which requires Node.js 22.11.0 or later.
- Updated `@zowe/zowex-for-zowe-sdk` to the published `1.2.2` release.
  Normal installs and CI use the npm lockfile. Weekly builds still test
  upstream nightlies. The SDK checks SSH server host keys against the MCP
  account's `~/.ssh/known_hosts` before authenticating.

### Fixed

- If a tenant file is unreadable, the server preserves it and reports
  recovery steps in `getContext`. The affected session can use startup
  defaults, and `submitJob` warns when an elicited job card stays in memory.
- **Unauthenticated crash on the HTTP transport.** `startHttp` kept its active
  sessions in a plain object indexed by the client-supplied `mcp-session-id`
  header, so a request carrying `mcp-session-id: __proto__` (or `constructor`,
  `toString`) matched an inherited property, took the known-session branch, and
  crashed the request on an `undefined` transport. All three `/mcp` endpoints
  (POST, GET, DELETE) were affected, and no valid token was needed to trigger
  it. This was a denial of service, not an authentication bypass — an inherited
  entry can never resolve to a real transport, and JWT verification was
  unaffected. Sessions are now held in a `Map`.
- **Data set patterns containing `$` never matched** in the mock backend's
  `matchPattern`. Pattern qualifiers were interpolated into a regular expression
  with only `*` translated, leaving every other metacharacter live, so the `$`
  in a perfectly legal qualifier such as `SYS1.A$B` compiled to an
  end-of-string anchor. Qualifiers are now escaped before the wildcard is
  translated, which also stops qualifiers containing `(`, `[`, or `+` from
  throwing or silently changing the match.
- Generated temp data set qualifiers were drawn with a biased modulo (`% 26` /
  `% 36` over a random byte), skewing them toward earlier letters and slightly
  raising the collision rate. They are now sampled uniformly.
- Connection profiles written by the evals harness, which can contain
  credentials, were written to a predictably named file directly under a
  world-readable temp directory. They now go into a per-run private (0700)
  directory with 0600 permissions.
- Hardened three smaller paths flagged by CodeQL: keys arriving from the MCP
  server are validated before indexing the VS Code settings objects they are
  merged into, the mock host's `Authorization: Basic` parser no longer uses a
  regular expression with ambiguous backtracking, and the docs generator now
  escapes backslashes as well as quotes when quoting YAML strings.
  ([#109](https://github.com/zowe/zowe-mcp/issues/109))
- The `mock-zos` subcommands no longer also start the stdio MCP server, so
  their output has no MCP startup notifications.
  ([#161](https://github.com/zowe/zowe-mcp/issues/161))
- Opening data sets, USS files, and jobs in Zowe Explorer now uses Explorer's
  configured profiles without requiring the Zowe CLI. Profiles matching the
  target system take precedence over Explorer's default.
  ([#124](https://github.com/zowe/zowe-mcp/issues/124))

- **Cleared three production dependency advisories** published on 2026-10-20
  that fail the `audit` gate on `main`: `hono` 4.13.7 → 4.13.13 (moderate:
  `serveStatic` decodes the request path twice, letting static paths bypass
  middleware; reached through `@modelcontextprotocol/sdk`), `markdown-it`
  14.3.2 → 14.3.3 (high: quadratic-time denial of service in link reference
  definitions and inline HTML; reached through `@zowe/imperative`), and
  `sanitize-html` 2.17.7 → 2.18.1 (moderate: `<noscript>` content, SMIL
  namespace-prefix and `meta http-equiv=refresh` URL bypasses; reached through
  `@zowe/imperative`). Transitive upgrades only; no direct dependency ranges
  changed.
- **Cleared the remaining production dependency advisories** failing the `audit`
  gate: `body-parser` → 2.4.0 (high, via `express`), `undici` → 7.30.1 (high, via
  `@ai-sdk/provider-utils`), `zod` → 4.6.7 (high), `@hono/node-server` → 2.1.5,
  `fast-uri` → 3.1.9, `ip-address` → 10.7.5 and `qs` → 6.17.1 (moderate).
  Lockfile only; no dependency ranges changed.
- Updated production dependencies to address the MCP SDK OAuth credential
  disclosure, proxy-address IP spoofing, and source-map denial-of-service
  advisories. The MCP SDK minimum is now 1.32.1 for the server and eval runner.
- Fatal `call-tool` failures now log the error message and stack instead of an
  empty object, making connection and authentication failures diagnosable.
- Certificate tool errors now name SAF codes `productReturnCode`/`productReasonCode`,
  matching successful responses. A failing call (for example `showCertificate` on a
  missing label) used to pass the SDK's `esmReturnCode`/`esmReasonCode` keys through
  in the error details. ([#70](https://github.com/zowe/zowe-mcp/issues/70))
- The `mock-zos` daemon now recognizes the `zo` server binary that zowex SDK 1.0
  starts (the SDK renamed it from `zowex`), so an SDK 1.0 client no longer gets
  `Server not found` from the mock. This is what had failed the nightly SDK
  workflow since 2026-09-05. On Windows the daemon also reports the installed SDK's
  version instead of `0.0.0`, which had made every connection redeploy the server.
  ([#131](https://github.com/zowe/zowe-mcp/pull/131))
- **Cleared three production dependency advisories** that had been failing the
  `audit` gate on `main` since 2026-09-02 and therefore blocking every PR:
  `fast-uri` 3.1.5 → 3.1.7 (high — host confusion and SSRF via IDN/IPv6/percent-decoding
  handling, reached through `ajv`), `sanitize-html` 2.17.6 → 2.17.7 (moderate — stored
  XSS via SVG SMIL URI-list scheme-policy bypass, reached through `@zowe/imperative`),
  and `qs` 6.15.2 → 6.16.0 (moderate — array-limit bypass and DoS via attacker-controlled
  `isBuffer`, reached through `express`). Transitive upgrades only; no direct dependency
  ranges changed.
- **`generate-docs` could crash outside the monorepo.** `markdown-table-prettify`
  was loaded through an undeclared (phantom) dependency that only resolved via
  monorepo hoisting; it is now a declared dependency and statically bundled, so
  the `generate-docs` subcommand works from the installed VSIX and tarball.
- **The Zowe MCP slides deck (`presentations/zowe-mcp/zowe-mcp-slides.pdf`) is
  built in CI instead of being a committed binary.** It previously depended on
  the releaser exporting it locally with Slidev, which fails off the corporate
  VPN because `playwright-chromium`'s postinstall download 403s through a
  Broadcom Artifactory mirror, and nothing validated the deck before release.
  A new `scripts/build-slides.sh` (`npm run build:slides`) is now the single
  build path for both a new CI `slides` job (runs on changes under
  `presentations/` and on every release PR, so a broken deck fails a PR rather
  than a release) and `scripts/package-release.sh`, which builds the PDF on
  demand when packaging a release.
  (zowe-mcp#66, finding 4 — [#66](https://github.com/zowe/zowe-mcp/issues/66))
- **A prerelease run now says what it leaves behind.** The post-release
  development-version bump PR is deliberately skipped for prereleases, which
  left `main` parked on `-rc.N` with nothing prompting the follow-up. The
  release job now writes both owed follow-ups (move `main` off the rc; delete
  the rc tag/release if it was a rehearsal) to its job summary.
  (zowe-mcp#66, finding 3 — [#66](https://github.com/zowe/zowe-mcp/issues/66))

## [0.10.0] - 2026-08-13

### Added

- **Copilot Chat e2e: VS Code 1.132 compatibility.** The apparent 1.132
  "Agent Host breaks `code chat`" regression was root-caused to the fake
  model server advertising `context_length: 4096`, which the bundled Copilot
  Chat 0.60.0 turns into a zero prompt-token budget (input budget =
  `context_length − min(4096, context_length/2)`), silently killing every
  turn. The fake server now advertises 32768; e2e profiles additionally pin
  `chat.agentHost.enabled: false` (the classic-panel routing is
  experiment-controlled) and seed `chat.byokUtilityModelDefault: mainAgent`
  for 0.60.0's BYOK utility-model side-flows. S1–S3 pass unmodified on
  1.132.0 (and still on 1.126); the CI pin moves to 1.132.0. Full
  investigation notes (Agent Host routing internals, MCP-forwarding into
  agent sessions, and a working Playwright panel-typing fallback) in
  `docs/vscode-132-agent-host-investigation.md`.

- **End-to-end Copilot Chat testing** (`packages/zowe-mcp-e2e`): a scripted
  harness that drives a from-scratch, isolated VS Code instance with the built
  extension installed, a BYOK model configured with no GitHub sign-in (VS Code
  1.122+), and real Copilot agent-mode tool calls flowing through the MCP
  server into a mock z/OS backend — including the full native SSH path against
  the mock z/OS host. A deterministic fake LLM (Ollama/OpenAI-compatible)
  makes the suite hermetic for CI (`copilot-e2e` workflow); an env-gated
  variant runs against a real local Ollama model. Screenshots of the rendered
  chat response are preserved on every run.
- **Native-backend coverage against the mock z/OS host over MCP stdio**
  (`native-mock-zos-stdio.e2e.test.ts`): the production zowex/ssh2 path is now
  exercised in the default test run without requiring a real LPAR.
- **SSH key authentication** for the native (Zowe Remote SSH / zowex) backend, preferred
  over passwords and requiring no Zowe MCP configuration. Uses a `~/.ssh/config`
  `IdentityFile` or a default `~/.ssh/id_*` key; falls back to the existing password flow
  when no usable key is found or the key is rejected, so existing password users are
  unaffected. Resolution order: SSH key → password env → Vault KV → interactive prompt.
  New VS Code setting `zoweMCP.preferSshKey` (default on). See the README's
  "Authentication (in order of preference)" section for details.

### Fixed

- **`listMembers` did not return ISPF statistics**, so the AI would incorrectly report
  "no ISPF statistics recorded" for members that actually have them (e.g. asking who
  last updated a member). The native backend now requests attributes from the
  underlying `listDsMembers` RPC and returns them (`user`, `version`, `modLevel`,
  `createdDate`, `modifiedDate`, `modifiedTime`, `currentRecords`, `initialRecords`,
  `modifiedRecords`, `sclm`) alongside the member name; fields are omitted for members
  with no ISPF stats recorded. Fixes #69.

- **Claude Code headless smoke suite** (`npm run smoke:claude-code`): an opt-in 13-case
  integration smoke that drives the real `claude` CLI (`claude -p --output-format
  stream-json`) against the MCP server with mock z/OS data — the real client, its real
  system prompt, and its real tool-orchestration loop. Reuses existing eval questions and
  assertions; intended for pre-release/nightly runs, not per-commit. See
  [`packages/zowe-mcp-evals/README.md`](packages/zowe-mcp-evals/README.md).

### Fixed

- **Release pipeline hardening from the v0.10.0-rc.1 rehearsal** (findings in
  [#66](https://github.com/zowe/zowe-mcp/issues/66)): the version is passed to
  Octorelease explicitly instead of being inferred from `git describe` (which
  yielded `v0.0.0` — no release tag is an ancestor of `main`), the published
  release gets an explicit title, `set-version.js` now syncs
  `package-lock.json`, and release PRs validate the release-notes heading in CI
  instead of failing the publish after the merge.

- **Certificate tools reported empty SAF return codes.** zowex#1079 renamed the
  SDK's `SafReturns.racfReturnCode`/`racfReasonCode` to
  `esmReturnCode`/`esmReasonCode` (vendor-neutral, since the codes apply to ACF2
  and Top Secret too). The native backend still read the old names, so
  `safReturnCodes.productReturnCode` and `productReasonCode` came back
  `undefined` on every certificate action that carried SAF codes. The backend now
  sources these types from the SDK rather than mirroring them by hand, so a
  future upstream rename fails the build instead of silently emptying the field.

- **`exportCertificate` accepted `format: "p12"` without a passphrase**, which
  the z/OS side then rejected with an opaque error. The tool now validates it up
  front and says which parameter is missing.

- **Mock z/OS host compatibility with zowex SDK 0.7.1**: the RPC ready payload
  now reports a server `version` (resolved dynamically from the installed SDK),
  the SFTP subsystem uses ssh2's dedicated `'sftp'` event (previously the
  `server.pax.Z` install/redeploy handshake hung forever), and the exec router
  recognizes `cd '<dir>' ; pax ...` command wrapping.

### Changed

- **The zowex SDK tarball is no longer committed to the repository.**
  `resources/zowex-pin.json` records the exact build (URL, SHA-256, datestamp,
  upstream commit) and `scripts/sdk-switch.js pin` stages it on demand,
  verifying the checksum. Regular CI builds against that pin; the nightly
  workflow keeps floating on the newest upstream build and opens a pin-bump PR
  when it passes. Release artifacts now include the SDK tarball itself plus a
  `zowex-provenance.json`, so a published version stays reproducible after
  upstream prunes its nightly snapshots (~6 weeks). The `sdk-switch.js fallback`
  mode is gone — `pin` replaces it.

- **Releases are now built and published by CI** via a reviewed release PR —
  see [docs/release-process.md](docs/release-process.md). The manual
  `release-vsix` script has been replaced by `ci:package-release`
  (build/package only; CI owns tagging and publishing).
- **Session default: first configured system instead of an error.** When a tool
  is called with no `system` parameter and no active system, the server now
  defaults to the first configured connection instead of erroring, so the first
  tool call "just works." The response context reports which system was used.
  Set `ZOWE_MCP_REQUIRE_EXPLICIT_SYSTEM=1` to restore the old behavior of
  requiring an explicit system — recommended for multi-environment deployments
  (e.g. dev vs prod) where silently defaulting could target the wrong system.
- **Data trust boundary directive added to server instructions by default.**
  Tool-result content — data set/USS contents, job output, search results, and
  console output — is now explicitly marked as untrusted data, as a
  defense-in-depth measure against prompt injection carried through mainframe
  content. Set `ZOWE_MCP_DATA_MARKING=0` to omit the directive (used for A/B
  evals of its effect on injection resistance).
- **Existing `zowex` on `$PATH` is now preferred over deploying a private copy.**
  When the native (Zowe Remote SSH) backend needs to install its server, it now
  checks the user's `$PATH` first (e.g. an admin-managed system-wide install)
  and uses that if it's executable, connecting to it directly instead of
  uploading a new copy. Falls back to the normal deploy if nothing usable is
  found on `$PATH` or connecting to it fails.

### Fixed

- **Zowe Remote SSH server deploy could silently corrupt when the deploy
  directory ran out of space**, producing a cryptic z/OS SE06 abend
  (`IEW4006I ... MODULE HAS BEEN TRUNCATED`) the next time zowex ran, instead
  of a clear error at deploy time. Deploy now probes for real, writable space
  before uploading — a `df` free-space check is not reliable on zFS, which can
  auto-grow — and smoke-tests the binary immediately after install. A detected
  truncation now triggers an automatic redeploy with an actionable message
  instead of an opaque abend.
