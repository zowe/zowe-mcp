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

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ParsedConnectionSpec } from '../src/zos/native/connection-spec.js';
import type { NativeBackendOptions } from '../src/zos/native/native-backend.js';
import { NativeBackend } from '../src/zos/native/native-backend.js';

const SOURCE = 'lpar1.example.com';
const TARGET = 'lpar2.example.com';
const ARCHIVE = 'PAX ARCHIVE BYTES';

/** Fake SDK client with the APIs that the backup operations use. */
function createFakeClient() {
  const received: string[] = [];
  const client = {
    received,
    backup: {
      create: vi.fn((req: { resources: string[]; file: string }) =>
        Promise.resolve({ success: true, file: req.file, resourceCount: req.resources.length })
      ),
      restore: vi.fn((_req: Record<string, unknown>) =>
        Promise.resolve({ success: true, resourceCount: 2 })
      ),
    },
    uss: {
      createFile: vi.fn(() => Promise.resolve({ success: true })),
      deleteFile: vi.fn((_req: { fspath: string; recursive?: boolean }) =>
        Promise.resolve({ success: true })
      ),
      readFile: vi.fn(
        async (req: { stream: () => Writable }, progress?: (percent: number) => void) => {
          const stream = req.stream();
          await new Promise<void>((resolve, reject) => {
            stream.on('error', reject);
            stream.end(ARCHIVE, () => resolve());
          });
          progress?.(100);
          return { success: true };
        }
      ),
      writeFile: vi.fn(async (req: { stream: () => Readable }) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req.stream()) {
          chunks.push(Buffer.from(chunk as Buffer));
        }
        received.push(Buffer.concat(chunks).toString());
        return { success: true };
      }),
    },
    ds: {
      listDatasets: vi.fn((req: { pattern: string }) =>
        Promise.resolve({
          items: [{ name: `${req.pattern}  `, dsorg: req.pattern.includes('VSAM') ? 'VS' : 'PS' }],
        })
      ),
      deleteVsam: vi.fn((_req: { dsname: string }) => Promise.resolve({ success: true })),
      deleteDataset: vi.fn((_req: { dsname: string }) => Promise.resolve({ success: true })),
    },
  };
  return client;
}

type FakeClient = ReturnType<typeof createFakeClient>;

function createBackend(clients: Record<string, FakeClient>, responseTimeoutSec?: number) {
  const evict = vi.fn((_spec: ParsedConnectionSpec) => undefined);
  const options = {
    getSpec: (systemId: string): ParsedConnectionSpec | undefined =>
      systemId in clients ? { user: 'USER', host: systemId, port: 22 } : undefined,
    credentialProvider: {
      getCredentials: vi.fn().mockResolvedValue({ user: 'USER', password: 'secret' }),
      markInvalid: vi.fn(),
    },
    clientCache: {
      getOrCreate: vi.fn((spec: ParsedConnectionSpec) => Promise.resolve(clients[spec.host])),
      evict,
      hasKey: vi.fn().mockReturnValue(true),
    },
    onPasswordInvalid: vi.fn(),
    ...(responseTimeoutSec !== undefined ? { getResponseTimeout: () => responseTimeoutSec } : {}),
  } as unknown as NativeBackendOptions;
  return { backend: new NativeBackend(options), evict };
}

/** Hosts whose connection the error handler removed from the cache. */
function evictedHosts(evict: ReturnType<typeof createBackend>['evict']): string[] {
  return evict.mock.calls.map(([spec]) => spec.host);
}

