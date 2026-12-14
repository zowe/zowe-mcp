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

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, getServer } from '../src/server.js';
import { resolveBackupResources, resolveRenameRules } from '../src/tools/backup/backup-tools.js';
import type { ToolResponseEnvelope } from '../src/tools/response.js';
import type { CredentialProvider } from '../src/zos/credentials.js';
import { FilesystemMockBackend } from '../src/zos/mock/filesystem-mock-backend.js';
import { MockCredentialProvider } from '../src/zos/mock/mock-credential-provider.js';
import type { MockSystemsConfig } from '../src/zos/mock/mock-types.js';
import { SystemRegistry } from '../src/zos/system.js';

const SOURCE_HOST = 'lpar1.example.com';
const TARGET_HOST = 'lpar2.example.com';
const USER = 'TESTUSER';

const mockConfig: MockSystemsConfig = {
  systems: [SOURCE_HOST, TARGET_HOST].map(host => ({
    host,
    port: 443,
    description: `Test system ${host}`,
    credentials: [{ user: USER, password: 'pass' }],
  })),
};

interface ToolContent {
  type: string;
  text: string;
}

type ToolResult = Awaited<ReturnType<Client['callTool']>>;

function getResultText(result: ToolResult): string {
  return (result.content as ToolContent[])[0].text;
}

function parseEnvelope<T>(result: ToolResult): ToolResponseEnvelope<T> {
  return JSON.parse(getResultText(result)) as ToolResponseEnvelope<T>;
}

interface TransferData {
  sourceSystem: string;
  targetSystem: string;
  resources: string[];
  resourceCount: number;
  rename?: string[];
  deleted?: string[];
}

let mockDir: string;
let workspaceDir: string;
let client: Client;
let server: McpServer;

/** Path of a data set (file or directory) in the mock data of a system. */
function dsPath(host: string, dsn: string): string {
  const [hlq, ...rest] = dsn.split('.');
  return path.join(mockDir, host, hlq, rest.join('.'));
}

