#!/usr/bin/env node
/*
 * This program and the accompanying materials are made available under the terms of the
 * Eclipse Public License v2.0 which accompanies this distribution, and is available at
 * https://www.eclipse.org/legal/epl-v20.html
 *
 * SPDX-License-Identifier: EPL-2.0
 *
 * Copyright Contributors to the Zowe Project.
 *
 */
/**
 * Switch the zowex-sdk dependency (Zowe Remote SSH SDK; formerly zowe-native-proto-sdk).
 *
 * Published releases are exact npm dependencies. Development builds use
 * gitignored tarballs in resources/ and a temporary file: dependency.
 *
 * Usage:
 *   node scripts/sdk-switch.js release [version]
 *     Latest (or specific) release from the configured npm registry.
 *
 *   node scripts/sdk-switch.js nightly
 *     Latest nightly SDK from Artifactory libs-snapshot-local.
 *     Falls back to the latest successful Build workflow on main.
 *
 *   node scripts/sdk-switch.js pr <pr-number>
 *     Downloads the SDK artifact from the PR's Build workflow run.
 *
 *   node scripts/sdk-switch.js branch <branch-name>
 *     Downloads the SDK artifact from the latest successful Build workflow run.
 *
 *   node scripts/sdk-switch.js local <path>
 *     Uses a local .tgz file or a zowex repo directory (clone of https://github.com/zowe/zowex).
 *     If a directory is given, looks for a pre-built .tgz in dist/.
 *
 */

const fs = require('fs');
const path = require('path');
const { execSync, execFileSync } = require('child_process');

const repoRoot = path.resolve(__dirname, '..');
const serverPkgPath = path.join(repoRoot, 'packages', 'zowe-mcp-server', 'package.json');
const resourcesDir = path.join(repoRoot, 'resources');
/** GitHub repo for Zowe Remote SSH (zowex); formerly zowe/zowe-native-proto. */
const ZOWEX_REPO = 'zowe/zowex';
/** npm package name of the SDK (renamed from `zowex-sdk` in 0.6.0). */
const PKG_NAME = '@zowe/zowex-for-zowe-sdk';
/**
 * Name of the SDK artifact produced by the upstream zowe/zowex Build workflow
 * and the Artifactory snapshot tarball prefix. This is controlled by the
 * upstream repo and is independent of the npm package name above.
 */
const ARTIFACT_NAME = 'zowex-sdk';
/** Nightly SDK snapshots (repo path renamed from zowe-native-proto to zowex). */
const ARTIFACTORY_SNAPSHOT_BASE =
  'https://zowe.jfrog.io/artifactory/libs-snapshot-local/org/zowe/zowex/SDK/Nightly';

