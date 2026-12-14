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
 * Filesystem-backed mock implementation of {@link ZosBackend}.
 *
 * Uses a local directory that mirrors the z/OS data set namespace with
 * a DSFS-inspired layout:
 *
 * ```
 * zowe-mcp-mock-data/
 *   systems.json
 *   sys1.example.com/
 *     USER/                     # HLQ directory
 *       SRC.COBOL/                 # PDS or PDS/E → directory
 *         HELLO.cbl               # member → file
 *       LOAD.JCL                  # sequential data set → file
 * ```
 *
 * Metadata is stored in `_meta.json` files alongside data sets.
 * ETags are derived from file modification timestamps.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { getLogger } from '../../server.js';
import type {
  BackendProgressCallback,
  BackupToFileResult,
  CertActionResult,
  ConnectCertificateOptions,
  CreateBackupOptions,
  CreateDatasetApplied,
  CreateDatasetOptions,
  CreateDatasetResult,
  CreateUssFileOptions,
  DatasetAttributes,
  DatasetEntry,
  DatasetOrg,
  DeleteCertificateOptions,
  ExportCertificateOptions,
  ExportCertificateResult,
  ImportCertificateOptions,
  ImportCertificateResult,
  JobEntry,
  JobFileEntry,
  JobStatusResult,
  ListApfResult,
  ListJobsOptions,
  ListLinklistResult,
  ListParmlibResult,
  ListProclibResult,
  ListUssFilesOptions,
  MemberEntry,
  ReadDatasetResult,
  ReadJobFileResult,
  ReadUssFileResult,
  RecordFormat,
  RenameCertificateOptions,
  RestoreBackupOptions,
  RestoreFromFileResult,
  SearchInDatasetOptions,
  SearchInDatasetResult,
  SetDefaultCertificateOptions,
  ShowCertificateOptions,
  ShowCertificateResult,
  SubmitJobResult,
  TransferResourcesOptions,
  TransferResourcesResult,
  TrustCertificateOptions,
  UssFileEntry,
  ViewSyslogOptions,
  ViewSyslogResult,
  WriteDatasetResult,
  WriteUssFileResult,
  ZosBackend,
} from '../backend.js';
import { memberPatternToRegExp } from '../member-pattern.js';
import { runSearchWithListAndRead } from '../search-runner.js';
import type { SystemId } from '../system.js';
import type { MockDatasetMeta } from './mock-types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Convert a fully-qualified data set name to a filesystem path relative
 * to the system directory.
 *
 * `USER.SRC.COBOL` → `USER/SRC.COBOL`
 *
 * The first qualifier (HLQ) becomes a directory; the remaining qualifiers
 * stay dot-separated as the file/directory name within the HLQ directory.
 */
function dsnToRelPath(dsn: string): string {
  const upper = dsn.toUpperCase();
  const dotIdx = upper.indexOf('.');
  if (dotIdx === -1) {
    // Single-qualifier name — just the HLQ directory itself
    return upper;
  }
  const hlq = upper.slice(0, dotIdx);
  const rest = upper.slice(dotIdx + 1);
  return path.join(hlq, rest);
}

/** Compute an ETag from a file's mtime. */
function computeEtag(mtimeMs: number): string {
  return createHash('md5').update(String(mtimeMs)).digest('hex');
}

/** Read and parse a `_meta.json` file, returning `undefined` if not found. */
async function readMeta(metaPath: string): Promise<MockDatasetMeta | undefined> {
  try {
    const raw = await fs.readFile(metaPath, 'utf-8');
    return JSON.parse(raw) as MockDatasetMeta;
  } catch {
    return undefined;
  }
}

