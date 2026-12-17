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
 * Helpers and shared state for the prepack (`bundle-for-pack.cjs`) and postpack
 * (`restore-after-pack.cjs`) scripts.
 *
 * Prepack replaces `node_modules` with a production-only tree and rewrites
 * `package.json`. To keep packing free of side effects on the working tree it
 * moves the development `node_modules` aside to `.node_modules-dev-backup/`;
 * `restorePackState` moves everything back. Postpack calls it after a
 * successful pack; prepack's own catch block calls it after a failure
 * (postpack does not run then).
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const pkgDir = path.resolve(__dirname, '..');
const packageJsonPath = path.join(pkgDir, 'package.json');
const backupPath = path.join(pkgDir, '.package.json.backup');
const localDir = path.join(pkgDir, '.local');
const nodeModulesDir = path.join(pkgDir, 'node_modules');
const nodeModulesBackupDir = path.join(pkgDir, '.node_modules-dev-backup');

/**
 * Copies a built workspace package into `.local/<depName>` (dist + a minimal
 * package.json) and points the dependency in package.json at it.
 *
 * @param {{ depName: string, depSourceDir: string }} opts
 */
function bundleWorkspaceDep({ depName, depSourceDir }) {
  const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'));
  const deps = pkg.dependencies || {};
  if (!(depName in deps)) return;

  const distDir = path.join(depSourceDir, 'dist');
  if (!fs.existsSync(distDir)) {
    throw new Error(`Workspace dependency ${depName} has no dist/ — run "npm run build" first.`);
  }
  const depPkg = JSON.parse(fs.readFileSync(path.join(depSourceDir, 'package.json'), 'utf-8'));

  const depLocalDir = path.join(localDir, depName);
  fs.mkdirSync(depLocalDir, { recursive: true });
  fs.cpSync(distDir, path.join(depLocalDir, 'dist'), { recursive: true });
  fs.writeFileSync(
    path.join(depLocalDir, 'package.json'),
    JSON.stringify(
      {
        name: depPkg.name,
        version: depPkg.version,
        main: depPkg.main,
        types: depPkg.types,
        // An ESM dep whose bundled copy lost "type" would load its dist as CJS.
        ...(depPkg.type ? { type: depPkg.type } : {}),
      },
      null,
      2
    )
  );

  deps[depName] = 'file:.local/' + depName;
  fs.writeFileSync(packageJsonPath, JSON.stringify(pkg, null, 2));
}

/**
 * Lockfile-enforced production install (`npm ci`): fails when package.json and
 * the lockfile in `cwd` disagree, so nothing resolves fresh from the registry.
 */
function npmCiProduction(cwd) {
  execSync('npm ci --omit=dev --ignore-scripts', { cwd, stdio: 'inherit' });
}

/** Moves the development `node_modules`, if any, to the backup dir. */
function setAsideNodeModules() {
  if (!fs.existsSync(nodeModulesDir)) return;
  fs.rmSync(nodeModulesBackupDir, { recursive: true, force: true });
  fs.renameSync(nodeModulesDir, nodeModulesBackupDir);
}

/**
 * Puts the prepared production tree in `node_modules` and flips
 * `bundledDependencies: true` for the pack phase only (the committed
 * package.json never carries it).
 */
function installBundledNodeModules({ isoNodeModules }) {
  fs.cpSync(isoNodeModules, nodeModulesDir, { recursive: true });

  const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'));
  pkg.bundledDependencies = true;
  fs.writeFileSync(packageJsonPath, JSON.stringify(pkg, null, 2));
  console.log('Prepack complete — bundledDependencies will include node_modules/ in the tarball.');
}

/**
 * Undoes prepack: byte-exact package.json, the development `node_modules`
 * (the production tree is discarded; with no backup, whatever is there is
 * removed only when `removeNodeModules` says prepack created it), and the
 * `.local/` scratch dir. Safe to call when prepack stopped part-way.
 *
 * @param {{ removeNodeModules: boolean }} opts
 */
function restorePackState({ removeNodeModules }) {
  if (fs.existsSync(backupPath)) {
    fs.copyFileSync(backupPath, packageJsonPath);
    fs.unlinkSync(backupPath);
    console.log('Restored original package.json');
  } else {
    console.warn('Warning: No backup package.json found to restore');
  }

  fs.rmSync(localDir, { recursive: true, force: true });

  if (fs.existsSync(nodeModulesBackupDir)) {
    fs.rmSync(nodeModulesDir, { recursive: true, force: true });
    fs.renameSync(nodeModulesBackupDir, nodeModulesDir);
    console.log('Restored development node_modules/');
  } else if (removeNodeModules) {
    fs.rmSync(nodeModulesDir, { recursive: true, force: true });
  }
}

module.exports = {
  pkgDir,
  packageJsonPath,
  backupPath,
  localDir,
  nodeModulesBackupDir,
  bundleWorkspaceDep,
  npmCiProduction,
  setAsideNodeModules,
  installBundledNodeModules,
  restorePackState,
};
