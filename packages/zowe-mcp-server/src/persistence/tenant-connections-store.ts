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
 * Durable per-OIDC-sub z/OS connections, job cards and CLI plugin profiles for shared HTTP.
 *
 * When `ZOWE_MCP_TENANT_STORE_DIR` is set, each JWT `sub` has a JSON file with `user@host`
 * strings (written when **`addZosConnection`** runs; removed when **`removeZosConnection`** runs). Startup **`--config` / `--system`** lists
 * are merged for that tenant (intended for testing/bootstrap, not primary production config).
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

import { Logger } from '../log.js';
import type { CliPluginProfilesFile } from '../tools/cli-bridge/types.js';
import {
  formatNormalizedConnectionSpec,
  parseConnectionSpecs,
} from '../zos/native/connection-spec.js';
import { decryptTenantFileToUtf8, encryptTenantJsonUtf8 } from './tenant-store-crypto.js';

const profileType = z.looseObject({
  profiles: z.array(
    z.object({ id: z.string() }).catchall(z.union([z.string(), z.number(), z.boolean()]))
  ),
  default: z.string().optional(),
});
const pluginProfiles: z.ZodType<CliPluginProfilesFile> = z.record(z.string(), profileType);
const tenantFile = z.looseObject({
  systems: z.array(z.string()),
  jobCards: z.record(z.string(), z.string()).optional(),
  cliPluginProfiles: z.record(z.string(), pluginProfiles).optional(),
  updatedAt: z.string().optional(),
});
export type TenantConnectionsFile = z.infer<typeof tenantFile>;

// Never attach this logger to an MCP client. Even parser messages can include tenant data.
const operatorLog = new Logger({ name: 'tenant-store' });
export class TenantStoreError extends Error {
  constructor(sub: string, operation: string, cause: unknown) {
    super(
      'Your tenant store is unavailable. Contact the server operator and reconnect after recovery.'
    );
    operatorLog.error(
      'Tenant store operation failed. Check file permissions, encryption key, salt and backups.',
      {
        tenant: tenantFileBaseFromSub(sub),
        operation,
        code: (cause as NodeJS.ErrnoException)?.code,
      }
    );
  }
}

/** Directory from `ZOWE_MCP_TENANT_STORE_DIR`, or undefined to disable persistence. */
export function tenantStoreDirFromEnv(): string | undefined {
  const d = process.env.ZOWE_MCP_TENANT_STORE_DIR?.trim();
  return d && d.length > 0 ? d : undefined;
}

/** Filesystem-safe file base name derived from OIDC subject (no PII in filename). */
export function tenantFileBaseFromSub(sub: string): string {
  const h = createHash('sha256').update(sub, 'utf8').digest('hex');
  return `tenant-${h.slice(0, 32)}`;
}

function tenantFilePath(storeDir: string, sub: string): string {
  return join(storeDir, `${tenantFileBaseFromSub(sub)}.json`);
}

/** Only a missing file is empty. Never overwrite data we cannot read. */
export function loadTenantConnectionsFile(
  storeDir: string,
  sub: string
): TenantConnectionsFile | null {
  let buf: Buffer;
  try {
    buf = readFileSync(tenantFilePath(storeDir, sub));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw new TenantStoreError(sub, 'read', e);
  }
  let json: string;
  try {
    json = decryptTenantFileToUtf8(buf, storeDir);
  } catch (e) {
    throw new TenantStoreError(sub, 'decrypt', e);
  }
  try {
    const data = tenantFile.parse(JSON.parse(json));
    parseConnectionSpecs(data.systems);
    return data;
  } catch (e) {
    throw new TenantStoreError(sub, 'parse', e);
  }
}

function writeTenantConnectionsFile(
  storeDir: string,
  sub: string,
  payload: TenantConnectionsFile
): void {
  try {
    // Owner-only permissions for connection specs, job cards and CLI profiles.
    mkdirSync(storeDir, { recursive: true, mode: 0o700 });
    const path = tenantFilePath(storeDir, sub);
    const outPayload: TenantConnectionsFile = {
      ...payload,
      systems: [...new Set(payload.systems.map(s => s.trim()).filter(Boolean))],
      updatedAt: new Date().toISOString(),
    };
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    const body = `${JSON.stringify(outPayload, null, 2)}\n`;
    const out = encryptTenantJsonUtf8(body, storeDir);
    writeFileSync(tmp, out, { mode: 0o600 });
    renameSync(tmp, path);
  } catch (e) {
    throw new TenantStoreError(sub, 'write', e);
  }
}