/** Check if a path is a directory. */
async function isDirectory(p: string): Promise<boolean> {
  try {
    const stat = await fs.stat(p);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

/** Check if a path exists. */
async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Match a data set name against a z/OS-style pattern.
 *
 * - `*` matches any characters within a single qualifier
 * - `**` matches any number of qualifiers
 * - A trailing `*` as the last qualifier (e.g. `USER.*`) is treated
 *   as `**` — matching across any number of remaining qualifiers.
 *   This follows the standard ISPF 3.4 convention where `USER.*`
 *   lists all data sets under the USER HLQ.
 */
export function matchPattern(dsn: string, pattern: string): boolean {
  const qualifiers = pattern.split('.');

  // Trailing lone `*` → treat as `**` (match any remaining qualifiers)
  if (qualifiers.length >= 2 && qualifiers[qualifiers.length - 1] === '*') {
    qualifiers[qualifiers.length - 1] = '**';
  }

  // Convert z/OS pattern to regex
  const regexStr = qualifiers
    .map(q => {
      if (q === '**') return '.*';
      // Escape regex metacharacters in each literal piece; `*` becomes "match within qualifier".
      return q
        .split('*')
        .map(piece => piece.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
        .join('[^.]*');
    })
    .join('\\.');

  const regex = new RegExp(`^${regexStr}$`, 'i');
  return regex.test(dsn);
}

// ---------------------------------------------------------------------------
// Backup archive (mock format)
// ---------------------------------------------------------------------------

/** One file of a resource in a mock backup archive. */
interface MockBackupFile {
  /** Path relative to the resource. Empty for a resource that is one file. */
  path: string;
  /** Content as base64. */
  data: string;
}

/** One data set or USS path in a mock backup archive. */
interface MockBackupResource {
  type: 'dataset' | 'uss';
  /** Data set name or absolute USS path. */
  name: string;
  /** True for a PDS, a PDS/E, or a USS directory. */
  directory: boolean;
  files: MockBackupFile[];
  /** Content of the metadata file of a sequential data set. */
  meta?: string;
}

/**
 * Mock backup archive. The real backend makes a pax archive of DFSMSdss dumps.
 * The mock backend keeps the same operations with a JSON document.
 */
export interface MockBackupArchive {
  format: typeof MOCK_BACKUP_FORMAT;
  version: 1;
  resources: MockBackupResource[];
}

const MOCK_BACKUP_FORMAT = 'zowe-mcp-mock-backup';

/** Options of a mock restore. Same meaning as `RestoreBackupOptions`. */
export interface MockRestoreOptions {
  replace?: boolean;
  rename?: string[];
}

/** Reads all files below `root` (or `root` itself when it is a file). */
async function readBackupFiles(root: string, relative = ''): Promise<MockBackupFile[]> {
  const current = path.join(root, relative);
  if (!(await isDirectory(current))) {
    return [{ path: relative, data: (await fs.readFile(current)).toString('base64') }];
  }
  const files: MockBackupFile[] = [];
  for (const entry of (await fs.readdir(current)).sort()) {
    files.push(...(await readBackupFiles(root, relative ? `${relative}/${entry}` : entry)));
  }
  return files;
}

/** Parses and checks a mock backup archive. The archive can come from a source that is not trusted. */
export function parseMockBackupArchive(text: string): MockBackupArchive {
  let archive: MockBackupArchive;
  try {
    archive = JSON.parse(text) as MockBackupArchive;
  } catch {
    throw new Error('The file is not a backup archive.');
  }
  if (archive?.format !== MOCK_BACKUP_FORMAT || !Array.isArray(archive.resources)) {
    throw new Error('The file is not a backup archive.');
  }
  for (const resource of archive.resources) {
    const validType = resource?.type === 'dataset' || resource?.type === 'uss';
    const validMeta = resource?.meta === undefined || typeof resource.meta === 'string';
    if (!validType || typeof resource.name !== 'string' || !Array.isArray(resource.files)) {
      throw new Error('The backup archive has an entry that is not valid.');
    }
    if (!validMeta) {
      throw new Error('The backup archive has an entry that is not valid.');
    }
    checkBackupResourceName(resource.type, resource.name);
    for (const file of resource.files) {
      if (typeof file?.path !== 'string' || typeof file.data !== 'string') {
        throw new Error('The backup archive has an entry that is not valid.');
      }
      const segments = file.path.split(/[\\/]/);
      if (path.isAbsolute(file.path) || segments.includes('..')) {
        throw new Error(`The backup archive has an unsafe path: ${file.path}`);
      }
    }
  }
  return archive;
}

/** Full data set name: one to 22 qualifiers of one to eight characters, 44 characters in total. */
const MOCK_BACKUP_DSN = /^[A-Z$#@][A-Z0-9$#@-]{0,7}(\.[A-Z$#@][A-Z0-9$#@-]{0,7})*$/;

/**
 * Checks the name of a resource before the mock backend makes a filesystem path from it.
 * The name comes from an archive or from a rename rule, so it can have parts that leave the mock directory.
 */
function checkBackupResourceName(type: MockBackupResource['type'], name: string): void {
  if (type === 'uss') {
    const segments = name.split('/');
    const safe = name.startsWith('/') && !segments.includes('..') && !name.includes('\\');
    if (!safe || segments.every(segment => segment === '')) {
      throw new Error(`The backup archive has an unsafe path: ${name}`);
    }
  } else if (!MOCK_BACKUP_DSN.test(name) || name.length > 44) {
    throw new Error(`The backup archive has a data set name that is not valid: ${name}`);
  }
}

/** Returns the new name of a resource after the `OLD=NEW` rename rules. */
function applyBackupRename(resource: MockBackupResource, rename: string[] | undefined): string {
  for (const rule of rename ?? []) {
    const eq = rule.indexOf('=');
    if (eq <= 0 || eq === rule.length - 1) {
      throw new Error(`invalid rename '${rule}'; use the format OLD=NEW`);
    }
    const oldName = rule.slice(0, eq).trim();
    const newName = rule.slice(eq + 1).trim();
    if (oldName.startsWith('/') !== (resource.type === 'uss')) continue;
    if (resource.type === 'uss') {
      if (!newName.startsWith('/')) {
        throw new Error(
          `invalid rename '${rule}'; the new name of a USS path must be an absolute path`
        );
      }
      if (resource.name === oldName) return newName;
      if (resource.name.startsWith(`${oldName}/`)) {
        return newName + resource.name.slice(oldName.length);
      }
    } else if (matchPattern(resource.name, oldName)) {
      if (/[*%]/.test(newName)) {
        throw new Error(
          `invalid rename '${rule}'; the mock backend needs a full new data set name`
        );
      }
      return newName.toUpperCase();
    }
  }
  return resource.name;
}

/** Sets the data set name in the content of a mock metadata file. */
function renameInMeta(raw: string, dsn: string): string {
  try {
    const meta = JSON.parse(raw) as MockDatasetMeta;
    if (typeof meta.dsn !== 'string') return raw;
    return JSON.stringify({ ...meta, dsn }, null, 2);
  } catch {
    return raw;
  }
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

export class FilesystemMockBackend implements ZosBackend {
  constructor(private readonly mockDir: string) {}

  /** Resolve the filesystem path for a system's data directory. */
  private systemDir(systemId: SystemId): string {
    return path.join(this.mockDir, systemId);
  }

  /** Resolve the filesystem path for a data set (file or directory). */
  private datasetPath(systemId: SystemId, dsn: string): string {
    return path.join(this.systemDir(systemId), dsnToRelPath(dsn));
  }

  /** Resolve the filesystem path for a USS path (e.g. /u/myuser -> mockDir/uss/systemId/u/myuser). */
  private ussPath(systemId: SystemId, ussPath: string): string {
    const normalized = ussPath.replace(/\/+/g, '/').replace(/^\//, '').trim() || '';
    return path.join(this.mockDir, 'uss', systemId, normalized);
  }

  async listDatasets(
    systemId: SystemId,
    pattern: string,
    volser?: string,
    userId?: string,
    attributes?: boolean,
    _progress?: BackendProgressCallback
  ): Promise<DatasetEntry[]> {
    void [volser, userId, _progress];
    const sysDir = this.systemDir(systemId);
    if (!(await pathExists(sysDir))) {
      return [];
    }

    const results: DatasetEntry[] = [];
    const includeAttrs = attributes !== false;

    // Walk HLQ directories
    const hlqDirs = await fs.readdir(sysDir);
    for (const hlq of hlqDirs) {
      const hlqPath = path.join(sysDir, hlq);
      if (!(await isDirectory(hlqPath))) continue;
      // Skip hidden files and systems.json
      if (hlq.startsWith('.') || hlq.endsWith('.json')) continue;

      const entries = await fs.readdir(hlqPath);
      for (const entry of entries) {
        if (entry === '_meta.json' || entry.endsWith('_meta.json') || entry.startsWith('.'))
          continue;

        const dsn = `${hlq}.${entry}`.toUpperCase();
        const fullPath = path.join(hlqPath, entry);

        if (!matchPattern(dsn, pattern)) continue;

        if (!includeAttrs) {
          results.push({ dsn });
          continue;
        }

        const isDir = await isDirectory(fullPath);
        const metaPath = isDir
          ? path.join(fullPath, '_meta.json')
          : path.join(hlqPath, `${entry}_meta.json`);
        const meta = await readMeta(metaPath);

        results.push({
          dsn: meta?.dsn ?? dsn,
          dsorg: (meta?.dsorg as DatasetOrg | undefined) ?? (isDir ? 'PO-E' : 'PS'),
          recfm: (meta?.recfm as RecordFormat | undefined) ?? 'FB',
          lrecl: meta?.lrecl ?? 80,
          blksz: meta?.blksz ?? 27920,
          volser: meta?.volser ?? 'VOL001',
          creationDate: meta?.creationDate,
        });
      }
    }

    return results.sort((a, b) => a.dsn.localeCompare(b.dsn));
  }

  async listMembers(
    systemId: SystemId,
    dsn: string,
    pattern?: string,
    _progress?: BackendProgressCallback
  ): Promise<MemberEntry[]> {
    void _progress;
    const dsPath = this.datasetPath(systemId, dsn);
    if (!(await isDirectory(dsPath))) {
      throw new Error(
        `Data set '${dsn}' is not a PDS or PDS/E on ${systemId}, or does not exist. ` +
          'Only partitioned data sets have members.'
      );
    }

    const entries = await fs.readdir(dsPath);
    const members: MemberEntry[] = [];

    for (const entry of entries) {
      if (entry === '_meta.json' || entry.startsWith('.')) continue;
      const entryPath = path.join(dsPath, entry);
      if (await isDirectory(entryPath)) continue;

      // Strip file extension to get member name
      const memberName = path.parse(entry).name.toUpperCase();

      if (pattern) {
        const regex = memberPatternToRegExp(pattern);
        if (regex && !regex.test(memberName)) continue;
      }

      members.push({ name: memberName });
    }

    return members.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Reads data set content. Result is always UTF-8. Mainframe encoding is ignored in mock (files are UTF-8).
   */
  async readDataset(
    systemId: SystemId,
    dsn: string,
    member?: string,
    encoding?: string,
    _progress?: BackendProgressCallback
  ): Promise<ReadDatasetResult> {
    void _progress;
    const dsPath = this.datasetPath(systemId, dsn);
    let filePath: string;

    if (member) {
      // PDS or PDS/E member — find the file in the data set directory
      const found = await this.findMemberFile(dsPath, member);
      if (!found) {
        throw new Error(
          `Member '${member}' not found in data set '${dsn}' on ${systemId}. ` +
            'Use listMembers to see available members.'
        );
      }
      filePath = found;
    } else {
      // Sequential data set — the data set itself is a file
      if (await isDirectory(dsPath)) {
        throw new Error(
          `Data set '${dsn}' is a PDS or PDS/E on ${systemId}. ` +
            'Specify a member name to read, or use listMembers to see available members.'
        );
      }
      if (!(await pathExists(dsPath))) {
        throw new Error(
          `Data set '${dsn}' not found on ${systemId}. ` +
            'Use listDatasets to see available data sets.'
        );
      }
      filePath = dsPath;
    }

    if (encoding === 'binary') {
      // Binary mode: text carries the file's raw bytes as base64
      const buf = await fs.readFile(filePath);
      const binStat = await fs.stat(filePath);
      return {
        text: buf.toString('base64'),
        etag: computeEtag(binStat.mtimeMs),
        encoding: 'binary',
      };
    }

    const text = await fs.readFile(filePath, 'utf-8');
    const stat = await fs.stat(filePath);
    const etag = computeEtag(stat.mtimeMs);

    return {
      text,
      etag,
      encoding: encoding ?? 'IBM-1047',
    };
  }

  async writeDataset(
    systemId: SystemId,
    dsn: string,
    content: string,
    member?: string,
    etag?: string,
    encoding?: string,
    startLine?: number,
    endLine?: number,
    _progress?: BackendProgressCallback
  ): Promise<WriteDatasetResult> {
    void _progress;
    const dsPath = this.datasetPath(systemId, dsn);
    let filePath: string;

    if (member) {
      // Ensure the PDS directory exists
      if (!(await pathExists(dsPath))) {
        throw new Error(
          `Data set '${dsn}' not found on ${systemId}. ` +
            'Create the data set first with createDataset.'
        );
      }
      const found = await this.findMemberFile(dsPath, member);
      filePath = found ?? path.join(dsPath, `${member.toUpperCase()}.cbl`);
    } else {
      if (await isDirectory(dsPath)) {
        throw new Error(
          `Data set '${dsn}' is a PDS or PDS/E on ${systemId}. ` +
            'Specify a member name to write.'
        );
      }
      filePath = dsPath;
    }

    if (startLine != null) {
      // Replace a block of records: read, replace line range, write.
      let currentText: string;
      try {
        currentText = await fs.readFile(filePath, 'utf-8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          currentText = '';
        } else {
          throw err;
        }
      }
      if (etag && currentText !== '') {
        const stat = await fs.stat(filePath);
        const currentEtag = computeEtag(stat.mtimeMs);
        if (currentEtag !== etag) {
          throw new Error(
            'Write failed: data set was modified since your last read (ETag mismatch). ' +
              'Re-read the data set to get the latest content and ETag before writing.'
          );
        }
      }
      const lines = currentText.split(/\r?\n/);
      const contentLines = content.split(/\r?\n/);
      const startIdx = startLine - 1;

      if (endLine != null) {
        // Replace [startLine, endLine] (inclusive) with content; line count need not match.
        const endIdx = Math.min(endLine - 1, lines.length - 1);
        const removeCount = Math.max(0, endIdx - startIdx + 1);
        while (lines.length < startIdx) {
          lines.push('');
        }
        lines.splice(startIdx, removeCount, ...contentLines);
      } else {
        // Replace N lines starting at startLine with N lines from content (backward compat).
        const N = contentLines.length;
        while (lines.length < startIdx + N) {
          lines.push('');
        }
        for (let i = 0; i < N; i++) {
          lines[startIdx + i] = contentLines[i];
        }
      }
      content = lines.join('\n');
    } else {
      // Full replace: ETag check for optimistic locking
      if (etag) {
        try {
          const stat = await fs.stat(filePath);
          const currentEtag = computeEtag(stat.mtimeMs);
          if (currentEtag !== etag) {
            throw new Error(
              'Write failed: data set was modified since your last read (ETag mismatch). ' +
                'Re-read the data set to get the latest content and ETag before writing.'
            );
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw err;
          }
          // File doesn't exist yet — ETag check is irrelevant for new files
        }
      }
    }

    // Ensure parent directory exists
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    if (encoding === 'binary') {
      // Binary mode: content is base64 of the raw bytes
      await fs.writeFile(filePath, Buffer.from(content, 'base64'));
    } else {
      await fs.writeFile(filePath, content, 'utf-8');
    }

    const stat = await fs.stat(filePath);
    return {
      etag: computeEtag(stat.mtimeMs),
    };
  }

  async createDataset(
    systemId: SystemId,
    dsn: string,
    options: CreateDatasetOptions,
    _progress?: BackendProgressCallback
  ): Promise<CreateDatasetResult> {
    void _progress;
    const dsPath = this.datasetPath(systemId, dsn);

    if (await pathExists(dsPath)) {
      throw new Error(
        `Data set '${dsn}' already exists on ${systemId}. ` +
          'Delete it first if you want to recreate it.'
      );
    }

    const DEFAULT_RECFM: RecordFormat = 'FB';
    const DEFAULT_LRECL = 80;
    const DEFAULT_BLKSZ = 27920;
    const MOCK_VOLSER = 'VOL001';
    const DEFAULT_DIRBLK = 5;

    const appliedRecfm = options.recfm ?? DEFAULT_RECFM;
    const appliedLrecl = options.lrecl ?? DEFAULT_LRECL;
    const appliedBlksz = options.blksz ?? DEFAULT_BLKSZ;
    // PDS (PO) uses directory blocks; PDS/E (PO-E) does not — match native.
    const appliedDirblk = options.type === 'PO' ? (options.dirblk ?? DEFAULT_DIRBLK) : undefined;

    const messages: string[] = [];
    if (options.recfm === undefined) {
      messages.push(`recfm defaulted to ${appliedRecfm}.`);
    }
    if (options.lrecl === undefined) {
      messages.push(`lrecl defaulted to ${appliedLrecl}.`);
    }
    if (options.blksz === undefined) {
      messages.push(`blksz defaulted to ${appliedBlksz}.`);
    }
    messages.push(`Volume ${MOCK_VOLSER} assigned by storage.`);
    if (options.type === 'PO') {
      if (options.dirblk === undefined) {
        messages.push(`dirblk defaulted to ${appliedDirblk} for partitioned data set.`);
      }
    }
    if (options.primary !== undefined || options.secondary !== undefined) {
      messages.push('Primary/secondary space request not applied in mock (filesystem layout).');
    }

    if (options.type === 'PO' || options.type === 'PO-E') {
      await fs.mkdir(dsPath, { recursive: true });
    } else {
      await fs.mkdir(path.dirname(dsPath), { recursive: true });
      await fs.writeFile(dsPath, '', 'utf-8');
    }

    const meta: MockDatasetMeta = {
      dsn,
      dsorg: options.type,
      recfm: appliedRecfm,
      lrecl: appliedLrecl,
      blksz: appliedBlksz,
      volser: MOCK_VOLSER,
      creationDate: new Date().toISOString().slice(0, 10),
    };

    const metaPath =
      options.type === 'PO' || options.type === 'PO-E'
        ? path.join(dsPath, '_meta.json')
        : path.join(path.dirname(dsPath), `${path.basename(dsPath)}_meta.json`);

    await fs.writeFile(metaPath, JSON.stringify(meta, null, 2), 'utf-8');

    // Same applied shape as native: primary/secondary always present (may be undefined).
    const applied: CreateDatasetApplied = {
      dsorg: options.type,
      recfm: appliedRecfm,
      lrecl: appliedLrecl,
      blksz: appliedBlksz,
      volser: MOCK_VOLSER,
      dirblk: appliedDirblk,
      primary: options.primary,
      secondary: options.secondary,
    };
    return { applied, messages };
  }

  async deleteDataset(
    systemId: SystemId,
    dsn: string,
    member?: string,
    _progress?: BackendProgressCallback
  ): Promise<void> {
    void _progress;
    const dsPath = this.datasetPath(systemId, dsn);

    if (member) {
      const found = await this.findMemberFile(dsPath, member);
      if (!found) {
        throw new Error(`Member '${member}' not found in data set '${dsn}' on ${systemId}.`);
      }
      await fs.unlink(found);
    } else {
      if (!(await pathExists(dsPath))) {
        throw new Error(`Data set '${dsn}' not found on ${systemId}.`);
      }
      if (await isDirectory(dsPath)) {
        await fs.rm(dsPath, { recursive: true });
      } else {
        await fs.unlink(dsPath);
        // Also remove metadata file if it exists
        const metaPath = path.join(path.dirname(dsPath), `${path.basename(dsPath)}_meta.json`);
        if (await pathExists(metaPath)) {
          await fs.unlink(metaPath);
        }
      }
    }
  }

  async getAttributes(
    systemId: SystemId,
    dsn: string,
    _progress?: BackendProgressCallback
  ): Promise<DatasetAttributes> {
    void _progress;
    const dsPath = this.datasetPath(systemId, dsn);

    if (!(await pathExists(dsPath))) {
      throw new Error(
        `Data set '${dsn}' not found on ${systemId}. ` +
          'Use listDatasets to see available data sets.'
      );
    }

    const isDir = await isDirectory(dsPath);
    const metaPath = isDir
      ? path.join(dsPath, '_meta.json')
      : path.join(path.dirname(dsPath), `${path.basename(dsPath)}_meta.json`);

    const meta = await readMeta(metaPath);

    // Same schema as native getAttributes: only fields native returns (no referenceDate, smsClass).
    return {
      dsn: meta?.dsn ?? dsn,
      dsorg: (meta?.dsorg as DatasetOrg | undefined) ?? (isDir ? 'PO-E' : 'PS'),
      recfm: (meta?.recfm as RecordFormat | undefined) ?? 'FB',
      lrecl: meta?.lrecl ?? 80,
      blksz: meta?.blksz ?? 27920,
      volser: meta?.volser ?? 'VOL001',
      creationDate: meta?.creationDate,
    };
  }

  async copyDataset(
    systemId: SystemId,
    sourceDsn: string,
    targetDsn: string,
    sourceMember?: string,
    targetMember?: string,
    _progress?: BackendProgressCallback
  ): Promise<void> {
    void _progress;
    const sourcePath = this.datasetPath(systemId, sourceDsn);
    const targetPath = this.datasetPath(systemId, targetDsn);

    if (sourceMember) {
      // Copy a single member
      const sourceFile = await this.findMemberFile(sourcePath, sourceMember);
      if (!sourceFile) {
        throw new Error(
          `Source member '${sourceMember}' not found in data set '${sourceDsn}' on ${systemId}.`
        );
      }
      const destMember = targetMember ?? sourceMember;
      const destFile = path.join(
        targetPath,
        `${destMember.toUpperCase()}${path.extname(sourceFile)}`
      );
      await fs.mkdir(targetPath, { recursive: true });
      await fs.copyFile(sourceFile, destFile);
    } else {
      // Copy entire data set
      if (await isDirectory(sourcePath)) {
        await fs.cp(sourcePath, targetPath, { recursive: true });
      } else {
        await fs.mkdir(path.dirname(targetPath), { recursive: true });
        await fs.copyFile(sourcePath, targetPath);
      }
    }
  }

  async renameDataset(
    systemId: SystemId,
    dsn: string,
    newDsn: string,
    member?: string,
    newMember?: string,
    _progress?: BackendProgressCallback
  ): Promise<void> {
    void _progress;
    if (member && newMember) {
      // Rename a member within the same data set
      const dsPath = this.datasetPath(systemId, dsn);
      const sourceFile = await this.findMemberFile(dsPath, member);
      if (!sourceFile) {
        throw new Error(`Member '${member}' not found in data set '${dsn}' on ${systemId}.`);
      }
      const ext = path.extname(sourceFile);
      const destFile = path.join(dsPath, `${newMember.toUpperCase()}${ext}`);
      await fs.rename(sourceFile, destFile);
    } else {
      // Rename the data set itself
      const sourcePath = this.datasetPath(systemId, dsn);
      const targetPath = this.datasetPath(systemId, newDsn);

      if (!(await pathExists(sourcePath))) {
        throw new Error(`Data set '${dsn}' not found on ${systemId}.`);
      }

      await fs.mkdir(path.dirname(targetPath), { recursive: true });
      await fs.rename(sourcePath, targetPath);
    }
  }

  async searchInDataset(
    systemId: SystemId,
    dsn: string,
    options: SearchInDatasetOptions,
    _progress?: BackendProgressCallback
  ): Promise<SearchInDatasetResult> {
    void _progress;
    const log = getLogger().child('mock');
    return runSearchWithListAndRead(this, systemId, dsn, options, log);
  }

  // -----------------------------------------------------------------------
  // USS operations
  // -----------------------------------------------------------------------

  private async toUssEntry(
    filePath: string,
    name: string,
    longFormat: boolean
  ): Promise<UssFileEntry> {
    const entry: UssFileEntry = { name };
    if (longFormat) {
      try {
        const stat = await fs.stat(filePath);
        entry.size = stat.size;
        entry.mtime = stat.mtime.toISOString();
        entry.mode = (stat.mode & 0o777).toString(8).padStart(3, '0');
        entry.isDirectory = stat.isDirectory();
      } catch {
        // keep name only
      }
    }
    return entry;
  }

  async listUssFiles(
    systemId: SystemId,
    ussPath: string,
    options?: ListUssFilesOptions,
    _userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<UssFileEntry[]> {
    const localPath = this.ussPath(systemId, ussPath);
    if (!(await pathExists(localPath))) {
      throw new Error(`USS path '${ussPath}' not found on ${systemId}.`);
    }
    if (!(await isDirectory(localPath))) {
      throw new Error(`USS path '${ussPath}' is not a directory on ${systemId}.`);
    }
    const includeHidden = options?.includeHidden ?? false;
    const longFormat = options?.longFormat ?? false;
    const entries = await fs.readdir(localPath, { withFileTypes: true });
    const results: UssFileEntry[] = [];
    for (const e of entries) {
      if (!includeHidden && e.name.startsWith('.')) continue;
      if (e.name === '_meta.json' || e.name.endsWith('.tag')) continue;
      const fullPath = path.join(localPath, e.name);
      results.push(await this.toUssEntry(fullPath, e.name, longFormat));
    }
    return results.sort((a, b) => a.name.localeCompare(b.name, 'en'));
  }

  async readUssFile(
    systemId: SystemId,
    ussPath: string,
    encoding?: string,
    _userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<ReadUssFileResult> {
    const localPath = this.ussPath(systemId, ussPath);
    if (!(await pathExists(localPath))) {
      throw new Error(`USS file '${ussPath}' not found on ${systemId}.`);
    }
    if (await isDirectory(localPath)) {
      throw new Error(`USS path '${ussPath}' is a directory on ${systemId}, not a file.`);
    }
    if (encoding === 'binary') {
      // Binary mode: text carries the file's raw bytes as base64
      const buf = await fs.readFile(localPath);
      const binStat = await fs.stat(localPath);
      return {
        text: buf.toString('base64'),
        etag: computeEtag(binStat.mtimeMs),
        encoding: 'binary',
      };
    }
    const content = await fs.readFile(localPath, 'utf-8');
    const stat = await fs.stat(localPath);
    const etag = computeEtag(stat.mtimeMs);
    return { text: content, etag, encoding: 'UTF-8' };
  }

  async writeUssFile(
    systemId: SystemId,
    ussPath: string,
    content: string,
    etag?: string,
    encoding?: string,
    _userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<WriteUssFileResult> {
    const localPath = this.ussPath(systemId, ussPath);
    const existed = await pathExists(localPath);
    if (etag && existed) {
      const stat = await fs.stat(localPath);
      if (computeEtag(stat.mtimeMs) !== etag) {
        throw new Error(`ETag mismatch writing USS file '${ussPath}' on ${systemId}.`);
      }
    }
    await fs.mkdir(path.dirname(localPath), { recursive: true });
    if (encoding === 'binary') {
      // Binary mode: content is base64 of the raw bytes
      await fs.writeFile(localPath, Buffer.from(content, 'base64'));
    } else {
      await fs.writeFile(localPath, content, 'utf-8');
    }
    const stat = await fs.stat(localPath);
    return { etag: computeEtag(stat.mtimeMs), created: !existed };
  }

  async createUssFile(
    systemId: SystemId,
    ussPath: string,
    options: CreateUssFileOptions,
    _userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<void> {
    const localPath = this.ussPath(systemId, ussPath);
    if (await pathExists(localPath)) {
      throw new Error(`USS path '${ussPath}' already exists on ${systemId}.`);
    }
    await fs.mkdir(path.dirname(localPath), { recursive: true });
    if (options.isDirectory) {
      await fs.mkdir(localPath, { recursive: true });
    } else {
      await fs.writeFile(localPath, '', 'utf-8');
    }
    if (options.permissions) {
      const mode = parseInt(options.permissions, 8);
      if (!Number.isNaN(mode)) await fs.chmod(localPath, mode);
    }
  }

  async deleteUssFile(
    systemId: SystemId,
    ussPath: string,
    recursive?: boolean,
    _userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<void> {
    const localPath = this.ussPath(systemId, ussPath);
    if (!(await pathExists(localPath))) {
      throw new Error(`USS path '${ussPath}' not found on ${systemId}.`);
    }
    await fs.rm(localPath, { recursive: recursive ?? false });
  }

  async chmodUssFile(
    systemId: SystemId,
    ussPath: string,
    mode: string,
    recursive?: boolean,
    _userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<void> {
    const localPath = this.ussPath(systemId, ussPath);
    if (!(await pathExists(localPath))) {
      throw new Error(`USS path '${ussPath}' not found on ${systemId}.`);
    }
    const modeNum = parseInt(mode, 8);
    if (Number.isNaN(modeNum)) throw new Error(`Invalid mode '${mode}'.`);
    await fs.chmod(localPath, modeNum);
    if (recursive && (await isDirectory(localPath))) {
      const entries = await fs.readdir(localPath, { withFileTypes: true });
      for (const e of entries) {
        await this.chmodUssFile(
          systemId,
          path.join(ussPath, e.name),
          mode,
          true,
          _userId,
          _progress
        );
      }
    }
  }

  async chownUssFile(
    systemId: SystemId,
    ussPath: string,
    _owner: string,
    recursive?: boolean,
    _userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<void> {
    const localPath = this.ussPath(systemId, ussPath);
    if (!(await pathExists(localPath))) {
      throw new Error(`USS path '${ussPath}' not found on ${systemId}.`);
    }
    if (recursive && (await isDirectory(localPath))) {
      const entries = await fs.readdir(localPath, { withFileTypes: true });
      for (const e of entries) {
        await this.chownUssFile(
          systemId,
          path.join(ussPath, e.name),
          _owner,
          true,
          _userId,
          _progress
        );
      }
    }
  }

  async chtagUssFile(
    systemId: SystemId,
    ussPath: string,
    tag: string,
    recursive?: boolean,
    _userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<void> {
    const localPath = this.ussPath(systemId, ussPath);
    if (!(await pathExists(localPath))) {
      throw new Error(`USS path '${ussPath}' not found on ${systemId}.`);
    }
    const tagPath = `${localPath}.tag`;
    await fs.writeFile(tagPath, tag, 'utf-8');
    if (recursive && (await isDirectory(localPath))) {
      const entries = await fs.readdir(localPath, { withFileTypes: true });
      for (const e of entries) {
        await this.chtagUssFile(
          systemId,
          path.join(ussPath, e.name),
          tag,
          true,
          _userId,
          _progress
        );
      }
    }
  }

  async copyUssFile(
    systemId: SystemId,
    sourcePath: string,
    targetPath: string,
    options?: { recursive?: boolean; force?: boolean },
    _userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<void> {
    const srcLocal = this.ussPath(systemId, sourcePath);
    const dstLocal = this.ussPath(systemId, targetPath);
    if (!(await pathExists(srcLocal))) {
      throw new Error(`USS path '${sourcePath}' not found on ${systemId}.`);
    }
    await fs.cp(srcLocal, dstLocal, {
      recursive: options?.recursive ?? false,
      force: options?.force ?? false,
    });
  }

  async runUnixCommand(
    systemId: SystemId,
    commandText: string,
    userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<string> {
    const trimmed = commandText.trim();
    const user = userId ?? 'mockuser';
    if (/^echo\s+\$HOME\s*$/.test(trimmed)) {
      return `/u/${user}`;
    }
    if (/^whoami\s*$/.test(trimmed)) {
      return user;
    }
    if (/^pwd\s*$/.test(trimmed)) {
      return `/u/${user}`;
    }
    const lsMatch = /^ls\s+(-[a-zA-Z]*)?\s*(.*)$/.exec(trimmed);
    if (lsMatch) {
      const pathArg = lsMatch[2]?.trim() || '/';
      const listPath = pathArg.startsWith('/') ? pathArg : `/u/${user}/${pathArg}`;
      try {
        const entries = await this.listUssFiles(systemId, listPath, { longFormat: true });
        return entries.map(e => (e.mode ? `${e.mode} ${e.name}` : e.name)).join('\n');
      } catch {
        return `ls: ${pathArg}: No such file or directory`;
      }
    }
    const catMatch = /^cat\s+(.+)$/.exec(trimmed);
    if (catMatch) {
      const pathArg = catMatch[1].trim().replace(/^["']|["']$/g, '');
      const readPath = pathArg.startsWith('/') ? pathArg : `/u/${user}/${pathArg}`;
      try {
        const result = await this.readUssFile(systemId, readPath);
        return result.text;
      } catch (err) {
        return `cat: ${pathArg}: ${(err as Error).message}`;
      }
    }
    return `mock: command not simulated: ${trimmed}`;
  }

  runTsoCommand(
    _systemId: SystemId,
    commandText: string,
    _userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<string> {
    const trimmed = commandText.trim();
    const upper = trimmed.toUpperCase();
    const parts = upper.split(/\s+/);
    const verb = parts[0] ?? '';
    if (verb === 'LISTDS' || verb === 'LISTD') {
      return Promise.resolve(
        `LISTDS mock output\n-- Dataset list (mock) --\nDSNAME=USER.MOCK.DATA\nORG=PS\nRECFM=FB\nLRECL=80`
      );
    }
    if (verb === 'LISTALC' || verb === 'LISTA') {
      return Promise.resolve(
        `LISTALC mock output\n-- Allocations (mock) --\nDDNAME   DSN\nSYSIN    USER.INPUT\nSYSOUT   USER.OUTPUT`
      );
    }
    if (verb === 'LISTCAT' || verb === 'LISTC') {
      return Promise.resolve(
        `LISTCAT mock output\n-- Catalog (mock) --\nUSER.MOCK.DATA\nUSER.MOCK.PDS`
      );
    }
    if (verb === 'STATUS' || verb === 'ST') {
      return Promise.resolve(`STATUS mock output\nREADY`);
    }
    if (verb === 'LISTBC' || verb === 'LISTB') {
      return Promise.resolve(
        `LISTBC mock output\n-- Broadcast messages (mock) --\nUSER=${_userId ?? 'mockuser'}\nSYSTEM MESSAGES FOR JUL 04,2026\nIKJM026I MOCK SYSTEM WILL BE UNAVAILABLE FOR MAINTENANCE THIS WEEKEND`
      );
    }
    if (verb === 'LISTUSER' || verb === 'LU') {
      const target = (firstOperandName(parts[1]) ?? _userId ?? 'mockuser').toUpperCase();
      return Promise.resolve(
        `USER=${target}  NAME=MOCK USER  OWNER=SYS1  CREATED=24.001\n DEFAULT-GROUP=SYS1  PASSDATE=26.001 PASS-INTERVAL=N/A\n ATTRIBUTES=NONE\n GROUP=SYS1  AUTH=USE  CONNECT-OWNER=SYS1`
      );
    }
    if (verb === 'LISTGRP' || verb === 'LG') {
      const target = (firstOperandName(parts[1]) ?? 'SYS1').toUpperCase();
      return Promise.resolve(
        `INFORMATION FOR GROUP ${target}\n    SUPERIOR GROUP=SYS1  OWNER=SYS1  CREATED=24.001\n    NO INSTALLATION DATA\n    NO MODEL DATA SET\n    SUBGROUPS= NONE\n    USER(S)=      ACCESS=      ACCESS COUNT=      UNIVERSAL ACCESS=\n      MOCKUSER      USE          000000             NONE`
      );
    }
    if (verb === 'LISTDSD' || verb === 'LD') {
      const dsdMatch = /\b(?:DATASET|DA)\s*\(\s*['"]?([^'")\s,]+)/.exec(upper);
      const dsdName = dsdMatch?.[1] ?? firstOperandName(parts[1]) ?? 'USER.MOCK.DATA';
      return Promise.resolve(
        `INFORMATION FOR DATASET ${dsdName}\n\nLEVEL  OWNER      UNIVERSAL ACCESS  WARNING  ERASE\n-----  --------   ----------------  -------  -----\n00     MOCKUSER   NONE              NO       NO`
      );
    }
    if (verb === 'RLIST' || verb === 'RL') {
      const cls = (firstOperandName(parts[1]) ?? 'FACILITY').toUpperCase();
      const profile = (firstOperandName(parts[2]) ?? 'MOCK.PROFILE').toUpperCase();
      return Promise.resolve(
        `CLASS      NAME\n-----      ----\n${cls.padEnd(10)} ${profile}\n\nLEVEL  OWNER      UNIVERSAL ACCESS  YOUR ACCESS  WARNING\n-----  --------   ----------------  -----------  -------\n00     MOCKUSER   NONE              READ         NO`
      );
    }
    if (verb === 'SEARCH' || verb === 'SR') {
      return Promise.resolve(`USER.MOCK.DATA\nUSER.MOCK.PDS`);
    }
    if (verb === 'HELP' || verb === 'H') {
      return Promise.resolve(
        `HELP mock output\nTSO commands (mock): LISTDS, LISTALC, LISTCAT, LISTBC, STATUS, WHO, SYSTEM`
      );
    }
    if (verb === 'WHO') {
      return Promise.resolve(`WHO mock output\nUSER=${_userId ?? 'mockuser'}`);
    }
    if (verb === 'TIME') {
      // Honor an injected fixed clock so `generate-docs` produces deterministic
      // example output; fall back to the real local time at runtime. When a
      // fixed clock is set, format in UTC so the result is independent of the
      // runner's timezone (CI is UTC, dev machines are not).
      const fixedIso = process.env.ZOWE_MCP_MOCK_CLOCK_ISO;
      const now = fixedIso ? new Date(fixedIso) : new Date();
      const utc = Boolean(fixedIso);
      const hours = utc ? now.getUTCHours() : now.getHours();
      const h12 = hours % 12 || 12;
      const ampm = hours < 12 ? 'AM' : 'PM';
      const hh = String(h12).padStart(2, '0');
      const mm = String(utc ? now.getUTCMinutes() : now.getMinutes()).padStart(2, '0');
      const ss = String(utc ? now.getUTCSeconds() : now.getSeconds()).padStart(2, '0');
      const month = now
        .toLocaleString('en-US', { month: 'long', timeZone: utc ? 'UTC' : undefined })
        .toUpperCase();
      const day = utc ? now.getUTCDate() : now.getDate();
      const year = utc ? now.getUTCFullYear() : now.getFullYear();
      const timeStr = `TIME-${hh}:${mm}:${ss} ${ampm}. CPU-00:00:00 SERVICE-26895 SESSION-00:01:53 ${month} ${day},${year}`;
      return Promise.resolve(timeStr);
    }
    if (verb === 'SYSTEM') {
      const sys4 =
        (_systemId ?? '')
          .toUpperCase()
          .replace(/[^A-Z0-9]/g, '')
          .slice(0, 4)
          .padEnd(4, ' ') || 'MOCK1';
      return Promise.resolve(
        `MVS/ESA ${sys4} 03.8  3931 11C198 97152K MVR32C VER=SP7.3.2 HBB77F0\nREADY`
      );
    }
    return Promise.resolve(`mock: TSO command not simulated: ${commandText.trim()}`);
  }

  runConsoleCommand(
    _systemId: SystemId,
    commandText: string,
    _consoleName?: string,
    _userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<string> {
    const upper = commandText.trim().toUpperCase();
    if (upper.startsWith('D T') || upper.startsWith('DISPLAY T')) {
      // Fixed timestamp: generated docs (mcp-reference.md) capture this output,
      // so it must not change from day to day.
      return Promise.resolve('IEE136I LOCAL: TIME=12:00:00 DATE=2026.01.01 UTC');
    }
    if (upper.startsWith('D A') || upper.startsWith('DISPLAY A')) {
      return Promise.resolve(
        `IEE114I ACTIVE JOBS  000\n  JOBNAME  STEPNAME PROCSTEP TYPE\n  MOCKJOB  STEP1             JOB`
      );
    }
    if (upper.startsWith('D M') || upper.startsWith('DISPLAY M')) {
      return Promise.resolve(`IEE174I STORAGE SUMMARY (mock)\n  ONLINE: 4096M`);
    }
    return Promise.resolve(`mock: Console command not simulated: ${commandText.trim()}`);
  }

  restoreDataset(
    _systemId: SystemId,
    _dsn: string,
    _progress?: BackendProgressCallback
  ): Promise<void> {
    return Promise.resolve();
  }

  // -------------------------------------------------------------------------
  // Backup and restore
  // -------------------------------------------------------------------------

  /** Builds a mock backup archive from data set names, data set filters, and absolute USS paths. */
  async createBackupArchive(systemId: SystemId, resources: string[]): Promise<MockBackupArchive> {
    const archive: MockBackupArchive = { format: MOCK_BACKUP_FORMAT, version: 1, resources: [] };
    for (const resource of resources) {
      if (resource.startsWith('/')) {
        const localPath = this.ussPath(systemId, resource);
        if (!(await pathExists(localPath))) {
          throw new Error(`USS path '${resource}' not found on ${systemId}.`);
        }
        archive.resources.push({
          type: 'uss',
          name: resource,
          directory: await isDirectory(localPath),
          files: await readBackupFiles(localPath),
        });
        continue;
      }
      const names = /[*%]/.test(resource)
        ? (await this.listDatasets(systemId, resource, undefined, undefined, false)).map(
            e => e.dsn
          )
        : [resource.toUpperCase()];
      if (names.length === 0) {
        throw new Error(`No data set matches '${resource}' on ${systemId}.`);
      }
      for (const dsn of names) {
        const dsPath = this.datasetPath(systemId, dsn);
        if (!(await pathExists(dsPath))) {
          throw new Error(`Data set '${dsn}' not found on ${systemId}.`);
        }
        const directory = await isDirectory(dsPath);
        const metaPath = path.join(path.dirname(dsPath), `${path.basename(dsPath)}_meta.json`);
        archive.resources.push({
          type: 'dataset',
          name: dsn,
          directory,
          files: await readBackupFiles(dsPath),
          ...(!directory && (await pathExists(metaPath))
            ? { meta: await fs.readFile(metaPath, 'utf-8') }
            : {}),
        });
      }
    }
    return archive;
  }

  /**
   * Restores the resources of a mock backup archive.
   * Checks all targets before it writes, so that a failure does not leave a partial restore.
   *
   * @returns The number of resources that were restored.
   */
  async restoreBackupArchive(
    systemId: SystemId,
    archive: MockBackupArchive,
    options: MockRestoreOptions = {}
  ): Promise<number> {
    const targets: { resource: MockBackupResource; name: string; localPath: string }[] = [];
    for (const resource of archive.resources) {
      const name = applyBackupRename(resource, options.rename);
      checkBackupResourceName(resource.type, name);
      const localPath =
        resource.type === 'uss' ? this.ussPath(systemId, name) : this.datasetPath(systemId, name);
      // Second line of defense: the path of the resource must stay in the data of this system
      const root = path.resolve(
        resource.type === 'uss' ? this.ussPath(systemId, '/') : this.systemDir(systemId)
      );
      if (!path.resolve(localPath).startsWith(root + path.sep)) {
        throw new Error(`The backup archive has an unsafe path: ${name}`);
      }
      if (!options.replace && (await pathExists(localPath))) {
        const kind = resource.type === 'uss' ? 'USS path' : 'Data set';
        throw new Error(
          `${kind} '${name}' already exists on ${systemId}. Set replace to true, or use rename.`
        );
      }
      targets.push({ resource, name, localPath });
    }
    for (const { resource, name, localPath } of targets) {
      await fs.rm(localPath, { recursive: true, force: true });
      for (const file of resource.files) {
        const filePath = file.path ? path.join(localPath, file.path) : localPath;
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        const content = Buffer.from(file.data, 'base64');
        const isDatasetMeta = resource.type === 'dataset' && file.path === '_meta.json';
        await fs.writeFile(
          filePath,
          isDatasetMeta ? renameInMeta(content.toString('utf-8'), name) : content
        );
      }
      if (resource.directory) {
        await fs.mkdir(localPath, { recursive: true });
      }
      if (resource.meta !== undefined) {
        const metaPath = path.join(
          path.dirname(localPath),
          `${path.basename(localPath)}_meta.json`
        );
        await fs.writeFile(metaPath, renameInMeta(resource.meta, name));
      }
    }
    return targets.length;
  }

  async backupToFile(
    systemId: SystemId,
    resources: string[],
    localFile: string,
    _options?: CreateBackupOptions,
    _userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<BackupToFileResult> {
    if (await pathExists(localFile)) {
      throw new Error(`Local file already exists: ${localFile}`);
    }
    const archive = await this.createBackupArchive(systemId, resources);
    const text = JSON.stringify(archive);
    await fs.writeFile(localFile, text);
    return { resourceCount: archive.resources.length, bytesWritten: Buffer.byteLength(text) };
  }

  async restoreFromFile(
    systemId: SystemId,
    localFile: string,
    options?: RestoreBackupOptions,
    _userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<RestoreFromFileResult> {
    const text = await fs.readFile(localFile, 'utf-8');
    const resourceCount = await this.restoreBackupArchive(
      systemId,
      parseMockBackupArchive(text),
      options
    );
    return { resourceCount, bytesRead: Buffer.byteLength(text) };
  }

  async transferResources(
    sourceSystemId: SystemId,
    targetSystemId: SystemId,
    resources: string[],
    options: TransferResourcesOptions = {},
    _progress?: BackendProgressCallback
  ): Promise<TransferResourcesResult> {
    const archive = await this.createBackupArchive(sourceSystemId, resources);
    const resourceCount = await this.restoreBackupArchive(
      targetSystemId,
      archive,
      options.restore
    );
    const deleted: string[] = [];
    const deleteErrors: { resource: string; message: string }[] = [];
    if (options.deleteSource) {
      for (const resource of resources) {
        try {
          if (resource.startsWith('/')) {
            await this.deleteUssFile(sourceSystemId, resource, true);
          } else {
            await this.deleteDataset(sourceSystemId, resource);
          }
          deleted.push(resource);
        } catch (err) {
          deleteErrors.push({
            resource,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    return { resourceCount, deleted, deleteErrors };
  }

  listApfLibraries(
    _systemId: SystemId,
    _userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<ListApfResult> {
    return Promise.resolve({
      items: [
        { dsn: 'SYS1.LINKLIB', volser: 'RES001' },
        { dsn: 'SYS1.LPALIB', volser: 'RES001' },
        { dsn: 'SYS1.SVCLIB', volser: 'RES001' },
        { dsn: 'SYS1.MIGLIB', volser: 'RES001' },
        { dsn: 'SYS1.CSSLIB', volser: 'RES001' },
        { dsn: 'CEE.SCEERUN', volser: 'PRD002' },
        { dsn: 'CEE.SCEERUN2', volser: 'PRD002' },
        { dsn: 'CSF.SCSFMOD0', volser: 'PRD003' },
        { dsn: 'TCPIP.SEZALOAD', volser: 'PRD004' },
        { dsn: 'ISP.SISPLOAD', volser: 'PRD005' },
      ],
    });
  }

  listProclib(
    _systemId: SystemId,
    _userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<ListProclibResult> {
    return Promise.resolve({
      items: [
        { dsn: 'SYS1.PROCLIB' },
        { dsn: 'SYS1.IBM.PROCLIB' },
        { dsn: 'USER.PROCLIB' },
        { dsn: 'CPAC.PROCLIB' },
        { dsn: 'SYS2.PROCLIB' },
      ],
    });
  }

  listParmlib(
    _systemId: SystemId,
    _userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<ListParmlibResult> {
    return Promise.resolve({
      items: [
        { dsn: 'SYS1.PARMLIB' },
        { dsn: 'SYS1.IBM.PARMLIB' },
        { dsn: 'USER.PARMLIB' },
        { dsn: 'CPAC.PARMLIB' },
      ],
    });
  }

  listLinklist(
    _systemId: SystemId,
    _userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<ListLinklistResult> {
    return Promise.resolve({
      items: [
        { dsn: 'SYS1.LINKLIB', volser: 'RES001', apfAuthorized: true },
        { dsn: 'SYS1.CSSLIB', volser: 'RES001', apfAuthorized: true },
        { dsn: 'CEE.SCEERUN', volser: 'PRD002', apfAuthorized: true },
        { dsn: 'CEE.SCEERUN2', volser: 'PRD002', apfAuthorized: true },
        { dsn: 'ISP.SISPLOAD', volser: 'PRD005', apfAuthorized: false },
      ],
    });
  }

  viewSyslog(
    _systemId: SystemId,
    options?: ViewSyslogOptions,
    _userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<ViewSyslogResult> {
    const lines = [
      'IEE042I SYSTEM LOG DATA SET INITIALIZED',
      'IEF196I IEF237I JES2 ALLOCATED TO SYSLOG',
      'IEA989I SLIP TRAP ID=X33E MATCHED.',
      '$HASP373 MOCKJOB STARTED - INIT 1 - CLASS A - SYS MOCK1',
      'IEF403I MOCKJOB - STARTED - TIME=12.00.01',
      'IEF404I MOCKJOB - ENDED - TIME=12.00.05',
      '$HASP395 MOCKJOB ENDED - RC=0000',
      'IEE163I MODE= RD',
      'IEE612I CN=MOCK01   DEVNUM=0700 SYS=MOCK1',
      'BPXP018I THREAD TAKEN OFF (mock syslog line)',
    ];
    const max = options?.maxLines && options.maxLines > 0 ? options.maxLines : lines.length;
    const returned = lines.slice(0, max);
    return Promise.resolve({
      text: returned.join('\n'),
      startDate: options?.date ?? '2026-06-29',
      startTime: options?.time ?? '12:00:00',
      endDate: '2026-06-29',
      endTime: '12:00:05',
      returnedLines: returned.length,
      hasMore: max < lines.length,
    });
  }

  connectCertificate(
    _systemId: SystemId,
    _options: ConnectCertificateOptions,
    _userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<CertActionResult> {
    return Promise.resolve({});
  }

  deleteCertificate(
    _systemId: SystemId,
    _options: DeleteCertificateOptions,
    _userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<CertActionResult> {
    return Promise.resolve({});
  }

  exportCertificate(
    _systemId: SystemId,
    options: ExportCertificateOptions,
    _userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<ExportCertificateResult> {
    const format = options.format ?? 'pem';
    const mockPem = '-----BEGIN CERTIFICATE-----\nMIIBmockCERTDATA==\n-----END CERTIFICATE-----\n';
    if (options.file) {
      return Promise.resolve({
        label: options.label,
        owner: options.owner,
        keyring: options.keyring,
        format,
        file: options.file,
        bytesWritten: format === 'p12' ? 1834 : mockPem.length,
      });
    }
    return Promise.resolve({
      label: options.label,
      owner: options.owner,
      keyring: options.keyring,
      format,
      data: mockPem,
    });
  }

  importCertificate(
    _systemId: SystemId,
    options: ImportCertificateOptions,
    _userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<ImportCertificateResult> {
    return Promise.resolve({
      label: options.label,
      owner: options.owner,
      keyring: options.keyring,
    });
  }

  showCertificate(
    _systemId: SystemId,
    options: ShowCertificateOptions,
    _userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<ShowCertificateResult> {
    return Promise.resolve({
      label: options.label,
      owner: options.owner,
      usage: 'PERSONAL',
      status: 'TRUST',
      isDefault: true,
      keyType: 1,
      keySize: 2048,
      serialNumber: '01A2B3C4',
      notBefore: '2025-01-01T00:00:00Z',
      notAfter: '2027-01-01T00:00:00Z',
      recordId: `${options.label}/01A2B3C4`,
    });
  }

  setDefaultCertificate(
    _systemId: SystemId,
    _options: SetDefaultCertificateOptions,
    _userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<CertActionResult> {
    return Promise.resolve({});
  }

  trustCertificate(
    _systemId: SystemId,
    _options: TrustCertificateOptions,
    _userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<CertActionResult> {
    return Promise.resolve({});
  }

  renameCertificate(
    _systemId: SystemId,
    _options: RenameCertificateOptions,
    _userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<CertActionResult> {
    return Promise.resolve({});
  }

  refreshCertificateClass(
    _systemId: SystemId,
    _userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<CertActionResult> {
    return Promise.resolve({});
  }

  getUssHome(
    systemId: SystemId,
    userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<string> {
    void systemId;
    const user = userId ?? 'mockuser';
    return Promise.resolve(`/u/${user}`);
  }

  async getUssTempDir(
    systemId: SystemId,
    basePath: string,
    _userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<string> {
    const base = this.ussPath(systemId, basePath);
    await fs.mkdir(base, { recursive: true });
    const randomBytes = (await import('node:crypto')).randomBytes(4).toString('hex');
    const candidate = path.join(base, `tmp.${randomBytes}`);
    if (await pathExists(candidate)) {
      return this.getUssTempDir(systemId, basePath, _userId, _progress);
    }
    return basePath.replace(/\/$/, '') + '/' + `tmp.${randomBytes}`;
  }

  async getUssTempPath(
    systemId: SystemId,
    dirPath: string,
    prefix?: string,
    _userId?: string,
    _progress?: BackendProgressCallback
  ): Promise<string> {
    const dir = this.ussPath(systemId, dirPath);
    await fs.mkdir(dir, { recursive: true });
    const randomBytes = (await import('node:crypto')).randomBytes(4).toString('hex');
    const name = prefix ? `${prefix}.${randomBytes}` : randomBytes;
    const candidate = path.join(dir, name);
    if (await pathExists(candidate)) {
      return this.getUssTempPath(systemId, dirPath, prefix, _userId, _progress);
    }
    return dirPath.replace(/\/$/, '') + '/' + name;
  }

  async deleteUssUnderPath(
    systemId: SystemId,
    ussPath: string,
    _userId?: string,
    progress?: BackendProgressCallback
  ): Promise<{ deleted: string[] }> {
    const localPath = this.ussPath(systemId, ussPath);
    if (!(await pathExists(localPath))) {
      return { deleted: [] };
    }
    const deleted: string[] = [];
    const collect = async (dir: string, rel: string): Promise<string[]> => {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      const paths: string[] = [];
      for (const e of entries) {
        const full = path.join(dir, e.name);
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          paths.push(...(await collect(full, r)));
        }
        paths.push(ussPath.replace(/\/$/, '') + '/' + r);
      }
      return paths;
    };
    const all = await collect(localPath, '');
    all.sort((a, b) => b.split('/').length - a.split('/').length);
    for (const p of all) {
      const local = this.ussPath(systemId, p);
      if (await pathExists(local)) {
        progress?.(`Deleting ${p}`);
        await fs.rm(local, { recursive: true });
        deleted.push(p);
      }
    }
    if (await pathExists(localPath)) {
      await fs.rm(localPath, { recursive: true });
      deleted.push(ussPath.replace(/\/$/, ''));
    }
    return { deleted };
  }

  submitJob(
    _systemId: SystemId,
    _jcl: string,
    _progress?: BackendProgressCallback
  ): Promise<SubmitJobResult> {
    return Promise.reject(new Error('Jobs operations are not implemented in the mock backend'));
  }

  getJobStatus(
    _systemId: SystemId,
    _jobId: string,
    _progress?: BackendProgressCallback
  ): Promise<JobStatusResult> {
    return Promise.reject(new Error('Jobs operations are not implemented in the mock backend'));
  }

  listJobFiles(
    _systemId: SystemId,
    _jobId: string,
    _progress?: BackendProgressCallback
  ): Promise<JobFileEntry[]> {
    return Promise.reject(new Error('Jobs operations are not implemented in the mock backend'));
  }

  readJobFile(
    _systemId: SystemId,
    _jobId: string,
    _jobFileId: number,
    _progress?: BackendProgressCallback,
    _encoding?: string
  ): Promise<ReadJobFileResult> {
    return Promise.reject(new Error('Jobs operations are not implemented in the mock backend'));
  }

  listJobs(
    _systemId: SystemId,
    _options?: ListJobsOptions,
    _progress?: BackendProgressCallback
  ): Promise<JobEntry[]> {
    return Promise.reject(new Error('Jobs operations are not implemented in the mock backend'));
  }

  getJcl(
    _systemId: SystemId,
    _jobId: string,
    _progress?: BackendProgressCallback
  ): Promise<string> {
    return Promise.reject(new Error('Jobs operations are not implemented in the mock backend'));
  }

  cancelJob(
    _systemId: SystemId,
    _jobId: string,
    _progress?: BackendProgressCallback
  ): Promise<void> {
    return Promise.reject(new Error('Jobs operations are not implemented in the mock backend'));
  }

  holdJob(
    _systemId: SystemId,
    _jobId: string,
    _progress?: BackendProgressCallback
  ): Promise<void> {
    return Promise.reject(new Error('Jobs operations are not implemented in the mock backend'));
  }

  releaseJob(
    _systemId: SystemId,
    _jobId: string,
    _progress?: BackendProgressCallback
  ): Promise<void> {
    return Promise.reject(new Error('Jobs operations are not implemented in the mock backend'));
  }

  deleteJob(
    _systemId: SystemId,
    _jobId: string,
    _progress?: BackendProgressCallback
  ): Promise<void> {
    return Promise.reject(new Error('Jobs operations are not implemented in the mock backend'));
  }

  submitJobFromDataset(
    _systemId: SystemId,
    _dsn: string,
    _progress?: BackendProgressCallback
  ): Promise<SubmitJobResult> {
    return Promise.reject(new Error('Jobs operations are not implemented in the mock backend'));
  }

  submitJobFromUss(
    _systemId: SystemId,
    _path: string,
    _progress?: BackendProgressCallback
  ): Promise<SubmitJobResult> {
    return Promise.reject(new Error('Jobs operations are not implemented in the mock backend'));
  }

  // -----------------------------------------------------------------------
  // Private helpers
  // -----------------------------------------------------------------------

  /**
   * Find a member file in a PDS directory using case-insensitive lookup.
   * Members may have file extensions (e.g. `.cbl`, `.jcl`).
   */
  private async findMemberFile(dsPath: string, member: string): Promise<string | undefined> {
    if (!(await isDirectory(dsPath))) return undefined;

    const entries = await fs.readdir(dsPath);
    const upperMember = member.toUpperCase();

    for (const entry of entries) {
      if (entry === '_meta.json' || entry.startsWith('.')) continue;
      const parsed = path.parse(entry);
      if (parsed.name.toUpperCase() === upperMember) {
        return path.join(dsPath, entry);
      }
    }
    return undefined;
  }
}

/**
 * Extracts the first name from a TSO operand: strips surrounding parentheses and quotes and
 * takes the first entry of a comma-separated list (e.g. `(USER01)` and `SYS1,SYS2`).
 */
function firstOperandName(operand: string | undefined): string | undefined {
  if (!operand) return undefined;
  const first = operand
    .replace(/^[('"]+/, '')
    .split(',')[0]
    ?.replace(/[)'"]+$/, '');
  return first ? first : undefined;
}