describe('NativeBackend backup operations', () => {
  let source: FakeClient;
  let target: FakeClient;
  let backend: NativeBackend;
  let evict: ReturnType<typeof createBackend>['evict'];
  let workDir: string;

  beforeEach(async () => {
    source = createFakeClient();
    target = createFakeClient();
    ({ backend, evict } = createBackend({ [SOURCE]: source, [TARGET]: target }));
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zowe-mcp-native-backup-'));
  });

  afterEach(async () => {
    await fs.rm(workDir, { recursive: true, force: true });
  });

  describe('transferResources', () => {
    it('sends the archive from the source system to the target system as a stream', async () => {
      const result = await backend.transferResources(SOURCE, TARGET, ['USER.VSAM.KSDS', '/u/x'], {
        backup: { volume: 'VOL001', primarySpace: 50 },
        restore: { rename: ['USER.VSAM.KSDS=USER.VSAM.NEW'], replace: true, catalog: 'UCAT' },
      });

      expect(result).toEqual({ resourceCount: 2, deleted: [], deleteErrors: [] });
      const sourceFile = source.backup.create.mock.calls[0][0].file;
      expect(source.backup.create).toHaveBeenCalledWith({
        resources: ['USER.VSAM.KSDS', '/u/x'],
        file: sourceFile,
        volume: 'VOL001',
        primarySpace: 50,
      });
      expect(target.received).toEqual([ARCHIVE]);
      const targetFile = target.backup.restore.mock.calls[0][0].file as string;
      expect(targetFile).not.toBe(sourceFile);
      expect(target.backup.restore).toHaveBeenCalledWith({
        file: targetFile,
        rename: ['USER.VSAM.KSDS=USER.VSAM.NEW'],
        replace: true,
        catalog: 'UCAT',
      });
      // Only the owner can read the archive on the target system
      expect(target.uss.createFile).toHaveBeenCalledWith({
        fspath: targetFile,
        permissions: '600',
      });
      // The temporary archives are deleted on the two systems
      expect(source.uss.deleteFile).toHaveBeenCalledWith({ fspath: sourceFile });
      expect(target.uss.deleteFile).toHaveBeenCalledWith({ fspath: targetFile });
      expect(source.ds.deleteVsam).not.toHaveBeenCalled();
      expect(source.ds.deleteDataset).not.toHaveBeenCalled();
    });

    it('gives the same result when the target connection sorts before the source connection', async () => {
      const result = await backend.transferResources(TARGET, SOURCE, ['USER.DATA']);

      expect(result.resourceCount).toBe(2);
      expect(target.backup.create).toHaveBeenCalledTimes(1);
      expect(source.received).toEqual([ARCHIVE]);
      expect(source.backup.restore).toHaveBeenCalledTimes(1);
    });

    it('deletes each source resource with the correct API after a move', async () => {
      source.ds.deleteDataset.mockRejectedValueOnce(new Error('data set in use'));
      target.backup.restore.mockResolvedValueOnce({ success: true, resourceCount: 4 });

      const result = await backend.transferResources(
        SOURCE,
        TARGET,
        ['USER.VSAM.KSDS', 'USER.SEQ', 'USER.SEQ2', '/u/x/dir'],
        { deleteSource: true }
      );

      expect(source.ds.deleteVsam).toHaveBeenCalledWith({ dsname: 'USER.VSAM.KSDS' });
      expect(source.ds.deleteDataset).toHaveBeenCalledWith({ dsname: 'USER.SEQ' });
      expect(source.ds.deleteDataset).toHaveBeenCalledWith({ dsname: 'USER.SEQ2' });
      expect(source.uss.deleteFile).toHaveBeenCalledWith({ fspath: '/u/x/dir', recursive: true });
      expect(result.deleted).toEqual(['USER.VSAM.KSDS', 'USER.SEQ2', '/u/x/dir']);
      expect(result.deleteErrors).toEqual([{ resource: 'USER.SEQ', message: 'data set in use' }]);
      expect(target.ds.deleteVsam).not.toHaveBeenCalled();
    });

    it('keeps the source resources when the restore fails', async () => {
      target.backup.restore.mockRejectedValueOnce(new Error('ADR380E data set exists'));

      await expect(
        backend.transferResources(SOURCE, TARGET, ['USER.VSAM.KSDS', 'USER.SEQ'], {
          deleteSource: true,
        })
      ).rejects.toThrow('ADR380E data set exists');

      expect(source.ds.deleteVsam).not.toHaveBeenCalled();
      expect(source.ds.listDatasets).not.toHaveBeenCalled();
      // The temporary archives are still deleted
      expect(source.uss.deleteFile).toHaveBeenCalledTimes(1);
      expect(target.uss.deleteFile).toHaveBeenCalledTimes(1);
    });

    it('stops the upload when the download fails', async () => {
      source.uss.readFile.mockRejectedValueOnce(new Error('read failed'));

      await expect(backend.transferResources(SOURCE, TARGET, ['USER.DATA'])).rejects.toThrow(
        'read failed'
      );

      expect(target.backup.restore).not.toHaveBeenCalled();
      // The upload started, ended with the closed stream, and received no data
      expect(target.uss.writeFile).toHaveBeenCalledTimes(1);
      expect(target.received).toEqual([]);
      expect(target.uss.deleteFile).toHaveBeenCalledTimes(1);
    });

    it('reports the upload error when the upload fails first', async () => {
      target.uss.writeFile.mockRejectedValueOnce(new Error('write failed'));

      await expect(backend.transferResources(SOURCE, TARGET, ['USER.DATA'])).rejects.toThrow(
        'write failed'
      );

      expect(target.backup.restore).not.toHaveBeenCalled();
      expect(source.uss.deleteFile).toHaveBeenCalledTimes(1);
    });

    it('keeps the source resources when the target system restored fewer resources', async () => {
      // The fake restore reports 2 resources, and the archive has 3
      const result = await backend.transferResources(
        SOURCE,
        TARGET,
        ['USER.VSAM.KSDS', 'USER.SEQ', '/u/x/dir'],
        { deleteSource: true }
      );

      expect(result.deleted).toEqual([]);
      expect(result.deleteErrors.map(e => e.resource)).toEqual([
        'USER.VSAM.KSDS',
        'USER.SEQ',
        '/u/x/dir',
      ]);
      expect(result.deleteErrors[0].message).toContain('Not deleted');
      expect(source.ds.deleteVsam).not.toHaveBeenCalled();
      expect(source.ds.deleteDataset).not.toHaveBeenCalled();
      expect(source.uss.deleteFile).not.toHaveBeenCalledWith(
        expect.objectContaining({ recursive: true })
      );
    });

    it('resets only the connection of the system that caused the error', async () => {
      // SOURCE sorts first, so the source connection is the outer connection
      source.backup.create.mockRejectedValueOnce(new Error('Connection lost'));
      await expect(backend.transferResources(SOURCE, TARGET, ['USER.DATA'])).rejects.toThrow(
        'Connection lost'
      );
      expect(evictedHosts(evict)).toEqual([SOURCE]);

      evict.mockClear();
      target.backup.restore.mockRejectedValueOnce(new Error('Connection lost'));
      await expect(backend.transferResources(SOURCE, TARGET, ['USER.DATA'])).rejects.toThrow(
        'Connection lost'
      );
      expect(evictedHosts(evict)).toEqual([TARGET]);

      // In the opposite direction the source connection is the inner connection
      evict.mockClear();
      target.backup.create.mockRejectedValueOnce(new Error('Connection lost'));
      await expect(backend.transferResources(TARGET, SOURCE, ['USER.DATA'])).rejects.toThrow(
        'Connection lost'
      );
      expect(evictedHosts(evict)).toEqual([TARGET]);

      evict.mockClear();
      source.backup.restore.mockRejectedValueOnce(new Error('Connection lost'));
      await expect(backend.transferResources(TARGET, SOURCE, ['USER.DATA'])).rejects.toThrow(
        'Connection lost'
      );
      expect(evictedHosts(evict)).toEqual([SOURCE]);
    });

    it('does not delete the source resources after the operation timeout', async () => {
      // Timeout: 0.005 s times the backup scale of 10 = 50 ms. The restore completes after 150 ms.
      ({ backend } = createBackend({ [SOURCE]: source, [TARGET]: target }, 0.005));
      target.backup.restore.mockImplementationOnce(
        () =>
          new Promise(resolve =>
            setTimeout(() => resolve({ success: true, resourceCount: 1 }), 150)
          )
      );

      await expect(
        backend.transferResources(SOURCE, TARGET, ['USER.VSAM.KSDS'], { deleteSource: true })
      ).rejects.toThrow(/timed out/);
      await new Promise(resolve => setTimeout(resolve, 300));

      expect(target.backup.restore).toHaveBeenCalledTimes(1);
      expect(source.ds.listDatasets).not.toHaveBeenCalled();
      expect(source.ds.deleteVsam).not.toHaveBeenCalled();
    });

    it('uses one archive and no stream on one connection', async () => {
      const result = await backend.transferResources(SOURCE, SOURCE, ['USER.VSAM.KSDS'], {
        restore: { rename: ['USER.VSAM.KSDS=USER.VSAM.COPY'] },
      });

      expect(result.resourceCount).toBe(2);
      const file = source.backup.create.mock.calls[0][0].file;
      expect(source.backup.restore).toHaveBeenCalledWith({
        file,
        rename: ['USER.VSAM.KSDS=USER.VSAM.COPY'],
      });
      expect(source.uss.readFile).not.toHaveBeenCalled();
      expect(source.uss.writeFile).not.toHaveBeenCalled();
      expect(source.uss.deleteFile).toHaveBeenCalledTimes(1);
      expect(target.backup.restore).not.toHaveBeenCalled();
    });

    it('throws when a system has no connection', async () => {
      await expect(backend.transferResources(SOURCE, 'unknown', ['USER.DATA'])).rejects.toThrow(
        'No connection spec for system "unknown"'
      );
      expect(source.backup.create).not.toHaveBeenCalled();
    });
  });

  describe('backupToFile', () => {
    it('runs the backup and downloads the archive to the local file', async () => {
      const localFile = path.join(workDir, 'out.pax');
      const steps: string[] = [];

      const result = await backend.backupToFile(
        SOURCE,
        ['USER.VSAM.KSDS'],
        localFile,
        { jobCard: "//USERB JOB ,'X'" },
        undefined,
        msg => steps.push(msg)
      );

      expect(result).toEqual({ resourceCount: 1, bytesWritten: ARCHIVE.length });
      expect(await fs.readFile(localFile, 'utf-8')).toBe(ARCHIVE);
      const request = source.backup.create.mock.calls[0][0] as Record<string, unknown>;
      expect(request).toMatchObject({
        resources: ['USER.VSAM.KSDS'],
        jobCard: "//USERB JOB ,'X'",
      });
      expect(source.uss.deleteFile).toHaveBeenCalledWith({ fspath: request.file });
      expect(steps).toContain('Downloading the archive (100%)');
    });

    it('removes the local file when the download fails', async () => {
      const localFile = path.join(workDir, 'out.pax');
      source.uss.readFile.mockImplementationOnce(async (req: { stream: () => Writable }) => {
        const stream = req.stream();
        await new Promise<void>(resolve => stream.write('PARTIAL', () => resolve()));
        expect(await fs.readFile(localFile, 'utf-8')).toBe('PARTIAL');
        throw new Error('download failed');
      });

      await expect(backend.backupToFile(SOURCE, ['USER.DATA'], localFile)).rejects.toThrow(
        'download failed'
      );

      await expect(fs.access(localFile)).rejects.toThrow();
    });
  });

  describe('restoreFromFile', () => {
    it('uploads the local archive and restores it', async () => {
      const localFile = path.join(workDir, 'in.pax');
      await fs.writeFile(localFile, ARCHIVE);

      const result = await backend.restoreFromFile(TARGET, localFile, {
        rename: ['USER.A=USER.B'],
        replace: true,
      });

      expect(result).toEqual({ resourceCount: 2, bytesRead: ARCHIVE.length });
      expect(target.received).toEqual([ARCHIVE]);
      const request = target.backup.restore.mock.calls[0][0];
      expect(request).toMatchObject({ rename: ['USER.A=USER.B'], replace: true });
      expect(target.uss.deleteFile).toHaveBeenCalledWith({ fspath: request.file });
    });

    it('throws when the local archive does not exist', async () => {
      await expect(
        backend.restoreFromFile(TARGET, path.join(workDir, 'missing.pax'))
      ).rejects.toThrow(/ENOENT/);
      expect(target.backup.restore).not.toHaveBeenCalled();
    });
  });
});
