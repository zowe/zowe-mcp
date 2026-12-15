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

import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { handleServerEvent } from '../event-handler';
import type { ExplorerProfileApi } from '../zowe-profile';

/**
 * Stands in for Zowe Explorer's `JobFSProvider`, with the three behaviors that matter when a
 * spool file is opened from a URI instead of the Jobs tree:
 *
 * - `stat` and `readDirectory` only see entries that already exist in memory (`fetch=true` is
 *   ignored for jobs).
 * - `readFile` creates the job entry and every spool entry of that job, then fails if the
 *   requested name is not one of them.
 * - Spool entries are named by Explorer (`jobname.jobid.stepname.ddname.id` with z/OSMF,
 *   `stepname.ddname.id` with Zowe Remote SSH), never by the bare numeric ID.
 *
 * Jobs listed in `unavailableJobIds` fail every read with `Unavailable`, as Explorer does when
 * sign-in or the connection fails.
 */
class FakeJobFs implements vscode.FileSystemProvider {
  private readonly changes = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  private readonly loadedJobs = new Map<string, string[]>();
  public readonly onDidChangeFile = this.changes.event;

  public constructor(
    private readonly spoolNamesByJobId: Record<string, string[]>,
    private readonly unavailableJobIds: ReadonlySet<string> = new Set()
  ) {}

  public dispose(): void {
    this.changes.dispose();
  }

  private static split(uri: vscode.Uri): { jobId?: string; spoolName?: string } {
    const [, jobId, spoolName] = uri.path.split('/').filter(Boolean);
    return { jobId, spoolName };
  }

  public watch(): vscode.Disposable {
    return new vscode.Disposable(() => undefined);
  }

  public stat(uri: vscode.Uri): vscode.FileStat {
    const { jobId, spoolName } = FakeJobFs.split(uri);
    const loaded = jobId === undefined ? undefined : this.loadedJobs.get(jobId);
    if (loaded === undefined || (spoolName !== undefined && !loaded.includes(spoolName))) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    const type = spoolName === undefined ? vscode.FileType.Directory : vscode.FileType.File;
    return { type, size: 0, ctime: 0, mtime: 0 };
  }

  public readDirectory(uri: vscode.Uri): [string, vscode.FileType][] {
    const { jobId } = FakeJobFs.split(uri);
    const loaded = jobId === undefined ? undefined : this.loadedJobs.get(jobId);
    if (loaded === undefined) throw vscode.FileSystemError.FileNotFound(uri);
    return loaded.map(name => [name, vscode.FileType.File]);
  }

  public readFile(uri: vscode.Uri): Uint8Array {
    const { jobId, spoolName } = FakeJobFs.split(uri);
    if (jobId !== undefined && this.unavailableJobIds.has(jobId)) {
      throw vscode.FileSystemError.Unavailable(`Sign-in failed for ${jobId}`);
    }
    const onHost = jobId === undefined ? undefined : this.spoolNamesByJobId[jobId];
    if (jobId === undefined || spoolName === undefined || onHost === undefined) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    this.loadedJobs.set(jobId, onHost);
    if (!onHost.includes(spoolName)) throw vscode.FileSystemError.FileNotFound(uri);
    return Buffer.from(`contents of ${spoolName}`, 'utf8');
  }

  public createDirectory(): void {
    throw vscode.FileSystemError.NoPermissions();
  }

  public writeFile(): void {
    throw vscode.FileSystemError.NoPermissions();
  }

  public delete(): void {
    throw vscode.FileSystemError.NoPermissions();
  }

  public rename(): void {
    throw vscode.FileSystemError.NoPermissions();
  }
}

