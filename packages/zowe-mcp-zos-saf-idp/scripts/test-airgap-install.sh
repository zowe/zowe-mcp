#!/usr/bin/env bash
#
# This program and the accompanying materials are made available under the terms of the
# Eclipse Public License v2.0 which accompanies this distribution, and is available at
# https://www.eclipse.org/legal/epl-v20.html
#
# SPDX-License-Identifier: EPL-2.0
#
# Copyright Contributors to the Zowe Project.
#
#
# Test that the packed IdP tarball installs offline and its CLI starts.
# Uses an empty cache and invalid registry to simulate no network access.
#
# Usage:
#   npm run test:airgap -w zowe-mcp-zos-saf-idp        # Use existing tarball
#   npm run test:airgap:build -w zowe-mcp-zos-saf-idp  # Build and pack first

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IDP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$IDP_DIR/../.." && pwd)"

if [ "${1:-}" = "--build" ]; then
  echo "Building and packing the IdP..."
  cd "$REPO_ROOT"
  npm run build -w zos-attls
  npm run build -w zowe-mcp-zos-saf-idp
  npm pack -w zowe-mcp-zos-saf-idp --pack-destination .
  echo ""
fi

TARBALL=$(find "$REPO_ROOT" -maxdepth 1 -name "zowe-mcp-zos-saf-idp-*.tgz" | head -1)
if [ -z "$TARBALL" ]; then
  echo "Error: No zowe-mcp-zos-saf-idp-*.tgz found in repo root."
  echo "Run 'npm pack -w zowe-mcp-zos-saf-idp --pack-destination .' first, or use 'npm run test:airgap:build -w zowe-mcp-zos-saf-idp'"
  exit 1
fi

echo "Testing airgapped install with tarball: $TARBALL"
echo ""

TEST_DIR=$(mktemp -d)
IDP_PID=""
cleanup() {
  if [ -n "$IDP_PID" ]; then
    kill "$IDP_PID" 2> /dev/null || true
    wait "$IDP_PID" 2> /dev/null || true
  fi
  rm -rf "$TEST_DIR"
}
trap cleanup EXIT

mkdir -p "$TEST_DIR/npm-cache" "$TEST_DIR/test-install"
cd "$TEST_DIR/test-install"

if ! npm install \
  --cache "$TEST_DIR/npm-cache" \
  --registry http://localhost \
  --fetch-timeout 5 \
  --loglevel verbose \
  "$TARBALL" 2>&1; then
  echo ""
  echo "FAILED: Installation failed in airgapped mode"
  echo "The packed tarball does not contain all required dependencies."
  exit 1
fi
echo ""
echo "SUCCESS: Installation completed in airgapped mode!"

BIN_PATH="$PWD/node_modules/.bin/zowe-mcp-zos-saf-idp"
if [ ! -f "$BIN_PATH" ]; then
  echo "FAILED: Binary not found: $BIN_PATH"
  exit 1
fi

# The bin statically imports express, express-rate-limit, ssh2 and zos-attls,
# so a missing dependency fails here with ERR_MODULE_NOT_FOUND. The report is
# asserted instead of the exit code because it differs per host.
echo ""
echo "Running: $BIN_PATH doctor"
DOCTOR_OUTPUT=$("$BIN_PATH" doctor 2>&1) || true
echo "$DOCTOR_OUTPUT" | sed 's/^/  /'
if ! echo "$DOCTOR_OUTPUT" | grep -q '^\[\(OK\|INFO\|FAIL\)'; then
  echo "FAILED: doctor printed no check report (installed CLI did not start)"
  exit 1
fi

# oidc-provider is only loaded when the server starts. Port 0 picks a free one.
echo ""
echo "Starting the server (--port 0) to load oidc-provider..."
LOG="$TEST_DIR/idp.log"
"$BIN_PATH" --port 0 > "$LOG" 2>&1 &
IDP_PID=$!
for _ in $(seq 1 50); do
  grep -q "OAuth AS ready" "$LOG" && break
  kill -0 "$IDP_PID" 2> /dev/null || break
  sleep 0.2
done
if ! grep -q "OAuth AS ready" "$LOG"; then
  echo "FAILED: server did not start from the installed package. Output:"
  sed 's/^/  /' "$LOG"
  exit 1
fi
grep "listening on" "$LOG" | sed 's/^/  /'

echo ""
echo "Offline IdP install test passed."