export function loadTenantSystems(storeDir: string, sub: string): string[] {
  const data = loadTenantConnectionsFile(storeDir, sub);
  if (!data) {
    return [];
  }
  return data.systems.filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
}

/** Returns persisted job cards for a tenant, or undefined if none. */
export function loadTenantJobCards(
  storeDir: string,
  sub: string
): Record<string, string> | undefined {
  const data = loadTenantConnectionsFile(storeDir, sub);
  const jc = data?.jobCards;
  if (!jc || typeof jc !== 'object') {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(jc)) {
    if (k.trim().length > 0 && typeof v === 'string' && v.trim().length > 0) {
      out[k.trim()] = v.trim();
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function saveTenantSystems(storeDir: string, sub: string, systems: string[]): void {
  const existing = loadTenantConnectionsFile(storeDir, sub);
  writeTenantConnectionsFile(storeDir, sub, { ...existing, systems });
}

/**
 * Merges one job card into the tenant file and persists (preserves systems and other jobCards keys).
 */
export function mergeTenantJobCard(
  storeDir: string,
  sub: string,
  connectionSpec: string,
  jobCard: string
): void {
  const spec = connectionSpec.trim();
  const card = jobCard.trim();
  if (!spec || !card) {
    return;
  }
  const existing = loadTenantConnectionsFile(storeDir, sub);
  const systems = existing?.systems ?? [];
  const jobCards = { ...(existing?.jobCards ?? {}), [spec]: card };
  writeTenantConnectionsFile(storeDir, sub, { ...existing, systems, jobCards });
}

/** An empty snapshot is distinct from a plugin that still uses startup defaults. */
export function tenantPluginProfiles(
  file: TenantConnectionsFile | null,
  plugin: string
): CliPluginProfilesFile | undefined {
  const plugins = file?.cliPluginProfiles;
  return plugins && Object.hasOwn(plugins, plugin) ? plugins[plugin] : undefined;
}

/** Save one plugin without overwriting another session's changes to the same plugin. */
export function saveTenantCliPluginProfiles(
  storeDir: string,
  sub: string,
  plugin: string,
  profiles: CliPluginProfilesFile,
  previous: CliPluginProfilesFile | undefined
): void {
  const existing = loadTenantConnectionsFile(storeDir, sub) ?? { systems: [] };
  const current = tenantPluginProfiles(existing, plugin);
  if (!isDeepStrictEqual(current, previous)) {
    throw new Error(
      'CLI profiles changed in another session. List the profiles and retry your edit.'
    );
  }
  writeTenantConnectionsFile(storeDir, sub, {
    ...existing,
    cliPluginProfiles: { ...existing.cliPluginProfiles, [plugin]: profiles },
  });
}

/** Append one connection spec if not already present, then save. */
export function appendTenantSystem(storeDir: string, sub: string, spec: string): void {
  const s = spec.trim();
  if (!s) {
    return;
  }
  const existing = loadTenantSystems(storeDir, sub);
  if (existing.includes(s)) {
    return;
  }
  saveTenantSystems(storeDir, sub, [...existing, s]);
}

/**
 * Removes one connection spec from the tenant file (matches by normalized form, e.g. user@host vs user@host:22).
 * @returns true if a row was removed
 */
export function removeTenantSystem(storeDir: string, sub: string, spec: string): boolean {
  const target = formatNormalizedConnectionSpec(spec);
  const existing = loadTenantSystems(storeDir, sub);
  const filtered = existing.filter(entry => {
    try {
      return formatNormalizedConnectionSpec(entry) !== target;
    } catch {
      return true;
    }
  });
  if (filtered.length === existing.length) {
    return false;
  }
  saveTenantSystems(storeDir, sub, filtered);
  return true;
}