function ussPath(host: string, ussFile: string): string {
  return path.join(mockDir, 'uss', host, ussFile.replace(/^\//, ''));
}

async function exists(p: string): Promise<boolean> {
  return fs.access(p).then(
    () => true,
    () => false
  );
}

/** The source system has a sequential data set, a PDS/E, and a USS directory. The target system is empty. */
async function createMockData(): Promise<void> {
  await fs.writeFile(path.join(mockDir, 'systems.json'), JSON.stringify(mockConfig));
  const hlqDir = path.join(mockDir, SOURCE_HOST, USER);
  await fs.mkdir(hlqDir, { recursive: true });
  await fs.mkdir(path.join(mockDir, TARGET_HOST, USER), { recursive: true });

  await fs.writeFile(path.join(hlqDir, 'DATA.INPUT'), 'HELLO WORLD');
  await fs.writeFile(
    path.join(hlqDir, 'DATA.INPUT_meta.json'),
    JSON.stringify({ dsn: `${USER}.DATA.INPUT`, dsorg: 'PS', recfm: 'FB', lrecl: 80 })
  );

  const pdsDir = path.join(hlqDir, 'SRC.COBOL');
  await fs.mkdir(pdsDir, { recursive: true });
  await fs.writeFile(path.join(pdsDir, 'MAIN'), '       IDENTIFICATION DIVISION.\n');
  await fs.writeFile(
    path.join(pdsDir, '_meta.json'),
    JSON.stringify({ dsn: `${USER}.SRC.COBOL`, dsorg: 'PO-E', recfm: 'FB', lrecl: 80 })
  );

  const ussDir = ussPath(SOURCE_HOST, `/u/${USER}/proj`);
  await fs.mkdir(path.join(ussDir, 'sub'), { recursive: true });
  await fs.writeFile(path.join(ussDir, 'a.txt'), 'file a');
  await fs.writeFile(path.join(ussDir, 'sub', 'b.txt'), 'file b');
  await fs.mkdir(ussPath(TARGET_HOST, `/u/${USER}`), { recursive: true });
}

beforeEach(async () => {
  mockDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zowe-mcp-backup-mock-'));
  workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zowe-mcp-backup-ws-'));
  await createMockData();

  const backend = new FilesystemMockBackend(mockDir);
  const credentialProvider: CredentialProvider = new MockCredentialProvider(mockConfig);
  const systemRegistry = new SystemRegistry();
  for (const sys of mockConfig.systems) {
    systemRegistry.register({ host: sys.host, port: sys.port, description: sys.description });
  }
  server = getServer(
    createServer({
      backend,
      systemRegistry,
      credentialProvider,
      logToolCalls: false,
      localFilesFallbackDirectories: [workspaceDir],
      capabilityTier: 'full',
    })
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'backup-test', version: '1.0.0' });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
});

afterEach(async () => {
  await client.close();
  await server.close();
  await fs.rm(mockDir, { recursive: true, force: true });
  await fs.rm(workspaceDir, { recursive: true, force: true });
});

describe('resolveBackupResources', () => {
  it('makes data set names uppercase and removes quotes and duplicates', () => {
    expect(
      resolveBackupResources(["'user.vsam.ksds'", 'USER.VSAM.KSDS', 'user.test.**'], '/u/x')
    ).toEqual(['USER.VSAM.KSDS', 'USER.TEST.**']);
  });

  it('resolves a relative USS path with the working directory', () => {
    expect(resolveBackupResources(['proj/a.txt', '/tmp/dir/'], '/u/x')).toEqual([
      '/u/x/proj/a.txt',
      '/tmp/dir',
    ]);
  });

  it('resolves a path that starts with ~ with the home directory', () => {
    expect(resolveBackupResources(['~/proj', '~'], '/tmp', '/u/x/')).toEqual([
      '/u/x/proj',
      '/u/x',
    ]);
    expect(() => resolveBackupResources(['~/proj'], '/tmp')).toThrow(
      /home directory is not known/
    );
  });

  it('accepts a filter only when the first qualifier is a full qualifier', () => {
    expect(resolveBackupResources(['USER.**', 'USER.A%C.*'], undefined)).toEqual([
      'USER.**',
      'USER.A%C.*',
    ]);
    for (const filter of ['**', '*', '*.DATA', 'US*.DATA']) {
      expect(() => resolveBackupResources([filter], undefined)).toThrow(/first qualifier/);
    }
  });

  it('rejects the root directory, a path with .., and a qualifier that is not valid', () => {
    for (const root of ['/', '//', '/u/..']) {
      expect(() => resolveBackupResources([root], '/u/x')).toThrow(/root directory|'\.\.' part/);
    }
    // The path resolution removes '..' before the check
    expect(resolveBackupResources(['/u/x/../y'], undefined)).toEqual(['/u/y']);
    expect(() => resolveBackupResources(['TOOLONGQUALIFIER.X'], undefined)).toThrow(/not a valid/);
    expect(() => resolveBackupResources(['USER.1ABC'], undefined)).toThrow(/not a valid/);
  });

  it('rejects a name that is not valid', () => {
    expect(() => resolveBackupResources(['BAD NAME'], undefined)).toThrow(
      /not a valid data set name/
    );
    expect(() => resolveBackupResources(['  '], undefined)).toThrow(/at least one resource/);
  });
});

describe('resolveRenameRules', () => {
  it('makes data set names uppercase and keeps USS paths', () => {
    expect(resolveRenameRules(['user.a=user.b', '/u/x/Old=/u/x/New'])).toEqual([
      'USER.A=USER.B',
      '/u/x/Old=/u/x/New',
    ]);
    expect(resolveRenameRules(undefined)).toBeUndefined();
  });

  it('rejects a rule that is not valid', () => {
    expect(() => resolveRenameRules(['NOEQUALS'])).toThrow(/OLD=NEW/);
    expect(() => resolveRenameRules(['/u/x=relative'])).toThrow(/must be absolute/);
    expect(() => resolveRenameRules(['USER.A=BAD NAME'])).toThrow(/not a data set name/);
    expect(() => resolveRenameRules(['/u/x/proj=/u/x/../../out'])).toThrow(/'\.\.' part/);
    expect(() => resolveRenameRules(['/u/x/proj=/'])).toThrow(/root directory/);
  });
});

describe('Backup tools (mock backend)', () => {
  it('registers the four tools at the full tier', async () => {
    const names = (await client.listTools()).tools.map(tool => tool.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'backupToFile',
        'restoreFromBackupFile',
        'copyResourcesBetweenSystems',
        'moveResourcesBetweenSystems',
      ])
    );
  });

  it('backs up to a local file and restores on a different system', async () => {
    const backup = await client.callTool({
      name: 'backupToFile',
      arguments: {
        resources: [`${USER}.data.input`, `${USER}.SRC.COBOL`, `/u/${USER}/proj`],
        localPath: 'backups/all.pax',
        system: SOURCE_HOST,
      },
    });
    expect(backup.isError).not.toBe(true);
    const backupEnv = parseEnvelope<{ resourceCount: number; bytesWritten: number }>(backup);
    expect(backupEnv.data.resourceCount).toBe(3);
    const archivePath = path.join(workspaceDir, 'backups', 'all.pax');
    expect((await fs.stat(archivePath)).size).toBe(backupEnv.data.bytesWritten);
    expect(await fs.readdir(path.dirname(archivePath))).toEqual(['all.pax']);

    const restore = await client.callTool({
      name: 'restoreFromBackupFile',
      arguments: { localPath: 'backups/all.pax', system: TARGET_HOST },
    });
    expect(restore.isError).not.toBe(true);
    expect(parseEnvelope<{ resourceCount: number }>(restore).data.resourceCount).toBe(3);

    expect(await fs.readFile(dsPath(TARGET_HOST, `${USER}.DATA.INPUT`), 'utf-8')).toBe(
      'HELLO WORLD'
    );
    expect(
      await fs.readFile(path.join(dsPath(TARGET_HOST, `${USER}.SRC.COBOL`), 'MAIN'), 'utf-8')
    ).toContain('IDENTIFICATION DIVISION');
    expect(await fs.readFile(ussPath(TARGET_HOST, `/u/${USER}/proj/sub/b.txt`), 'utf-8')).toBe(
      'file b'
    );
    // The source system keeps its resources
    expect(await exists(dsPath(SOURCE_HOST, `${USER}.DATA.INPUT`))).toBe(true);
  });

  it('backupToFile keeps an existing local file unless overwrite is true', async () => {
    const archivePath = path.join(workspaceDir, 'keep.pax');
    await fs.writeFile(archivePath, 'old');
    const args = { resources: [`${USER}.DATA.INPUT`], localPath: 'keep.pax', system: SOURCE_HOST };

    const refused = await client.callTool({ name: 'backupToFile', arguments: args });
    expect(refused.isError).toBe(true);
    expect(await fs.readFile(archivePath, 'utf-8')).toBe('old');

    const replaced = await client.callTool({
      name: 'backupToFile',
      arguments: { ...args, overwrite: true },
    });
    expect(replaced.isError).not.toBe(true);
    expect(await fs.readFile(archivePath, 'utf-8')).toContain('zowe-mcp-mock-backup');
  });

  it('backupToFile keeps an existing local file when the backup fails', async () => {
    const archivePath = path.join(workspaceDir, 'keep.pax');
    await fs.writeFile(archivePath, 'old');
    const result = await client.callTool({
      name: 'backupToFile',
      arguments: {
        resources: [`${USER}.NO.SUCH.DATASET`],
        localPath: 'keep.pax',
        system: SOURCE_HOST,
        overwrite: true,
      },
    });
    expect(result.isError).toBe(true);
    expect(getResultText(result)).toContain('not found');
    expect(await fs.readdir(workspaceDir)).toEqual(['keep.pax']);
    expect(await fs.readFile(archivePath, 'utf-8')).toBe('old');
  });

  it('restoreFromBackupFile stops at a resource that exists unless replace is true', async () => {
    await client.callTool({
      name: 'backupToFile',
      arguments: { resources: [`${USER}.DATA.INPUT`], localPath: 'seq.pax', system: SOURCE_HOST },
    });
    await fs.writeFile(dsPath(SOURCE_HOST, `${USER}.DATA.INPUT`), 'CHANGED');

    const refused = await client.callTool({
      name: 'restoreFromBackupFile',
      arguments: { localPath: 'seq.pax', system: SOURCE_HOST },
    });
    expect(refused.isError).toBe(true);
    expect(getResultText(refused)).toContain('already exists');
    expect(await fs.readFile(dsPath(SOURCE_HOST, `${USER}.DATA.INPUT`), 'utf-8')).toBe('CHANGED');

    const replaced = await client.callTool({
      name: 'restoreFromBackupFile',
      arguments: { localPath: 'seq.pax', system: SOURCE_HOST, replace: true },
    });
    expect(replaced.isError).not.toBe(true);
    expect(await fs.readFile(dsPath(SOURCE_HOST, `${USER}.DATA.INPUT`), 'utf-8')).toBe(
      'HELLO WORLD'
    );
  });

  it('restoreFromBackupFile restores to new names with rename', async () => {
    await client.callTool({
      name: 'backupToFile',
      arguments: {
        resources: [`${USER}.DATA.INPUT`, `/u/${USER}/proj`],
        localPath: 'two.pax',
        system: SOURCE_HOST,
      },
    });
    const result = await client.callTool({
      name: 'restoreFromBackupFile',
      arguments: {
        localPath: 'two.pax',
        system: SOURCE_HOST,
        rename: [`${USER}.data.input=${USER}.data.copy`, `/u/${USER}/proj=/u/${USER}/proj2`],
      },
    });
    expect(result.isError).not.toBe(true);
    expect(await fs.readFile(dsPath(SOURCE_HOST, `${USER}.DATA.COPY`), 'utf-8')).toBe(
      'HELLO WORLD'
    );
    const meta = JSON.parse(
      await fs.readFile(`${dsPath(SOURCE_HOST, `${USER}.DATA.COPY`)}_meta.json`, 'utf-8')
    ) as { dsn: string };
    expect(meta.dsn).toBe(`${USER}.DATA.COPY`);
    expect(await fs.readFile(ussPath(SOURCE_HOST, `/u/${USER}/proj2/a.txt`), 'utf-8')).toBe(
      'file a'
    );
  });

  it('restoreFromBackupFile rejects a file that is not an archive', async () => {
    await fs.writeFile(path.join(workspaceDir, 'bad.pax'), 'not an archive');
    const result = await client.callTool({
      name: 'restoreFromBackupFile',
      arguments: { localPath: 'bad.pax', system: TARGET_HOST },
    });
    expect(result.isError).toBe(true);
    expect(getResultText(result)).toContain('not a backup archive');

    const missing = await client.callTool({
      name: 'restoreFromBackupFile',
      arguments: { localPath: 'missing.pax', system: TARGET_HOST },
    });
    expect(missing.isError).toBe(true);
    expect(getResultText(missing)).toContain('not found');
  });

  it('restoreFromBackupFile rejects an archive with an unsafe path', async () => {
    const archive = {
      format: 'zowe-mcp-mock-backup',
      version: 1,
      resources: [
        {
          type: 'uss',
          name: `/u/${USER}/evil`,
          directory: true,
          files: [{ path: '../../escape.txt', data: 'eA==' }],
        },
      ],
    };
    await fs.writeFile(path.join(workspaceDir, 'evil.pax'), JSON.stringify(archive));
    const result = await client.callTool({
      name: 'restoreFromBackupFile',
      arguments: { localPath: 'evil.pax', system: TARGET_HOST },
    });
    expect(result.isError).toBe(true);
    expect(getResultText(result)).toContain('unsafe path');
    expect(await exists(ussPath(TARGET_HOST, '/u/escape.txt'))).toBe(false);
  });

  it('restoreFromBackupFile rejects an archive with an unsafe resource name', async () => {
    // A directory outside the mock data. A restore with replace must not delete it.
    const outside = path.join(workspaceDir, 'outside');
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'keep.txt'), 'keep');
    const toOutside = path.relative(ussPath(TARGET_HOST, '/'), outside);
    const entries = [
      {
        type: 'uss',
        name: `/${toOutside}`,
        directory: true,
        files: [{ path: 'x', data: 'eA==' }],
      },
      {
        type: 'dataset',
        name: '../../ESCAPE',
        directory: false,
        files: [{ path: '', data: 'eA==' }],
      },
      { type: 'uss', name: `/u/${USER}/ok`, directory: false, files: [{ path: '', data: 5 }] },
    ];
    for (const entry of entries) {
      const archive = { format: 'zowe-mcp-mock-backup', version: 1, resources: [entry] };
      await fs.writeFile(path.join(workspaceDir, 'evil.pax'), JSON.stringify(archive));
      const result = await client.callTool({
        name: 'restoreFromBackupFile',
        arguments: { localPath: 'evil.pax', system: TARGET_HOST, replace: true },
      });
      expect(result.isError).toBe(true);
      expect(getResultText(result)).toMatch(/unsafe path|not valid/);
    }
    expect(await fs.readFile(path.join(outside, 'keep.txt'), 'utf-8')).toBe('keep');
    expect(await fs.readdir(outside)).toEqual(['keep.txt']);
    expect(await exists(path.join(mockDir, 'ESCAPE'))).toBe(false);
    expect(await exists(ussPath(TARGET_HOST, `/u/${USER}/ok`))).toBe(false);
  });

  it('restoreFromBackupFile removes the cached content of a replaced data set', async () => {
    const dsn = `${USER}.DATA.INPUT`;
    await client.callTool({
      name: 'backupToFile',
      arguments: { resources: [dsn], localPath: 'seq.pax', system: SOURCE_HOST },
    });
    await fs.writeFile(dsPath(SOURCE_HOST, dsn), 'CHANGED');
    const before = await client.callTool({
      name: 'readDataset',
      arguments: { dsn, system: SOURCE_HOST },
    });
    expect(getResultText(before)).toContain('CHANGED');

    const restore = await client.callTool({
      name: 'restoreFromBackupFile',
      arguments: { localPath: 'seq.pax', system: SOURCE_HOST, replace: true },
    });
    expect(restore.isError).not.toBe(true);

    const after = await client.callTool({
      name: 'readDataset',
      arguments: { dsn, system: SOURCE_HOST },
    });
    expect(getResultText(after)).toContain('HELLO WORLD');
    expect(getResultText(after)).not.toContain('CHANGED');
  });

  it('copyResourcesBetweenSystems copies and keeps the source', async () => {
    const result = await client.callTool({
      name: 'copyResourcesBetweenSystems',
      arguments: {
        resources: [`${USER}.SRC.*`, `/u/${USER}/proj/a.txt`],
        sourceSystem: SOURCE_HOST,
        targetSystem: TARGET_HOST,
      },
    });
    expect(result.isError).not.toBe(true);
    const env = parseEnvelope<TransferData>(result);
    expect(env.data).toMatchObject({
      sourceSystem: SOURCE_HOST,
      targetSystem: TARGET_HOST,
      resourceCount: 2,
    });
    expect(env.data.deleted).toBeUndefined();
    expect(await exists(path.join(dsPath(TARGET_HOST, `${USER}.SRC.COBOL`), 'MAIN'))).toBe(true);
    expect(await exists(ussPath(TARGET_HOST, `/u/${USER}/proj/a.txt`))).toBe(true);
    expect(await exists(dsPath(SOURCE_HOST, `${USER}.SRC.COBOL`))).toBe(true);
  });

  it('copyResourcesBetweenSystems copies to a new name on one system with rename', async () => {
    const same = await client.callTool({
      name: 'copyResourcesBetweenSystems',
      arguments: {
        resources: [`${USER}.DATA.INPUT`],
        sourceSystem: SOURCE_HOST,
        targetSystem: SOURCE_HOST,
      },
    });
    expect(same.isError).toBe(true);
    expect(getResultText(same)).toContain('rename');

    const result = await client.callTool({
      name: 'copyResourcesBetweenSystems',
      arguments: {
        resources: [`${USER}.DATA.INPUT`],
        sourceSystem: SOURCE_HOST,
        targetSystem: SOURCE_HOST,
        rename: [`${USER}.DATA.INPUT=${USER}.DATA.CLONE`],
      },
    });
    expect(result.isError).not.toBe(true);
    expect(await fs.readFile(dsPath(SOURCE_HOST, `${USER}.DATA.CLONE`), 'utf-8')).toBe(
      'HELLO WORLD'
    );
    expect(await exists(dsPath(SOURCE_HOST, `${USER}.DATA.INPUT`))).toBe(true);
  });

  it('moveResourcesBetweenSystems deletes the source after the restore', async () => {
    const result = await client.callTool({
      name: 'moveResourcesBetweenSystems',
      arguments: {
        resources: [`${USER}.DATA.INPUT`, `/u/${USER}/proj`],
        sourceSystem: SOURCE_HOST,
        targetSystem: TARGET_HOST,
        rename: [`${USER}.DATA.INPUT=${USER}.DATA.MOVED`],
      },
    });
    expect(result.isError).not.toBe(true);
    const env = parseEnvelope<TransferData>(result);
    expect(env.data.resourceCount).toBe(2);
    expect(env.data.deleted).toEqual([`${USER}.DATA.INPUT`, `/u/${USER}/proj`]);
    expect(await fs.readFile(dsPath(TARGET_HOST, `${USER}.DATA.MOVED`), 'utf-8')).toBe(
      'HELLO WORLD'
    );
    expect(await exists(ussPath(TARGET_HOST, `/u/${USER}/proj/sub/b.txt`))).toBe(true);
    expect(await exists(dsPath(SOURCE_HOST, `${USER}.DATA.INPUT`))).toBe(false);
    expect(await exists(ussPath(SOURCE_HOST, `/u/${USER}/proj`))).toBe(false);
  });

  it('moveResourcesBetweenSystems keeps the source when the restore fails', async () => {
    await fs.writeFile(dsPath(TARGET_HOST, `${USER}.DATA.INPUT`), 'TARGET DATA');
    const result = await client.callTool({
      name: 'moveResourcesBetweenSystems',
      arguments: {
        resources: [`${USER}.DATA.INPUT`],
        sourceSystem: SOURCE_HOST,
        targetSystem: TARGET_HOST,
      },
    });
    expect(result.isError).toBe(true);
    expect(getResultText(result)).toContain('already exists');
    expect(await fs.readFile(dsPath(SOURCE_HOST, `${USER}.DATA.INPUT`), 'utf-8')).toBe(
      'HELLO WORLD'
    );
    expect(await fs.readFile(dsPath(TARGET_HOST, `${USER}.DATA.INPUT`), 'utf-8')).toBe(
      'TARGET DATA'
    );
  });

  it('moveResourcesBetweenSystems rejects a data set filter and a move on one system', async () => {
    const filter = await client.callTool({
      name: 'moveResourcesBetweenSystems',
      arguments: {
        resources: [`${USER}.DATA.*`],
        sourceSystem: SOURCE_HOST,
        targetSystem: TARGET_HOST,
      },
    });
    expect(filter.isError).toBe(true);
    expect(getResultText(filter)).toContain('full names');

    const same = await client.callTool({
      name: 'moveResourcesBetweenSystems',
      arguments: {
        resources: [`${USER}.DATA.INPUT`],
        sourceSystem: SOURCE_HOST,
        targetSystem: SOURCE_HOST,
        rename: [`${USER}.DATA.INPUT=${USER}.DATA.X`],
      },
    });
    expect(same.isError).toBe(true);
    expect(await exists(dsPath(SOURCE_HOST, `${USER}.DATA.INPUT`))).toBe(true);
  });
});