/** Canonical filename for the SDK tarball in resources/. */
function sdkTgzFilename(version) {
  return `zowe-zowex-for-zowe-sdk-${version}.tgz`;
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function readServerPkg() {
  return JSON.parse(fs.readFileSync(serverPkgPath, 'utf8'));
}

function writeServerPkg(data) {
  fs.writeFileSync(serverPkgPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function run(cmd, opts) {
  return execSync(cmd, {
    encoding: 'utf8',
    cwd: repoRoot,
    shell: true,
    ...opts,
  }).trim();
}

/**
 * Validate a value that came from the command line before it is interpolated into a
 * shell command. Rejects anything outside the allowed shape rather than trying to
 * escape it, so shell metacharacters can never reach `run()`.
 */
function requireSafeArg(value, pattern, label) {
  if (pattern.test(value)) return value;
  console.error('Invalid %s: %s', label, JSON.stringify(value));
  process.exit(1);
}

function setDependency(value) {
  const pkg = readServerPkg();
  pkg.dependencies[PKG_NAME] = value;
  writeServerPkg(pkg);
  console.log('Set packages/zowe-mcp-server dependencies.%s = %s', PKG_NAME, value);
}

// Local builds can replace a tarball without changing its filename. Keep
// integrity checks intact for the published SDK and all registry dependencies.
function clearLocalSdkIntegrity() {
  const lockPath = path.join(repoRoot, 'package-lock.json');
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (key.endsWith(`/${PKG_NAME}`) && entry.resolved?.startsWith('file:')) {
      delete entry.integrity;
    }
  }
  fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n');
}

function removeInstalledSdk() {
  const installed = path.join(repoRoot, 'node_modules', PKG_NAME);
  if (fs.existsSync(installed)) {
    fs.rmSync(installed, { recursive: true });
    console.log('Removed cached %s from node_modules', PKG_NAME);
  }
}

function npmInstall() {
  removeInstalledSdk();
  console.log('Running npm install...');
  execSync('npm install --ignore-scripts', {
    cwd: repoRoot,
    stdio: 'inherit',
    shell: true,
  });
}

/**
 * Read the version from a tarball by extracting its package.json to stdout.
 * Uses `execFileSync('tar', ['-xzOf', tgzPath, 'package/package.json'])` (the `-O` flag extracts
 * to stdout) rather than `--include`, which is a bsdtar/libarchive-only flag: GNU tar (e.g.
 * ubuntu CI runners) rejects it outright, so extracting to stdout is what actually works on both.
 * Passing the path as an argv element (not a shell string) also means it is never parsed by a
 * shell, so it is safe even if the path contains shell metacharacters.
 * Returns the version string, or the provided fallback if it could not be read (in which case a
 * warning is printed to stderr, since a silently-used fallback is exactly what hid the bug this
 * function used to have).
 */
function readVersionFromTgz(tgzPath, fallback) {
  try {
    const pkgJsonText = execFileSync('tar', ['-xzOf', tgzPath, 'package/package.json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const pkg = JSON.parse(pkgJsonText);
    if (pkg.version) return pkg.version;
  } catch {
    // fall through
  }
  console.warn(
    'Could not read the version from %s; falling back to %s',
    tgzPath,
    JSON.stringify(fallback)
  );
  return fallback;
}

// Only unpublished builds need a file: dependency.
function installSdkToResources(srcTgzPath, version, label) {
  if (!fs.existsSync(resourcesDir)) {
    fs.mkdirSync(resourcesDir, { recursive: true });
  }

  const filename = sdkTgzFilename(version);
  const dest = path.join(resourcesDir, filename);

  if (path.resolve(srcTgzPath) !== path.resolve(dest)) {
    fs.copyFileSync(srcTgzPath, dest);
  }
  console.log('SDK tarball: %s', dest);

  const relPath = `file:../../resources/${filename}`;
  setDependency(relPath);
  npmInstall();
  clearLocalSdkIntegrity();
  console.log('\nSDK switched to %s: %s', label, dest);
  return dest;
}

/**
 * Find the SDK artifact ID from a GitHub Actions workflow run.
 */
function findSdkArtifactFromRun(runId) {
  const artifactsJson = run(
    `gh api repos/${ZOWEX_REPO}/actions/runs/${runId}/artifacts --jq '.artifacts[] | select(.name == "${ARTIFACT_NAME}") | .id'`
  );
  if (!artifactsJson) {
    return null;
  }
  return artifactsJson.split('\n')[0];
}

/**
 * Download a GitHub Actions artifact by ID, extract the tgz, install to resources/.
 */
function downloadAndInstallGhArtifact(artifactId, label) {
  const tmpDir = path.join(repoRoot, '.sdk-download-tmp');
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  const zipPath = path.join(tmpDir, 'artifact.zip');
  console.log('Downloading artifact %s...', artifactId);
  run(`gh api repos/${ZOWEX_REPO}/actions/artifacts/${artifactId}/zip > "${zipPath}"`);

  run(`unzip -o "${zipPath}" -d "${tmpDir}"`);
  fs.unlinkSync(zipPath);

  const tgz = findTgzInDir(tmpDir);
  const tgzPath = path.join(tmpDir, tgz);
  const version = readVersionFromTgz(
    tgzPath,
    tgz
      .replace(/^(zowe-zowex-for-zowe-sdk|zowex-sdk|zowe-native-proto-sdk)-/, '')
      .replace(/\.tgz$/, '')
  );

  installSdkToResources(tgzPath, version, label);
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

function findTgzInDir(dir) {
  const files = fs.readdirSync(dir);
  const tgz = files.find(f => f.endsWith('.tgz'));
  if (!tgz) {
    console.error('No .tgz file found in %s. Contents: %s', dir, files.join(', '));
    process.exit(1);
  }
  return tgz;
}

/**
 * Find the latest successful Build workflow run for a branch and event type.
 */
function findSuccessfulBuildRun(branch, event) {
  const json = run(
    `gh api "repos/${ZOWEX_REPO}/actions/workflows/build.yml/runs?branch=${branch}&event=${event}&status=success&per_page=1" --jq '.workflow_runs[0] | [.id, .head_sha, .created_at] | @tsv'`
  );
  if (!json || json === 'null') return null;
  const parts = json.split('\t');
  if (!parts[0] || parts[0] === 'null') return null;
  return { id: parts[0], sha: parts[1], date: parts[2], event };
}

// ---------------------------------------------------------------------------
// Mode: release [version]
// ---------------------------------------------------------------------------

function handleRelease(version = 'latest') {
  requireSafeArg(version, /^[A-Za-z0-9.+_-]+$/, 'version');
  // Name the package explicitly so npm replaces a same-version local tarball
  // with the registry URL and integrity digest in package-lock.json.
  execSync(
    `npm install --ignore-scripts --package-lock-only --save-exact -w @zowe/mcp-server ${PKG_NAME}@${version}`,
    { cwd: repoRoot, stdio: 'inherit' }
  );
  // Custom CI runs start from a clean checkout and need all workspaces.
  npmInstall();
}

// ---------------------------------------------------------------------------
// Mode: nightly
// ---------------------------------------------------------------------------

function handleNightly() {
  console.log('Looking for latest nightly SDK on Artifactory...');
  if (tryArtifactoryNightly()) return;
  console.log('No nightly SDK found on Artifactory, falling back to GitHub Actions (main)...');
  handleBranch('main');
}

function tryArtifactoryNightly() {
  try {
    // Current package name only (the folder still holds stale pre-rename
    // `zowex-sdk-*` files, which sort lexically AFTER `zowe-zowex-*`), and
    // sort by the trailing datestamp, not the whole name (version segments
    // sort wrong lexically: 0.10.0 < 0.9.0).
    const listJson = run(
      `curl -sf "${ARTIFACTORY_SNAPSHOT_BASE}/" 2>/dev/null | grep -oE 'href="(zowe-zowex-for-zowe-sdk-[^"]+\\.tgz)"' | sed 's/href="//;s/"//' | sed -E 's/^.*-([0-9]{4}-[0-9]{2}-[0-9]{2}-[0-9]{6})\\.tgz$/\\1 &/' | sort | tail -1 | cut -d' ' -f2`
    );

    if (!listJson) return false;

    const tgzName = listJson.trim();
    if (!tgzName.endsWith('.tgz')) return false;

    console.log('Found nightly SDK: %s', tgzName);
    const url = `${ARTIFACTORY_SNAPSHOT_BASE}/${tgzName}`;

    const tmpDir = path.join(repoRoot, '.sdk-download-tmp');
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.mkdirSync(tmpDir, { recursive: true });

    const tmpDest = path.join(tmpDir, tgzName);
    console.log('Downloading %s...', url);
    run(`curl -sfL -o "${tmpDest}" "${url}"`);

    if (!fs.existsSync(tmpDest) || fs.statSync(tmpDest).size === 0) {
      console.log('Download failed or empty file.');
      fs.rmSync(tmpDir, { recursive: true, force: true });
      return false;
    }

    const version = readVersionFromTgz(tmpDest, 'nightly');
    const datestamp = tgzName.match(/(\d{4}-\d{2}-\d{2}-\d{6})/);
    const versionLabel = datestamp ? `${version}-nightly-${datestamp[1]}` : version;
    installSdkToResources(tmpDest, versionLabel, 'nightly (Artifactory)');
    fs.rmSync(tmpDir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Mode: pr <number>
// ---------------------------------------------------------------------------

function handlePr(prNumber) {
  if (!prNumber) {
    console.error('Usage: node scripts/sdk-switch.js pr <pr-number>');
    process.exit(1);
  }
  prNumber = requireSafeArg(prNumber, /^\d+$/, 'PR number');

  console.log('Looking up PR #%s in %s...', prNumber, ZOWEX_REPO);

  let artifactId;
  try {
    const comments = run(`gh api repos/${ZOWEX_REPO}/issues/${prNumber}/comments --jq '.[].body'`);
    const sdkMatch = comments.match(
      /SDK:\s*https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/\d+\/artifacts\/(\d+)/
    );
    if (sdkMatch) {
      artifactId = sdkMatch[1];
      console.log('Found SDK artifact ID %s from PR comment.', artifactId);
    }
  } catch {
    // fall through to strategy 2
  }

  if (!artifactId) {
    console.log('No SDK link in PR comments, looking up Build workflow run...');
    const headSha = run(
      `gh pr view ${prNumber} --repo ${ZOWEX_REPO} --json headRefOid --jq .headRefOid`
    );
    console.log('PR head SHA: %s', headSha);

    const runsJson = run(
      `gh api "repos/${ZOWEX_REPO}/actions/runs?head_sha=${headSha}&event=pull_request" --jq '.workflow_runs[] | select(.name == "Build") | .id'`
    );
    const runIds = runsJson.split('\n').filter(Boolean);
    if (runIds.length === 0) {
      console.error('No Build workflow run found for PR #%s (SHA %s).', prNumber, headSha);
      process.exit(1);
    }
    const runId = runIds[0];
    console.log('Found Build workflow run: %s', runId);

    artifactId = findSdkArtifactFromRun(runId);
    if (!artifactId) {
      console.error("No '%s' artifact in workflow run %s.", PKG_NAME, runId);
      process.exit(1);
    }
    console.log('Found artifact ID: %s', artifactId);
  }

  downloadAndInstallGhArtifact(artifactId, `PR #${prNumber}`);
}

// ---------------------------------------------------------------------------
// Mode: branch <name>
// ---------------------------------------------------------------------------

function handleBranch(branchName) {
  if (!branchName) {
    throw new Error('Usage: node scripts/sdk-switch.js branch <branch-name>');
  }
  branchName = requireSafeArg(branchName, /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]+$/, 'branch name');

  console.log("Looking for latest successful Build run on branch '%s'...", branchName);

  let runId;
  let runInfo;

  try {
    runInfo = findSuccessfulBuildRun(branchName, 'push');
    if (runInfo) runId = runInfo.id;
  } catch {
    // fall through
  }

  if (!runId) {
    try {
      runInfo = findSuccessfulBuildRun(branchName, 'pull_request');
      if (runInfo) runId = runInfo.id;
    } catch {
      // fall through
    }
  }

  if (!runId) {
    throw new Error(
      `No successful Build workflow run found for branch '${branchName}'.\nCheck: https://github.com/${ZOWEX_REPO}/actions/workflows/build.yml`
    );
  }

  console.log(
    'Found Build run %s (event: %s, SHA: %s, date: %s)',
    runId,
    runInfo.event,
    runInfo.sha?.substring(0, 8),
    runInfo.date
  );

  const artifactId = findSdkArtifactFromRun(runId);
  if (!artifactId) {
    throw new Error(
      `No '${PKG_NAME}' artifact in workflow run ${runId}.\nCheck: https://github.com/${ZOWEX_REPO}/actions/runs/${runId}`
    );
  }

  downloadAndInstallGhArtifact(artifactId, `branch '${branchName}' (${runInfo.date})`);
}

// ---------------------------------------------------------------------------
// Mode: local <path>
// ---------------------------------------------------------------------------

function handleLocal(inputPath) {
  if (!inputPath) {
    console.error('Usage: node scripts/sdk-switch.js local <path-to-tgz-or-repo>');
    process.exit(1);
  }

  const resolved = path.resolve(inputPath);

  if (!fs.existsSync(resolved)) {
    console.error('Path does not exist: %s', resolved);
    process.exit(1);
  }

  const stat = fs.statSync(resolved);

  if (stat.isFile() && resolved.endsWith('.tgz')) {
    console.log('Using local SDK tgz: %s', resolved);
    const version = readVersionFromTgz(resolved, 'local');
    installSdkToResources(resolved, version, 'local tgz');
    return;
  }

  if (stat.isDirectory()) {
    const sdkPkgDir = path.join(resolved, 'packages', 'sdk');
    if (!fs.existsSync(path.join(sdkPkgDir, 'package.json'))) {
      console.error(
        'Directory does not appear to be a zowex SDK repo (no packages/sdk/package.json): %s',
        resolved
      );
      process.exit(1);
    }

    const distDir = path.join(resolved, 'dist');
    if (!fs.existsSync(distDir)) {
      console.error(
        'No dist/ directory found in %s. Run "npm run package" in the SDK repo first.',
        resolved
      );
      process.exit(1);
    }

    const tgzName = fs.readdirSync(distDir).find(f => f.endsWith('.tgz'));
    if (!tgzName) {
      console.error(
        'No .tgz file found in %s. Run "npm run package" in the SDK repo first.',
        distDir
      );
      process.exit(1);
    }

    const tgzPath = path.join(distDir, tgzName);
    console.log('Using pre-built SDK tgz: %s', tgzPath);
    const version = readVersionFromTgz(tgzPath, 'local');
    installSdkToResources(tgzPath, version, `local repo (${resolved})`);
    return;
  }

  console.error('Path must be a .tgz file or a zowex SDK repo directory: %s', resolved);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const [, , mode, arg] = process.argv;

function main() {
  switch (mode) {
    case 'release':
      handleRelease(arg);
      break;
    case 'nightly':
      handleNightly();
      break;
    case 'pr':
      handlePr(arg);
      break;
    case 'branch':
      handleBranch(arg);
      break;
    case 'local':
      handleLocal(arg);
      break;
    default:
      console.error('Usage:');
      console.error(
        '  node scripts/sdk-switch.js release [version]    Latest (or specific) release from Artifactory'
      );
      console.error('  node scripts/sdk-switch.js nightly             Latest nightly build');
      console.error(
        '  node scripts/sdk-switch.js pr <pr-number>       SDK from a specific PR build'
      );
      console.error(
        '  node scripts/sdk-switch.js branch <branch>      Latest successful build for a branch'
      );
      console.error(
        '  node scripts/sdk-switch.js local <path>         Local .tgz file or ZNP repo directory'
      );
      process.exit(1);
  }
}

try {
  main();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
