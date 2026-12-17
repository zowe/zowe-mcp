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
 * Archive the exact registry tarball and its provenance alongside each release.
 * Usage: node scripts/archive-zowex-sdk.js [distDir]
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');
const distDir = path.resolve(process.argv[2] || path.join(repoRoot, 'dist'));
const sdkName = '@zowe/zowex-for-zowe-sdk';
const serverPkg = require('../packages/zowe-mcp-server/package.json');
const { packages } = require('../package-lock.json');
const sdk =
  packages[`packages/zowe-mcp-server/node_modules/${sdkName}`] ??
  packages[`node_modules/${sdkName}`];

if (
  !sdk?.integrity?.startsWith('sha512-') ||
  !sdk.resolved?.startsWith('https://') ||
  sdk.version !== serverPkg.dependencies[sdkName]
) {
  throw new Error(
    `Expected an exact registry release of ${sdkName} in package.json and package-lock.json`
  );
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function gitCommit() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

// Use npm's registry configuration and cache. Verify the bytes against the
// lockfile before extracting the server payload or publishing either asset.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zowex-archive-'));
try {
  const filename = execFileSync(
    'npm',
    [
      'pack',
      sdk.resolved,
      '--prefer-offline',
      '--ignore-scripts',
      '--silent',
      '--pack-destination',
      tmp,
    ],
    { cwd: repoRoot, encoding: 'utf8' }
  ).trim();
  const archive = path.join(tmp, filename);
  const bytes = fs.readFileSync(archive);
  const integrity = 'sha512-' + crypto.createHash('sha512').update(bytes).digest('base64');
  if (integrity !== sdk.integrity) {
    throw new Error(`Downloaded ${sdkName}@${sdk.version} does not match package-lock.json`);
  }
  execFileSync('tar', ['-xzf', archive, '-C', tmp, 'package/bin/server.pax.Z']);
  const serverPax = fs.readFileSync(path.join(tmp, 'package', 'bin', 'server.pax.Z'));
  const provenance = {
    mcpServerVersion: serverPkg.version,
    gitCommit: gitCommit(),
    archivedAt: new Date().toISOString(),
    sdk: {
      package: sdkName,
      version: sdk.version,
      train: 'Release',
      datestamp: null,
      filename,
      url: sdk.resolved,
      integrity,
      sha256: sha256(bytes),
      serverPaxSha256: sha256(serverPax),
    },
    upstream: null,
  };
  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(path.join(distDir, filename), bytes);
  fs.writeFileSync(
    path.join(distDir, 'zowex-provenance.json'),
    JSON.stringify(provenance, null, 2) + '\n'
  );
  console.log(`Archived ${filename} and zowex-provenance.json in ${distDir}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