suite('Open job spool file in editor', () => {
  const profile = { profName: 'jobs.zosmf' };
  const getExtension = vscode.extensions.getExtension;
  const showErrorMessage = vscode.window.showErrorMessage;
  let disposables: vscode.Disposable[] = [];
  let log: vscode.LogOutputChannel;

  suiteSetup(() => {
    const api: ExplorerProfileApi = {
      getExplorerExtenderApi: () => ({
        getProfilesCache: () => ({
          getProfileInfo: () =>
            Promise.resolve({
              getDefaultProfile: () => profile,
              getAllProfiles: (type: string) => (type === 'zosmf' ? [profile] : []),
              mergeArgsForProfile: () => ({ knownArgs: [] }),
            }),
        }),
      }),
    };
    vscode.extensions.getExtension = <T>(id: string) =>
      id === 'Zowe.vscode-extension-for-zowe'
        ? ({ activate: () => Promise.resolve(api) } as unknown as vscode.Extension<T>)
        : getExtension<T>(id);

    const jobs = new FakeJobFs(
      {
        // z/OSMF naming
        JOB00123: ['MYJOB.JOB00123.JES2.JESMSGLG.2', 'MYJOB.JOB00123.STEP1.SYSOUT.102'],
        // Zowe Remote SSH naming
        JOB00456: ['STEP1.SYSOUT.102', 'JES2.JESMSGLG.2', 'JES2.JESJCL.3'],
        JOB00789: ['MYJOB.JOB00789.JES2.JESMSGLG.2'],
        // national characters are valid in job and step names
        JOB00321: ['PAY$ROLL.JOB00321.STEP#1.SYSOUT.104'],
        JOB09999: ['MYJOB.JOB09999.JES2.JESMSGLG.2'],
      },
      new Set(['JOB09999'])
    );
    log = vscode.window.createOutputChannel('Job spool editor test', { log: true });
    disposables = [
      jobs,
      vscode.workspace.registerFileSystemProvider('zowe-jobs', jobs, { isReadonly: true }),
      log,
    ];
  });

  suiteTeardown(() => {
    vscode.extensions.getExtension = getExtension;
    vscode.window.showErrorMessage = showErrorMessage;
    for (const disposable of disposables) disposable.dispose();
  });

  /** Sends the event and resolves with the opened spool name, or with the error message shown. */
  async function openSpool(
    jobId: string,
    jobFileId: number
  ): Promise<{ opened?: string; error?: string }> {
    let listener: vscode.Disposable | undefined;
    const opened = new Promise<{ opened: string }>(resolve => {
      listener = vscode.window.onDidChangeActiveTextEditor(editor => {
        const uri = editor?.document.uri;
        const segments = uri?.path.split('/').filter(Boolean) ?? [];
        if (uri?.scheme === 'zowe-jobs' && segments[1] === jobId) {
          resolve({ opened: segments[2] });
        }
      });
    });
    const failed = new Promise<{ error: string }>(resolve => {
      vscode.window.showErrorMessage = (message: string) => {
        resolve({ error: message });
        return Promise.resolve(undefined);
      };
    });
    const timeout = AbortSignal.timeout(5000);
    const timedOut = new Promise<never>((_, reject) => {
      timeout.addEventListener(
        'abort',
        () => reject(new Error(`No editor and no error for ${jobId} spool ${jobFileId}`)),
        { once: true }
      );
    });
    try {
      handleServerEvent(log, {
        type: 'open-job-in-editor',
        data: { jobId, jobFileId, connectionKind: 'zosmf' },
        timestamp: Date.now(),
      });
      return await Promise.race([opened, failed, timedOut]);
    } finally {
      listener?.dispose();
      vscode.window.showErrorMessage = showErrorMessage;
    }
  }

  test('opens a spool file that Explorer names in the z/OSMF style', async () => {
    assert.deepEqual(await openSpool('JOB00123', 102), {
      opened: 'MYJOB.JOB00123.STEP1.SYSOUT.102',
    });
  });

  test('opens a spool file that Explorer names in the Zowe Remote SSH style', async () => {
    assert.deepEqual(await openSpool('JOB00456', 3), { opened: 'JES2.JESJCL.3' });
  });

  test('matches the whole spool ID, not a suffix of a longer one', async () => {
    assert.deepEqual(await openSpool('JOB00456', 2), { opened: 'JES2.JESMSGLG.2' });
  });

  test('opens a spool file whose name has national characters', async () => {
    assert.deepEqual(await openSpool('JOB00321', 104), {
      opened: 'PAY$ROLL.JOB00321.STEP#1.SYSOUT.104',
    });
  });

  test('reports a spool ID the job does not have and opens no editor', async () => {
    const result = await openSpool('JOB00789', 999);
    assert.equal(result.opened, undefined);
    assert.match(result.error ?? '', /^Could not open in Zowe Explorer: /);
  });

  test('shows the cause when Explorer cannot read the job, not only "not found"', async () => {
    const result = await openSpool('JOB09999', 2);
    assert.equal(result.opened, undefined);
    assert.match(
      result.error ?? '',
      /^Could not open in Zowe Explorer: .*Sign-in failed for JOB09999/
    );
  });
});
