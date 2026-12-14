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
 * ZosBackend implementation using the Zowe Remote SSH SDK (`zowex-sdk`) over SSH.
 *
 * Implements listDatasets, listMembers, and readDataset; other methods throw "not implemented".
 */

import {
  BackupUtils,
  ZSshUtils,
  type ZSshClient,
  type certificates as ZowexCerts,
} from '@zowe/zowex-for-zowe-sdk';
import { dump as yamlDump } from 'js-yaml';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import type { CeedumpCollectedEventData } from '../../events.js';
import { getCurrentMcpTool } from '../../mcp-tool-context.js';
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
} from '../backend.js';
import type { Credentials } from '../credentials.js';
import { memberPatternToRegExp } from '../member-pattern.js';
import { runSearchWithListAndRead, type SearchBackendAdapter } from '../search-runner.js';
import type { SystemId } from '../system.js';
import type { ParsedConnectionSpec } from './connection-spec.js';
import type { NativeCredentialProvider } from './native-credential-provider.js';
import { formatErrorWithDetails, getAdditionalDetails } from './sdk-error-details.js';
import { cacheKey, type SshClientCache } from './ssh-client-cache.js';
import {
  installStderrAbendCapture,
  sanitizeAbendMessage,
  takeAbendSnippet,
} from './stderr-abend-capture.js';
import { logZowexRpcResponse, requireMethods, sanitizeZowexString } from './zowex-debug.js';
import { isZowexTruncatedModuleError } from './zowex-deploy-check.js';

const log = getLogger().child('native');

/** Suggested link for reporting Zowe Remote SSH z/OS server abends (CEE3204S/0C4, etc.). */
const ZOWEX_ISSUES_URL = 'https://github.com/zowe/zowex/issues';

/** Per connection (user@host:port) lock so only one request uses the client at a time. */
const connectionLocks = new Map<string, Promise<void>>();

/** Local encoding for ZNP read result; data in the MCP server is always UTF-8. */
const LOCAL_ENCODING_UTF8 = 'utf-8';

/** Subset of ZSshClient.ds we use (SDK types may be loose). */
interface NativeDsApi {
  listDatasets(req: { pattern: string; attributes?: boolean }): Promise<{
    items?: {
      name: string;
      dsorg?: string;
      recfm?: string;
      lrecl?: number;
      blksize?: number;
      cdate?: string;
      volser?: string;
      rdate?: string;
      edate?: string;
      multivolume?: boolean;
      migrated?: boolean;
      encrypted?: boolean;
      dsntype?: string;
      dataclass?: string;
      mgmtclass?: string;
      storclass?: string;
      spacu?: string;
      usedp?: number;
      usedx?: number;
      primary?: number;
      secondary?: number;
      devtype?: string;
      volsers?: string[];
    }[];
  }>;
  listDsMembers(req: { dsname: string; pattern?: string; attributes?: boolean }): Promise<{
    items?: {
      name: string;
      user?: string;
      vers?: number;
      mod?: number;
      c4date?: string;
      m4date?: string;
      mtime?: string;
      cnorc?: number;
      inorc?: number;
      mnorc?: number;
      sclm?: string;
    }[];
  }>;
  readDataset(req: {
    dsname: string;
    localEncoding?: string;
    encoding?: string;
  }): Promise<{ etag?: string; data?: string }>;
  writeDataset(req: {
    dsname: string;
    data?: string;
    localEncoding?: string;
    encoding?: string;
    etag?: string;
  }): Promise<{ etag: string }>;
  createDataset(req: {
    dsname: string;
    attributes: Record<string, unknown>;
  }): Promise<{ success: boolean }>;
  deleteDataset(req: { dsname: string }): Promise<{ success: boolean }>;
  renameDataset(req: { dsnameBefore: string; dsnameAfter: string }): Promise<{ success: boolean }>;
  renameMember(req: {
    dsname: string;
    memberBefore: string;
    memberAfter: string;
  }): Promise<{ success: boolean }>;
}

/** Subset of ZSshClient.uss we use (ZNP USS RPCs). */
interface NativeUssApi {
  listFiles(req: {
    fspath: string;
    all?: boolean;
    long?: boolean;
    depth?: number;
    maxItems?: number;
  }): Promise<{
    items?: { name: string; size?: number; mode?: string; mtime?: string; filetag?: string }[];
    returnedRows?: number;
  }>;
  readFile(req: { fspath: string; encoding?: string; localEncoding?: string }): Promise<{
    etag?: string;
    data?: string;
    encoding?: string;
  }>;
  writeFile(req: {
    fspath: string;
    data?: string;
    etag?: string;
    encoding?: string;
    localEncoding?: string;
  }): Promise<{ etag: string; created?: boolean }>;
  createFile(req: {
    fspath: string;
    isDir?: boolean;
    permissions?: string;
  }): Promise<{ success?: boolean }>;
  deleteFile(req: { fspath: string; recursive?: boolean }): Promise<{ success?: boolean }>;
  chmodFile(req: {
    fspath: string;
    mode: string;
    recursive?: boolean;
  }): Promise<{ success?: boolean }>;
  chownFile(req: {
    fspath: string;
    owner: string;
    recursive?: boolean;
  }): Promise<{ success?: boolean }>;
  chtagFile(req: {
    fspath: string;
    tag: string;
    recursive?: boolean;
  }): Promise<{ success?: boolean }>;
  issueCmd(req: { commandText: string }): Promise<{ data?: string }>;
}

/** Subset of ZSshClient.tso we use (ZNP TSO RPCs — SDK 0.3.0+). */
interface NativeTsoApi {
  issueCmd(req: { commandText: string }): Promise<{ data?: string }>;
}

/** Subset of ZSshClient.tool we use (ZNP tool RPCs — SDK 0.3.0+). */
interface NativeToolApi {
  search(req: { dsname: string; string: string; parms?: string }): Promise<{ data?: string }>;
}

/** Subset of ZSshClient.console we use (ZNP console RPCs). */
interface NativeConsoleApi {
  issueCmd(req: { commandText: string; consoleName?: string }): Promise<{ data?: string }>;
}

/** Subset of ZSshClient.system we use (ZNP system RPCs — SDK 0.6.0+; listLinklist requires 0.6.1+; listParmlib requires 0.9.0-nightly-2026-09-02+). */
interface NativeSystemApi {
  listApf(req: Record<string, never>): Promise<{
    items?: { dsname: string; volume: string }[];
    returnedRows?: number;
  }>;
  listProclib(req: Record<string, never>): Promise<{
    items?: string[];
    returnedRows?: number;
  }>;
  listParmlib(req: Record<string, never>): Promise<{
    items?: string[];
    returnedRows?: number;
  }>;
  listLinklist(req: Record<string, never>): Promise<{
    items?: { dsname: string; volume: string; apf: boolean }[];
    returnedRows?: number;
  }>;
  viewSyslog(req: {
    date?: string;
    time?: string;
    secondsAgo?: number;
    maxLines?: number;
  }): Promise<{
    data?: string;
    startDate?: string;
    startTime?: string;
    endDate?: string;
    endTime?: string;
    returnedLines?: number;
    hasMore?: boolean;
  }>;
}

/**
 * The certificate/key ring RPC surface (zowex#1079), taken straight from the SDK's
 * `RpcClientApi.certificates` rather than mirrored by hand.
 *
 * Sourcing these types upstream is deliberate: a hand-written mirror lets an upstream field rename
 * compile cleanly and silently yield `undefined` at runtime, which is exactly what zowex#1079's
 * `racfReturnCode`/`racfReasonCode` → `esmReturnCode`/`esmReasonCode` rename did. Referencing the
 * SDK types means the next such rename fails the build here instead.
 */
type NativeCertApi = ZSshClient['certificates'];

/** Shape returned by UtilsApi.tools.parseSearchOutput (SDK 0.3.0+). */
interface ZowexParsedSearchResult {
  dataset: string;
  header: string;
  members: {
    name: string;
    matches: {
      lineNumber: number;
      content: string;
      beforeContext: string[];
      afterContext: string[];
    }[];
  }[];
  summary: {
    linesFound: number;
    linesProcessed: number;
    membersWithLines: number;
    membersWithoutLines: number;
    compareColumns: string;
    longestLine: number;
    processOptions: string;
    searchPattern: string;
  };
}

/** ZNP spool item shape (listSpools response). */
interface ZowexSpoolItem {
  id?: number;
  spoolId?: number;
  ddname?: string;
  stepname?: string;
  dsname?: string;
  procstep?: string;
}

/** Subset of ZSshClient.jobs we use (ZNP job RPCs). ZNP uses getStatus (not getJobStatus). */
interface NativeJobsApi {
  submitJcl(req: {
    jcl: string;
    localEncoding?: string;
    encoding?: string;
  }): Promise<{ jobId?: string; jobName?: string }>;
  /** ZNP method name is getStatus. */
  getStatus(req: { jobId: string }): Promise<{
    id?: string;
    name?: string;
    owner?: string;
    status?: string;
    type?: string;
    class?: string;
    retcode?: string;
    subsystem?: string;
    phase?: number;
    phaseName?: string;
    correlator?: string;
  }>;
  listSpools(req: { jobId: string }): Promise<{ items?: ZowexSpoolItem[] }>;
  readSpool(req: {
    jobId: string;
    spoolId: number;
    encoding?: string;
    localEncoding?: string;
  }): Promise<{ data?: string }>;
  listJobs(req: {
    owner?: string;
    prefix?: string;
    status?: string;
    maxItems?: number;
  }): Promise<{ items?: ZowexJobItem[] }>;
  getJcl(req: { jobId: string }): Promise<{ jcl?: string; data?: string }>;
  cancelJob(req: { jobId: string }): Promise<{ success?: boolean }>;
  holdJob(req: { jobId: string }): Promise<{ success?: boolean }>;
  releaseJob(req: { jobId: string }): Promise<{ success?: boolean }>;
  deleteJob(req: { jobId: string }): Promise<{ success?: boolean }>;
  submitJob(req: { dsname: string }): Promise<{ jobId?: string; jobName?: string }>;
  submitUss(req: { fspath: string }): Promise<{ jobId?: string; jobName?: string }>;
}

/** ZNP job item (listJobs response). */
interface ZowexJobItem {
  id?: string;
  name?: string;
  owner?: string;
  status?: string;
  type?: string;
  class?: string;
  retcode?: string;
  subsystem?: string;
  phase?: number;
  phaseName?: string;
  correlator?: string;
}

function mapDatasetToEntry(item: {
  name: string;
  dsorg?: string;
  recfm?: string;
  lrecl?: number;
  blksize?: number;
  cdate?: string;
  volser?: string;
  rdate?: string;
  edate?: string;
  multivolume?: boolean;
  migrated?: boolean;
  encrypted?: boolean;
  dsntype?: string;
  dataclass?: string;
  mgmtclass?: string;
  storclass?: string;
  spacu?: string;
  usedp?: number;
  usedx?: number;
  primary?: number;
  secondary?: number;
  devtype?: string;
  volsers?: string[];
}): DatasetEntry {
  return {
    dsn: item.name,
    dsorg: item.dsorg as DatasetEntry['dsorg'],
    recfm: item.recfm as DatasetEntry['recfm'],
    lrecl: item.lrecl,
    blksz: item.blksize,
    volser: item.volser,
    creationDate: item.cdate,
    referenceDate: item.rdate,
    expirationDate: item.edate,
    multivolume: item.multivolume,
    migrated: item.migrated,
    encrypted: item.encrypted,
    dsntype: item.dsntype,
    dataclass: item.dataclass,
    mgmtclass: item.mgmtclass,
    storclass: item.storclass,
    spaceUnits: item.spacu,
    usedPercent: item.usedp,
    usedExtents: item.usedx,
    primary: item.primary,
    secondary: item.secondary,
    devtype: item.devtype,
    volsers: item.volsers,
  };
}

/** Maps a raw listDsMembers item (SDK DsMember shape) to MemberEntry, including ISPF statistics. */
function mapMemberToEntry(item: {
  name: string;
  user?: string;
  vers?: number;
  mod?: number;
  c4date?: string;
  m4date?: string;
  mtime?: string;
  cnorc?: number;
  inorc?: number;
  mnorc?: number;
  sclm?: string;
}): MemberEntry {
  return {
    name: item.name.toUpperCase(),
    user: item.user,
    version: item.vers,
    modLevel: item.mod,
    createdDate: item.c4date,
    modifiedDate: item.m4date,
    modifiedTime: item.mtime,
    currentRecords: item.cnorc,
    initialRecords: item.inorc,
    modifiedRecords: item.mnorc,
    sclm: item.sclm,
  };
}

/**
 * Classifies an error message as connection/network/backend error, invalid-password, or expired-password.
 * Connection/backend errors mean the client should be evicted so the next request gets a new connection.
 * Password errors (invalid or expired) should mark credentials invalid and prompt for a new password.
 */
function classifyNativeError(
  message: string,
  errorCode?: string
): {
  isConnectionError: boolean;
  isInvalidPassword: boolean;
  isPasswordExpired: boolean;
} {
  const lowerCaseMessage = message.toLowerCase();
  const isConnectionError =
    lowerCaseMessage.includes('econnrefused') ||
    lowerCaseMessage.includes('enotfound') ||
    lowerCaseMessage.includes('etimedout') ||
    lowerCaseMessage.includes('econnreset') ||
    lowerCaseMessage.includes('enetunreach') ||
    lowerCaseMessage.includes('timeout') ||
    // "Timed out …" does not contain substring "timeout"; SSH to z/OS can fail with handshake wait
    lowerCaseMessage.includes('timed out') ||
    lowerCaseMessage.includes('handshake') ||
    lowerCaseMessage.includes('connection') ||
    // Backend (ZNP server) abended or returned invalid response; connection is unusable
    lowerCaseMessage.includes('invalid json') ||
    lowerCaseMessage.includes('protection exception') ||
    lowerCaseMessage.includes('completion code') ||
    /\b0c4\b/i.test(message);

  // SDK throws EPASSWD_EXPIRED with FOTS1668/FOTS1669 indicators
  const isPasswordExpired =
    !isConnectionError &&
    (errorCode === 'EPASSWD_EXPIRED' ||
      lowerCaseMessage.includes('password expired') ||
      lowerCaseMessage.includes('password has expired') ||
      lowerCaseMessage.includes('password change required') ||
      message.includes('FOTS1668') ||
      message.includes('FOTS1669'));

  const isInvalidPassword =
    !isConnectionError &&
    !isPasswordExpired &&
    (/invalid.*password|password.*invalid|authentication failed|auth failed|permission denied/i.test(
      lowerCaseMessage
    ) ||
      (lowerCaseMessage.includes('authentication') && lowerCaseMessage.includes('fail')));

  return { isConnectionError, isInvalidPassword, isPasswordExpired };
}

/**
 * Returns true if the error message indicates the ZNP server on z/OS abended
 * (e.g. CEE3204S protection exception 0C4). Used to trigger CEEDUMP collection
 * and to surface a clearer error to the client.
 */
function isAbendError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes('invalid json') ||
    lower.includes('protection exception') ||
    lower.includes('completion code') ||
    /\b0c4\b/i.test(message) ||
    /cee3204s/i.test(message)
  );
}

export interface NativeBackendOptions {
  credentialProvider: NativeCredentialProvider;
  clientCache: SshClientCache;
  /** Resolve (systemId, userId) to the connection spec for that connection. */
  getSpec: (systemId: SystemId, userId?: string) => ParsedConnectionSpec | undefined;
  /** VS Code mode: call when auth fails so extension can delete the secret. */
  onPasswordInvalid?: (user: string, host: string, port?: number) => void;
  /** Current response timeout in seconds. When set, operations are limited to this duration so a hung SDK does not block the lock. */
  getResponseTimeout?: () => number;
  /** VS Code mode: call when a CEEDUMP file was saved after an abend; extension can show a message and offer to open the file. */
  onCeedumpCollected?: (data: CeedumpCollectedEventData) => void;
}

/** Context of one native operation, for error reports and for the operation timeout. */
interface NativeOperationContext {
  operation: string;
  params: Record<string, unknown>;
  /** Multiplies the operation timeout. Use for operations that make several long requests. */
  timeoutScale?: number;
}

/**
 * Timeout scale for backup operations. One operation runs a DFSMSdss job and sends the archive.
 * The response timeout still applies to each request, so a long DFSMSdss job needs a larger response timeout.
 */
const BACKUP_TIMEOUT_SCALE = 10;

/** Result of an operation that must not go through the error handler of an outer connection. */
type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** System of a transfer that an error comes from. */
type TransferSide = 'source' | 'target';

/** Error of a transfer, with the system that caused it. */
class TransferSideError extends Error {
  constructor(
    readonly side: TransferSide,
    readonly cause: unknown
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
  }
}

/** Shared state of one transfer. `stopped` is true after the transfer call ended. */
interface TransferState {
  stopped: boolean;
}

/** Returns the progress callback of the SDK that reports each new 10 percent step. */
function percentProgress(
  progress: BackendProgressCallback | undefined,
  label: string
): (percent: number) => void {
  let lastStep = -1;
  return percent => {
    const step = Math.floor(percent / 10);
    if (step > lastStep) {
      lastStep = step;
      progress?.(`${label} (${step * 10}%)`);
    }
  };
}

/** Returns a unique USS path for a temporary archive. */
function tempArchivePath(): string {
  return `/tmp/zowex-backup-${randomUUID()}.pax`;
}

export class NativeBackend {
  constructor(private readonly options: NativeBackendOptions) {}

  /** Optional context for CEEDUMP metadata when the ZNP server abends. */
  private async withNativeClient<T>(
    systemId: SystemId,
    userId: string | undefined,
    fn: (client: ZSshClient) => Promise<T>,
    progress?: BackendProgressCallback,
    operationContext?: NativeOperationContext
  ): Promise<T> {
    const spec = this.options.getSpec(systemId, userId);
    if (!spec) {
      throw new Error(
        `No connection spec for system "${systemId}"${userId ? ` and user "${userId}"` : ''}`
      );
    }

    const key = cacheKey(spec);
    const prev = connectionLocks.get(key) ?? Promise.resolve();
    let release: () => void;
    const done = new Promise<void>(r => {
      release = r;
    });
    connectionLocks.set(
      key,
      prev.then(() => done)
    );

    log.debug('Native backend: waiting for connection lock', { key, systemId });
    await prev;
    log.debug('Native backend: connection lock acquired', { key, systemId });

    let credentials = await this.options.credentialProvider.getCredentials(systemId, userId, {
      progress,
    });

    try {
      try {
        return await this.connectAndRunOperation(
          spec,
          key,
          systemId,
          credentials,
          fn,
          progress,
          operationContext?.timeoutScale
        );
      } catch (attemptErr: unknown) {
        // SSH key auth failed: fall back to the password flow once (env / vault / elicitation /
        // VS Code prompt). markKeyFailed makes subsequent operations skip the key for this
        // connection; a failure of the password retry below flows to the classification handler.
        if (credentials.authMethod === 'key' && this.isKeyAuthFailure(attemptErr)) {
          log.info('SSH key authentication failed; falling back to password', {
            key,
            systemId,
            host: spec.host,
            port: spec.port,
            user: spec.user,
          });
          this.options.credentialProvider.markKeyFailed(spec);
          this.options.clientCache.evict(spec);
          credentials = await this.options.credentialProvider.getCredentials(systemId, userId, {
            progress,
          });
          return await this.connectAndRunOperation(
            spec,
            key,
            systemId,
            credentials,
            fn,
            progress,
            operationContext?.timeoutScale
          );
        }
        throw attemptErr;
      }
    } catch (err: unknown) {
      const abendSnippet = takeAbendSnippet(key);
      const isTimeout = err instanceof Error && err.message.includes('timed out');
      const toThrow = abendSnippet && isTimeout ? new Error(abendSnippet) : err;
      const msg = toThrow instanceof Error ? toThrow.message : String(toThrow);
      const additionalDetails = getAdditionalDetails(toThrow) ?? getAdditionalDetails(err);
      const code =
        toThrow && typeof toThrow === 'object' && 'code' in toThrow
          ? String(toThrow.code)
          : undefined;
      const fullMsg = additionalDetails ? `${msg} | ${additionalDetails}` : msg;
      const { isConnectionError, isInvalidPassword, isPasswordExpired } = classifyNativeError(
        fullMsg,
        code
      );
      const abendDetected = isAbendError(fullMsg);
      const truncatedModuleDetected = isZowexTruncatedModuleError(fullMsg);
      const zowexOperation = operationContext?.operation ?? 'unknown';
      const mcpTool = getCurrentMcpTool() ?? 'unknown';

      const abendReason: string | undefined = abendDetected
        ? sanitizeAbendMessage(String(fullMsg))
        : undefined;
      log.info('Native backend error (SSH/connection or auth)', {
        message: msg,
        additionalDetails,
        errorCode: code,
        systemId,
        host: spec.host,
        port: spec.port,
        user: spec.user,
        isConnectionError,
        isInvalidPassword,
        isPasswordExpired,
        abendDetected,
        truncatedModuleDetected,
      });
      if (truncatedModuleDetected) {
        log.notice(
          `Zowe Remote SSH server binary on z/OS appears truncated/corrupted during operation '${zowexOperation}' (MCP tool: '${mcpTool}') — this usually happens when the deploy directory ran out of space during a previous install. Connection evicted; the next request will attempt to redeploy automatically. Details: ${sanitizeAbendMessage(fullMsg)}`,
          { systemId, host: spec.host, user: spec.user, zowexOperation, mcpTool }
        );
      } else if (abendDetected) {
        log.notice(
          `Zowe Remote SSH server on z/OS abended during Zowe Remote SSH operation '${zowexOperation}' (MCP tool: '${mcpTool}'). ${abendReason}. Connection evicted; next request will use a new connection. Set ZOWE_MCP_CEEDUMP_SAVE_DIR to collect CEEDUMPs. Please report via GitHub issues: ${ZOWEX_ISSUES_URL}`,
          { systemId, host: spec.host, user: spec.user, zowexOperation, mcpTool, abendReason }
        );
        log.error(
          `Zowe Remote SSH unexpected internal error: abend during Zowe Remote SSH call '${zowexOperation}' (MCP tool: '${mcpTool}'). Details: ${abendReason}. Please report via GitHub issues: ${ZOWEX_ISSUES_URL}`
        );
      }
      log.debug('Native backend error detail', {
        err: toThrow instanceof Error ? toThrow.stack : String(toThrow),
      });

      if (isPasswordExpired) {
        this.options.credentialProvider.markInvalid(spec);
        this.options.clientCache.evict(spec);
        this.options.onPasswordInvalid?.(spec.user, spec.host, spec.port);
        throw new Error(
          `Password for ${spec.user}@${spec.host} has expired. Change your password on z/OS (e.g. via a 3270 terminal) and provide the new password.`
        );
      } else if (isInvalidPassword) {
        this.options.credentialProvider.markInvalid(spec);
        this.options.clientCache.evict(spec);
        this.options.onPasswordInvalid?.(spec.user, spec.host, spec.port);
      } else if (isConnectionError || truncatedModuleDetected) {
        this.options.clientCache.evict(spec);
        log.info(
          'Native connection evicted due to backend/connection error; lock released — next request will use a new connection',
          { key, systemId, host: spec.host, user: spec.user }
        );
        // A truncated module fails at z/OS load time, before zowex's runtime is up, so no
        // CEEDUMP is produced for it — only collect one for a genuine runtime abend.
        if (abendDetected && !truncatedModuleDetected) {
          void this.collectCeedumpAfterAbend(
            spec,
            systemId,
            userId,
            String(abendReason ?? msg),
            operationContext,
            mcpTool
          );
        }
      }
      if (truncatedModuleDetected) {
        throw new Error(
          `The Zowe Remote SSH server binary on z/OS appears to be truncated or corrupted — this usually ` +
            `happens when the deploy directory ran out of space during a previous install. The connection ` +
            `has been reset; retrying this request should trigger an automatic redeploy. If it keeps ` +
            `failing, free up space in the deploy directory (or its zFS filesystem) and try again. ` +
            `Details: ${sanitizeAbendMessage(fullMsg)}`
        );
      }
      if (abendDetected) {
        const userMessage = `An unexpected internal error occurred in Zowe Remote SSH (z/OS). Details: ${abendReason}. Please report via GitHub issues: ${ZOWEX_ISSUES_URL}`;
        throw new Error(userMessage);
      }
      if (additionalDetails) {
        throw new Error(formatErrorWithDetails(msg, additionalDetails));
      }
      throw toThrow;
    } finally {
      release!();
      log.debug('Native backend: connection lock released', { key, systemId });
    }
  }

  /**
   * Acquires (or reuses) a client for the given credentials and runs the operation with the
   * standard timeout + abend-capture race. Extracted so the key→password fallback can re-run the
   * same operation with different credentials without duplicating the timeout/abend plumbing.
   */
  private async connectAndRunOperation<T>(
    spec: ParsedConnectionSpec,
    key: string,
    systemId: SystemId,
    credentials: Credentials,
    fn: (client: ZSshClient) => Promise<T>,
    progress?: BackendProgressCallback,
    timeoutScale = 1
  ): Promise<T> {
    log.debug('Native backend: getOrCreate client', { key, systemId });
    const client = await this.options.clientCache.getOrCreate(spec, credentials, progress);
    log.debug('Native backend: got client, running operation', { key, systemId });
    progress?.('Running Zowe Remote SSH operation');

    let rejectAbend: (err: Error) => void;
    const abendPromise = new Promise<never>((_, reject) => {
      rejectAbend = reject;
    });
    const unbindStderr = installStderrAbendCapture(key, (snippet: string) => {
      rejectAbend(new Error(snippet));
    });
    const baseTimeoutSec = this.options.getResponseTimeout?.() ?? 60;
    const timeoutSec =
      (this.options.clientCache.hasKey(key) ? baseTimeoutSec : baseTimeoutSec * 2) * timeoutScale;
    const timeoutMs = timeoutSec * 1000;
    let timeoutId: ReturnType<typeof setTimeout>;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(
        () => reject(new Error(`Request timed out after ${timeoutSec} s`)),
        timeoutMs
      );
    });
    try {
      const result = await Promise.race([
        fn(client).finally(() => clearTimeout(timeoutId!)),
        timeoutPromise,
        abendPromise,
      ]);
      log.debug('Native backend: operation completed', { key, systemId });
      return result;
    } finally {
      unbindStderr();
    }
  }

  /** Returns true when the error indicates an SSH private-key authentication failure. */
  private isKeyAuthFailure(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err);
    const details = getAdditionalDetails(err);
    const full = details ? `${msg} | ${details}` : msg;
    return ZSshUtils.isPrivateKeyAuthFailure(full, true);
  }

  /**
   * After a ZNP server abend, connect with a new session, locate CEEDUMP in the user's
   * USS home, and save it locally (YAML meta + dump in one file). Runs fire-and-forget.
   * Save dir: ZOWE_MCP_CEEDUMP_SAVE_DIR ?? ZOWE_MCP_WORKSPACE_DIR ?? process.cwd().
   */
  private async collectCeedumpAfterAbend(
    spec: ParsedConnectionSpec,
    systemId: SystemId,
    userId: string | undefined,
    errorMessage: string,
    operationContext?: { operation: string; params: Record<string, unknown> },
    mcpTool?: string
  ): Promise<void> {
    const explicitDir =
      process.env.ZOWE_MCP_CEEDUMP_SAVE_DIR?.trim() ?? process.env.ZOWE_MCP_WORKSPACE_DIR?.trim();
    const saveDir = explicitDir !== undefined && explicitDir !== '' ? explicitDir : process.cwd();
    let client: ZSshClient | undefined;
    try {
      const credentials = await this.options.credentialProvider.getCredentials(
        systemId,
        userId,
        {}
      );
      client = await this.options.clientCache.getOrCreate(spec, credentials);
      const uss = this.getUss(client);

      const res = await uss.issueCmd({ commandText: 'echo $HOME' });
      const home = (res.data ?? '').trim();
      if (!home) {
        throw new Error('Could not determine USS home directory (echo $HOME returned empty).');
      }

      const listRes = await uss.listFiles({
        fspath: home,
        all: true,
        maxItems: 500,
      });
      const items = listRes.items ?? [];
      const ceedumps = items.filter(e => /^CEEDUMP/i.test(e.name));
      if (ceedumps.length === 0) {
        log.info('CEEDUMP collection: no CEEDUMP files found in USS home', {
          systemId,
          home,
          user: spec.user,
        });
        return;
      }
      ceedumps.sort((a, b) => {
        const ta = 'mtime' in a && typeof a.mtime === 'string' ? a.mtime : '';
        const tb = 'mtime' in b && typeof b.mtime === 'string' ? b.mtime : '';
        return tb.localeCompare(ta);
      });
      const newest = ceedumps[0];
      const dumpPath = `${home.replace(/\/$/, '')}/${newest.name}`;
      const readRes = await uss.readFile({
        fspath: dumpPath,
        localEncoding: LOCAL_ENCODING_UTF8,
      });
      const raw = readRes.data ?? '';
      const content = raw.length > 0 ? Buffer.from(raw, 'base64').toString('utf-8') : '';

      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const safeHost = spec.host.replace(/[^a-zA-Z0-9.-]/g, '_');
      const baseName = `zowe-ceedump-${timestamp}-${safeHost}-${spec.user}`;
      const meta = {
        operation: operationContext?.operation ?? 'unknown',
        params: operationContext?.params ?? {},
        systemId,
        host: spec.host,
        user: spec.user,
        timestamp: new Date().toISOString(),
        errorMessage: errorMessage.slice(0, 2000),
        ussHome: home,
        dumpFileName: newest.name,
      };

      if (!fs.existsSync(saveDir)) {
        fs.mkdirSync(saveDir, { recursive: true });
      }
      const yamlBlock = yamlDump(meta, { lineWidth: -1 });
      const combined = `${yamlBlock}\n---\n${content}`;
      const filePath = path.join(saveDir, `${baseName}.txt`);
      fs.writeFileSync(filePath, combined, 'utf-8');
      const absolutePath = path.resolve(filePath);
      log.info('CEEDUMP saved after abend', {
        systemId,
        operation: meta.operation,
        filePath: absolutePath,
      });
      this.options.onCeedumpCollected?.({
        path: absolutePath,
        reason: errorMessage.slice(0, 500),
        zowexOperation: meta.operation,
        mcpTool: mcpTool ?? undefined,
      });
    } catch (collectErr) {
      log.warning('CEEDUMP collection failed', {
        systemId,
        host: spec.host,
        user: spec.user,
        error: collectErr instanceof Error ? collectErr.message : String(collectErr),
      });
    } finally {
      if (client) {
        this.options.clientCache.evict(spec);
      }
    }
  }

  /** List members using an already-acquired client (avoids re-entering withNativeClient). */
  private async _listMembersWithClient(
    client: ZSshClient,
    dsn: string,
    pattern?: string
  ): Promise<MemberEntry[]> {
    const ds = (client as unknown as { ds: NativeDsApi }).ds;
    const memberListPattern = pattern ? pattern.replace(/%/g, '?') : undefined;
    const response = await ds.listDsMembers({ dsname: dsn, pattern: memberListPattern });
    let members: MemberEntry[] = (response.items ?? []).map(m => ({
      name: m.name.toUpperCase(),
    }));
    if (pattern) {
      const regex = memberPatternToRegExp(pattern);
      if (regex) {
        members = members.filter(m => regex.test(m.name));
      }
    }
    return members.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Read data set using an already-acquired client (avoids re-entering withNativeClient). */
  private async _readDatasetWithClient(
    client: ZSshClient,
    dsn: string,
    member?: string,
    encoding?: string
  ): Promise<ReadDatasetResult> {
    const resolvedDsn = member ? `${dsn}(${member})` : dsn;
    const mainframeEncoding = encoding ?? 'IBM-1047';
    const ds = (client as unknown as { ds: NativeDsApi }).ds;
    const response = await ds.readDataset({
      dsname: resolvedDsn,
      localEncoding: LOCAL_ENCODING_UTF8,
      encoding: mainframeEncoding,
    });
    const raw = response.data ?? '';
    const text = raw.length > 0 ? Buffer.from(raw, 'base64').toString('utf-8') : '';
    return {
      text,
      etag: response.etag ?? '',
      encoding: mainframeEncoding,
    };
  }

  /** Adapter for runSearchWithListAndRead that uses an already-acquired client (single lock). */
  private makeSearchAdapter(client: ZSshClient): SearchBackendAdapter {
    return {
      listMembers: (_systemId, dsn) => this._listMembersWithClient(client, dsn),
      readDataset: (_systemId, dsn, member, encoding) =>
        this._readDatasetWithClient(client, dsn, member, encoding),
    };
  }

  async listDatasets(
    systemId: SystemId,
    pattern: string,
    _volser?: string,
    userId?: string,
    attributes?: boolean,
    progress?: BackendProgressCallback
  ): Promise<DatasetEntry[]> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        const ds = (client as unknown as { ds: NativeDsApi }).ds;
        const response = await ds.listDatasets({
          pattern,
          attributes: attributes ?? true,
        });
        return (response.items ?? []).map(mapDatasetToEntry);
      },
      progress,
      { operation: 'listDatasets', params: { pattern, attributes } }
    );
  }

  async listMembers(
    systemId: SystemId,
    dsn: string,
    pattern?: string,
    progress?: BackendProgressCallback
  ): Promise<MemberEntry[]> {
    return this.withNativeClient(
      systemId,
      undefined,
      async client => {
        const ds = (client as unknown as { ds: NativeDsApi }).ds;
        const memberListPattern = pattern ? pattern.replace(/%/g, '?') : undefined;
        const response = await ds.listDsMembers({
          dsname: dsn,
          pattern: memberListPattern,
          attributes: true,
        });
        let members: MemberEntry[] = (response.items ?? []).map(mapMemberToEntry);

        if (pattern) {
          const regex = memberPatternToRegExp(pattern);
          if (regex) {
            members = members.filter(m => regex.test(m.name));
          }
        }

        return members.sort((a, b) => a.name.localeCompare(b.name));
      },
      progress,
      { operation: 'listMembers', params: { dsn, pattern } }
    );
  }

  /**
   * Reads data set content. Result is always UTF-8 (local encoding).
   * localEncoding is always UTF-8. The encoding argument is the mainframe (EBCDIC) encoding (tool layer resolves default).
   */
  async readDataset(
    systemId: SystemId,
    dsn: string,
    member?: string,
    encoding?: string,
    progress?: BackendProgressCallback
  ): Promise<ReadDatasetResult> {
    return this.withNativeClient(
      systemId,
      undefined,
      async client => {
        const resolvedDsn = member ? `${dsn}(${member})` : dsn;
        const mainframeEncoding = encoding ?? 'IBM-1047';
        // 'binary' selects the server's raw byte mode: no EBCDIC conversion,
        // and the returned text is the content as base64 rather than UTF-8
        const binary = mainframeEncoding === 'binary';
        const ds = (
          client as unknown as {
            ds: {
              readDataset(req: {
                dsname: string;
                /** Local (client) encoding for the result: UTF-8. */
                localEncoding?: string;
                /** Mainframe (EBCDIC) encoding for conversion, or 'binary'. */
                encoding?: string;
              }): Promise<{ etag?: string; data?: string }>;
            };
          }
        ).ds;
        const response = await ds.readDataset(
          binary
            ? { dsname: resolvedDsn, encoding: 'binary' }
            : {
                dsname: resolvedDsn,
                localEncoding: LOCAL_ENCODING_UTF8,
                encoding: mainframeEncoding,
              }
        );

        const raw = response.data ?? '';
        const text = binary
          ? raw
          : raw.length > 0
            ? Buffer.from(raw, 'base64').toString('utf-8')
            : '';

        return {
          text,
          etag: response.etag ?? '',
          encoding: mainframeEncoding,
        };
      },
      progress,
      { operation: 'readDataset', params: { dsn, member, encoding } }
    );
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
    progress?: BackendProgressCallback
  ): Promise<WriteDatasetResult> {
    const mainframeEncoding = encoding ?? 'IBM-1047';
    const binary = mainframeEncoding === 'binary';
    if (binary && (startLine != null || endLine != null)) {
      throw new Error(
        'Binary writes replace the whole data set; startLine/endLine are not supported.'
      );
    }
    if (startLine != null) {
      const readResult = await this.readDataset(
        systemId,
        dsn,
        member,
        mainframeEncoding,
        progress
      );
      const lines = readResult.text.split(/\r?\n/);
      const contentLines = content.split(/\r?\n/);
      const startIdx = startLine - 1;

      if (endLine != null) {
        const endIdx = Math.min(endLine - 1, lines.length - 1);
        const removeCount = Math.max(0, endIdx - startIdx + 1);
        while (lines.length < startIdx) {
          lines.push('');
        }
        lines.splice(startIdx, removeCount, ...contentLines);
      } else {
        const N = contentLines.length;
        while (lines.length < startIdx + N) {
          lines.push('');
        }
        for (let i = 0; i < N; i++) {
          lines[startIdx + i] = contentLines[i];
        }
      }
      content = lines.join('\n');
      etag = readResult.etag;
    }

    return this.withNativeClient(
      systemId,
      undefined,
      async client => {
        const targetDsn = member ? `${dsn}(${member})` : dsn;
        const ds = (client as unknown as { ds: NativeDsApi }).ds;
        // In binary mode the caller supplies base64 content; pass it through
        // untouched with the server's raw byte mode (no EBCDIC conversion)
        const data = binary ? content : Buffer.from(content, 'utf-8').toString('base64');
        const response = await ds.writeDataset(
          binary
            ? { dsname: targetDsn, data, encoding: 'binary', etag }
            : {
                dsname: targetDsn,
                data,
                localEncoding: LOCAL_ENCODING_UTF8,
                encoding: mainframeEncoding,
                etag,
              }
        );
        return { etag: response.etag };
      },
      progress
    );
  }

  async createDataset(
    systemId: SystemId,
    dsn: string,
    options: CreateDatasetOptions,
    _progress?: BackendProgressCallback
  ): Promise<CreateDatasetResult> {
    const DEFAULT_RECFM = 'FB';
    const DEFAULT_LRECL = 80;
    const DEFAULT_BLKSZ = 27920;
    const DEFAULT_DIRBLK = 5;
    const appliedRecfm = options.recfm ?? DEFAULT_RECFM;
    const appliedLrecl = options.lrecl ?? DEFAULT_LRECL;
    const appliedBlksz = options.blksz ?? DEFAULT_BLKSZ;
    // PDS (PO) uses directory blocks; PDS/E (PO-E / LIBRARY) does not—do not pass dirblk for PO-E.
    const appliedDirblk = options.type === 'PO' ? (options.dirblk ?? DEFAULT_DIRBLK) : undefined;

    // PDS/E: z/OS allocation uses DSORG=PO + DSNTYPE=LIBRARY (no dirblk).
    const effectiveDsorg = options.type === 'PO-E' ? 'PO' : options.type;
    const attributes: Record<string, unknown> = {
      dsorg: effectiveDsorg,
      recfm: appliedRecfm,
      lrecl: appliedLrecl,
      primary: options.primary ?? 1,
    };
    if (appliedBlksz !== undefined) attributes.blksize = appliedBlksz;
    if (options.secondary !== undefined) attributes.secondary = options.secondary;
    if (appliedDirblk !== undefined) attributes.dirblk = appliedDirblk;
    if (options.type === 'PO-E') attributes.dsntype = 'LIBRARY';
    if (options.volser) attributes.volser = options.volser;
    if (options.dataClass) attributes.dataclas = options.dataClass;
    if (options.storageClass) attributes.storclas = options.storageClass;
    if (options.managementClass) attributes.mgmtclas = options.managementClass;

    await this.withNativeClient(
      systemId,
      undefined,
      async client => {
        const ds = (client as unknown as { ds: NativeDsApi }).ds;
        await ds.createDataset({ dsname: dsn, attributes });
      },
      _progress
    );

    const applied: CreateDatasetApplied = {
      dsorg: options.type,
      recfm: appliedRecfm,
      lrecl: appliedLrecl,
      blksz: appliedBlksz,
      dirblk: appliedDirblk,
      primary: options.primary,
      secondary: options.secondary,
    };
    const messages = ['Dataset created on z/OS.'];
    return { applied, messages };
  }

  async deleteDataset(
    systemId: SystemId,
    dsn: string,
    member?: string,
    progress?: BackendProgressCallback
  ): Promise<void> {
    const targetDsn = member ? `${dsn}(${member})` : dsn;
    await this.withNativeClient(
      systemId,
      undefined,
      async client => {
        const ds = (client as unknown as { ds: NativeDsApi }).ds;
        await ds.deleteDataset({ dsname: targetDsn });
      },
      progress
    );
  }

  async getAttributes(
    systemId: SystemId,
    dsn: string,
    progress?: BackendProgressCallback
  ): Promise<DatasetAttributes> {
    const entries = await this.listDatasets(systemId, dsn, undefined, undefined, true, progress);
    const exact = entries.find(e => e.dsn.toUpperCase() === dsn.toUpperCase());
    if (!exact) {
      throw new Error(
        `Data set '${dsn}' not found on ${systemId}. ` +
          'Use listDatasets to see available data sets.'
      );
    }
    return {
      dsn: exact.dsn,
      dsorg: exact.dsorg,
      recfm: exact.recfm,
      lrecl: exact.lrecl,
      blksz: exact.blksz,
      volser: exact.volser,
      creationDate: exact.creationDate,
      referenceDate: exact.referenceDate,
      expirationDate: exact.expirationDate,
      multivolume: exact.multivolume,
      migrated: exact.migrated,
      encrypted: exact.encrypted,
      dsntype: exact.dsntype,
      dataclass: exact.dataclass,
      mgmtclass: exact.mgmtclass,
      storclass: exact.storclass,
      spaceUnits: exact.spaceUnits,
      usedPercent: exact.usedPercent,
      usedExtents: exact.usedExtents,
      primary: exact.primary,
      secondary: exact.secondary,
      devtype: exact.devtype,
      volsers: exact.volsers,
    };
  }

  async copyDataset(
    systemId: SystemId,
    sourceDsn: string,
    targetDsn: string,
    sourceMember?: string,
    targetMember?: string,
    progress?: BackendProgressCallback
  ): Promise<void> {
    const readResult = await this.readDataset(
      systemId,
      sourceDsn,
      sourceMember,
      undefined,
      progress
    );
    await this.writeDataset(
      systemId,
      targetDsn,
      readResult.text,
      targetMember,
      undefined,
      readResult.encoding,
      undefined,
      undefined,
      progress
    );
  }

  async renameDataset(
    systemId: SystemId,
    dsn: string,
    newDsn: string,
    member?: string,
    newMember?: string,
    progress?: BackendProgressCallback
  ): Promise<void> {
    await this.withNativeClient(
      systemId,
      undefined,
      async client => {
        const ds = (client as unknown as { ds: NativeDsApi }).ds;
        if (member && newMember) {
          await ds.renameMember({
            dsname: dsn,
            memberBefore: member,
            memberAfter: newMember,
          });
        } else {
          await ds.renameDataset({
            dsnameBefore: dsn,
            dsnameAfter: newDsn,
          });
        }
      },
      progress
    );
  }

  async searchInDataset(
    systemId: SystemId,
    dsn: string,
    options: SearchInDatasetOptions,
    progress?: BackendProgressCallback
  ): Promise<SearchInDatasetResult> {
    const forceFallback =
      process.env.ZOWE_MCP_SEARCH_FORCE_FALLBACK === '1' ||
      process.env.ZOWE_MCP_SEARCH_FORCE_FALLBACK === 'true';

    return this.withNativeClient(
      systemId,
      undefined,
      async client => {
        if (forceFallback) {
          log.info('searchInDataset using fallback (ZOWE_MCP_SEARCH_FORCE_FALLBACK)', {
            dsn,
            string: options.string,
          });
          return runSearchWithListAndRead(
            this.makeSearchAdapter(client),
            systemId,
            dsn,
            options,
            log
          );
        }
        return this.searchWithToolApi(client, systemId, dsn, options);
      },
      progress
    );
  }

  /**
   * Search using ZNP tool.search (SuperC on z/OS) + UtilsApi.tools.parseSearchOutput.
   * Falls back to list-and-read when the member filter cannot be expressed via SuperC, or when
   * SuperC output parses summary counts but not per-member rows (parser / format mismatch).
   */
  private async searchWithToolApi(
    client: ZSshClient,
    systemId: SystemId,
    dsn: string,
    options: SearchInDatasetOptions
  ): Promise<SearchInDatasetResult> {
    const tool = this.getTool(client);
    const searchDsn = options.member ? `${dsn}(${options.member})` : dsn;
    const parms = options.parms || undefined;
    log.info('searchInDataset using tool.search', {
      dsn: searchDsn,
      string: options.string,
      parms,
    });

    const response = await tool.search({
      dsname: searchDsn,
      string: options.string,
      parms,
    });
    const rawOutput = response.data ?? '';
    if (!rawOutput) {
      return {
        dataset: dsn,
        members: [],
        summary: {
          linesFound: 0,
          linesProcessed: 0,
          membersWithLines: 0,
          membersWithoutLines: 0,
          searchPattern: options.string,
          processOptions: options.parms,
        },
      };
    }

    const sdk = (await import('@zowe/zowex-for-zowe-sdk')) as unknown as {
      UtilsApi?: {
        tools: {
          parseSearchOutput: (output: string) => ZowexParsedSearchResult;
        };
      };
    };
    if (!sdk.UtilsApi?.tools?.parseSearchOutput) {
      throw new Error(
        'SDK does not export UtilsApi.tools.parseSearchOutput. Upgrade to zowex-sdk 0.3.0+ or set ZOWE_MCP_SEARCH_FORCE_FALLBACK=1 to use the list+read fallback.'
      );
    }
    const parsed = sdk.UtilsApi.tools.parseSearchOutput(rawOutput);

    const members = parsed.members.map(m => ({
      name: m.name,
      matches: m.matches.map(match => ({
        lineNumber: match.lineNumber,
        content: match.content,
        ...(match.beforeContext?.length ? { beforeContext: match.beforeContext } : {}),
        ...(match.afterContext?.length ? { afterContext: match.afterContext } : {}),
      })),
    }));

    const summarySaysMatches =
      parsed.summary.linesFound > 0 || parsed.summary.membersWithLines > 0;
    if (members.length === 0 && summarySaysMatches) {
      log.notice(
        'ZNP tool.search SuperC output parsed summary but no member rows; using list+read search fallback',
        { dsname: searchDsn, linesFound: parsed.summary.linesFound }
      );
      return runSearchWithListAndRead(this.makeSearchAdapter(client), systemId, dsn, options, log);
    }

    return {
      dataset: dsn,
      members,
      summary: {
        linesFound: parsed.summary.linesFound,
        linesProcessed: parsed.summary.linesProcessed,
        membersWithLines: parsed.summary.membersWithLines,
        membersWithoutLines: parsed.summary.membersWithoutLines,
        searchPattern: parsed.summary.searchPattern ?? options.string,
        processOptions: parsed.summary.processOptions ?? options.parms,
      },
    };
  }

  // -------------------------------------------------------------------------
  // USS operations
  // -------------------------------------------------------------------------

  private getUss(client: ZSshClient): NativeUssApi {
    return (client as unknown as { uss: NativeUssApi }).uss;
  }

  private getTso(client: ZSshClient): NativeTsoApi {
    return (client as unknown as { tso: NativeTsoApi }).tso;
  }

  private getTool(client: ZSshClient): NativeToolApi {
    return (client as unknown as { tool: NativeToolApi }).tool;
  }

  private mapUssItem(item: {
    name: string;
    size?: number;
    mode?: string;
    mtime?: string;
    filetag?: string;
  }): UssFileEntry {
    return {
      name: item.name,
      size: item.size,
      mode: item.mode,
      mtime: item.mtime,
      filetag: item.filetag,
    };
  }

  async listUssFiles(
    systemId: SystemId,
    path: string,
    options?: ListUssFilesOptions,
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<UssFileEntry[]> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        const uss = this.getUss(client);
        const response = await uss.listFiles({
          fspath: path,
          all: options?.includeHidden,
          long: options?.longFormat,
          depth: options?.depth ?? 1,
          maxItems: options?.maxItems,
        });
        const items = response.items ?? [];
        return items.map(item => this.mapUssItem(item));
      },
      progress
    );
  }

  async readUssFile(
    systemId: SystemId,
    path: string,
    encoding?: string,
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<ReadUssFileResult> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        const uss = this.getUss(client);
        const mainframeEncoding = encoding ?? 'IBM-1047';
        // 'binary' selects the server's raw byte mode: no conversion, and the
        // returned text is the content as base64 rather than UTF-8
        const binary = mainframeEncoding === 'binary';
        const response = await uss.readFile(
          binary
            ? { fspath: path, encoding: 'binary' }
            : {
                fspath: path,
                encoding: mainframeEncoding,
                localEncoding: LOCAL_ENCODING_UTF8,
              }
        );
        const raw = response.data ?? '';
        const text = binary
          ? raw
          : raw.length > 0
            ? Buffer.from(raw, 'base64').toString('utf-8')
            : '';
        return {
          text,
          etag: response.etag ?? '',
          encoding: binary ? 'binary' : (response.encoding ?? mainframeEncoding),
        };
      },
      progress
    );
  }

  async writeUssFile(
    systemId: SystemId,
    path: string,
    content: string,
    etag?: string,
    encoding?: string,
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<WriteUssFileResult> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        const uss = this.getUss(client);
        const mainframeEncoding = encoding ?? 'IBM-1047';
        // In binary mode the caller supplies base64 content; pass it through
        // untouched with the server's raw byte mode (no conversion)
        const binary = mainframeEncoding === 'binary';
        const data = binary ? content : Buffer.from(content, 'utf-8').toString('base64');
        const response = await uss.writeFile(
          binary
            ? { fspath: path, data, etag, encoding: 'binary' }
            : {
                fspath: path,
                data,
                etag,
                encoding: mainframeEncoding,
                localEncoding: LOCAL_ENCODING_UTF8,
              }
        );
        return {
          etag: response.etag,
          created: response.created ?? false,
        };
      },
      progress
    );
  }

  async createUssFile(
    systemId: SystemId,
    path: string,
    options: CreateUssFileOptions,
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<void> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        const uss = this.getUss(client);
        await uss.createFile({
          fspath: path,
          isDir: options.isDirectory,
          permissions: options.permissions,
        });
      },
      progress
    );
  }

  async deleteUssFile(
    systemId: SystemId,
    path: string,
    recursive?: boolean,
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<void> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        const uss = this.getUss(client);
        await uss.deleteFile({ fspath: path, recursive });
      },
      progress
    );
  }

  async chmodUssFile(
    systemId: SystemId,
    path: string,
    mode: string,
    recursive?: boolean,
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<void> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        const uss = this.getUss(client);
        await uss.chmodFile({ fspath: path, mode, recursive });
      },
      progress
    );
  }

  async chownUssFile(
    systemId: SystemId,
    path: string,
    owner: string,
    recursive?: boolean,
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<void> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        const uss = this.getUss(client);
        await uss.chownFile({ fspath: path, owner, recursive });
      },
      progress
    );
  }

  async chtagUssFile(
    systemId: SystemId,
    path: string,
    tag: string,
    recursive?: boolean,
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<void> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        const uss = this.getUss(client);
        await uss.chtagFile({ fspath: path, tag, recursive });
      },
      progress
    );
  }

  async copyUssFile(
    systemId: SystemId,
    sourcePath: string,
    targetPath: string,
    options?: {
      recursive?: boolean;
      followSymlinks?: boolean;
      preserveAttributes?: boolean;
      force?: boolean;
    },
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<void> {
    await this.withNativeClient(
      systemId,
      userId,
      async client => {
        const uss = this.getUss(client);
        await (
          uss as unknown as {
            copyUss: (req: {
              srcFsPath: string;
              dstFsPath: string;
              recursive?: boolean;
              followSymlinks?: boolean;
              preserveAttributes?: boolean;
              force?: boolean;
            }) => Promise<{ success?: boolean }>;
          }
        ).copyUss({
          srcFsPath: sourcePath,
          dstFsPath: targetPath,
          recursive: options?.recursive,
          followSymlinks: options?.followSymlinks,
          preserveAttributes: options?.preserveAttributes,
          force: options?.force,
        });
      },
      progress
    );
  }

  async runUnixCommand(
    systemId: SystemId,
    commandText: string,
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<string> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        log.info('runUnixCommand resolving uss API', { systemId, commandText });
        const uss = this.getUss(client);
        log.info('runUnixCommand calling uss.issueCmd', { systemId, commandText });
        const response = await uss.issueCmd({ commandText });
        const data = response.data ?? '';
        log.debug('runUnixCommand completed', {
          systemId,
          commandText,
          outputLength: data.length,
        });
        return data;
      },
      progress
    );
  }

  async runTsoCommand(
    systemId: SystemId,
    commandText: string,
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<string> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        log.info('runTsoCommand resolving tso API', { systemId, commandText });
        const tso = this.getTso(client);
        log.info('runTsoCommand calling tso.issueCmd', { systemId, commandText });
        const response = await tso.issueCmd({ commandText });
        const data = response.data ?? '';
        const maxLogOutput = 2000;
        const outputPreview =
          data.length <= maxLogOutput ? data : data.slice(0, maxLogOutput) + '... (truncated)';
        log.debug('runTsoCommand completed', {
          systemId,
          commandText,
          outputLength: data.length,
          output: outputPreview,
        });
        return data;
      },
      progress
    );
  }

  private getConsole(client: ZSshClient): NativeConsoleApi {
    return (client as unknown as { console: NativeConsoleApi }).console;
  }

  private getSystem(client: ZSshClient): NativeSystemApi {
    return (client as unknown as { system: NativeSystemApi }).system;
  }

  private getCertificates(client: ZSshClient): NativeCertApi {
    return client.certificates;
  }

  /** Maps a certificate/key ring action response to our RACF-neutral CertActionResult. */
  private mapCertActionResult(response: ZowexCerts.CertCommandResponse): CertActionResult {
    return {
      ...(response.warning !== undefined && {
        warning: sanitizeZowexString(response.warning) ?? response.warning,
      }),
      ...(response.safReturns !== undefined && {
        safReturnCodes: {
          functionCode: response.safReturns.functionCode,
          safReturnCode: response.safReturns.safReturnCode,
          productReturnCode: response.safReturns.esmReturnCode,
          productReasonCode: response.safReturns.esmReasonCode,
        },
      }),
      ...(response.gskReturnCode !== undefined && { gskReturnCode: response.gskReturnCode }),
    };
  }

  async runConsoleCommand(
    systemId: SystemId,
    commandText: string,
    consoleName?: string,
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<string> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        log.info('runConsoleCommand calling console.issueCmd', { systemId, commandText });
        const consoleApi = this.getConsole(client);
        const response = await consoleApi.issueCmd({ commandText, consoleName });
        return response.data ?? '';
      },
      progress,
      {
        operation: 'runConsoleCommand',
        params: { commandText: commandText.slice(0, 80), consoleName },
      }
    );
  }

  async restoreDataset(
    systemId: SystemId,
    dsn: string,
    progress?: BackendProgressCallback
  ): Promise<void> {
    await this.withNativeClient(
      systemId,
      undefined,
      async client => {
        const ds = (client as unknown as { ds: NativeDsApi }).ds;
        await (
          ds as unknown as {
            restoreDataset: (req: { dsname: string }) => Promise<{ success?: boolean }>;
          }
        ).restoreDataset({ dsname: dsn });
      },
      progress
    );
  }

  async backupToFile(
    systemId: SystemId,
    resources: string[],
    localFile: string,
    options: CreateBackupOptions = {},
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<BackupToFileResult> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        progress?.('Running the DFSMSdss backup job');
        const response = await BackupUtils.backupToFile(client, resources, localFile, {
          ...options,
          progressCallback: percentProgress(progress, 'Downloading the archive'),
        });
        const { size } = await fs.promises.stat(localFile);
        return { resourceCount: response.resourceCount, bytesWritten: size };
      },
      progress,
      {
        operation: 'backupToFile',
        params: { resources },
        timeoutScale: BACKUP_TIMEOUT_SCALE,
      }
    );
  }

  async restoreFromFile(
    systemId: SystemId,
    localFile: string,
    options: RestoreBackupOptions = {},
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<RestoreFromFileResult> {
    const { size } = await fs.promises.stat(localFile);
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        const response = await BackupUtils.restoreFromFile(client, localFile, {
          ...options,
          progressCallback: percentProgress(progress, 'Uploading the archive'),
        });
        return { resourceCount: response.resourceCount, bytesRead: size };
      },
      progress,
      {
        operation: 'restoreFromFile',
        params: { rename: options.rename, replace: options.replace },
        timeoutScale: BACKUP_TIMEOUT_SCALE,
      }
    );
  }

  async transferResources(
    sourceSystemId: SystemId,
    targetSystemId: SystemId,
    resources: string[],
    options: TransferResourcesOptions = {},
    progress?: BackendProgressCallback
  ): Promise<TransferResourcesResult> {
    const { sourceUserId, targetUserId } = options;
    const sourceSpec = this.options.getSpec(sourceSystemId, sourceUserId);
    const targetSpec = this.options.getSpec(targetSystemId, targetUserId);
    if (!sourceSpec || !targetSpec) {
      const missing = sourceSpec ? targetSystemId : sourceSystemId;
      throw new Error(`No connection spec for system "${missing}"`);
    }
    const sourceKey = cacheKey(sourceSpec);
    const targetKey = cacheKey(targetSpec);
    const context: NativeOperationContext = {
      operation: 'transferResources',
      params: { resources, targetSystemId },
      timeoutScale: BACKUP_TIMEOUT_SCALE,
    };
    // The operation timeout rejects the call but does not stop the transfer function.
    // The flag stops the transfer before the restore and before each delete after the call ends.
    const state: TransferState = { stopped: false };
    const run = (source: ZSshClient, target: ZSshClient): Promise<TransferResourcesResult> =>
      this.runTransfer(source, target, resources, options, state, progress);

    try {
      if (sourceKey === targetKey) {
        // One connection: a second lock on the same connection would never be released
        return await this.withNativeClient(
          sourceSystemId,
          sourceUserId,
          client =>
            run(client, client).catch((err: unknown) => {
              throw err instanceof TransferSideError ? err.cause : err;
            }),
          progress,
          context
        );
      }

      // Take the two connection locks in a fixed order. Two transfers in opposite directions then cannot block each other.
      const sourceFirst = sourceKey < targetKey;
      const outerSide: TransferSide = sourceFirst ? 'source' : 'target';
      const [outerId, outerUser, innerId, innerUser] = sourceFirst
        ? [sourceSystemId, sourceUserId, targetSystemId, targetUserId]
        : [targetSystemId, targetUserId, sourceSystemId, sourceUserId];
      // Each connection has an error handler that can reset its credentials or its connection.
      // An error must go only to the handler of the connection that caused the error.
      const outcome = await this.withNativeClient(
        outerId,
        outerUser,
        async (outer): Promise<Outcome<TransferResourcesResult>> => {
          let inner: Outcome<TransferResourcesResult>;
          try {
            inner = await this.withNativeClient(
              innerId,
              innerUser,
              async (innerClient): Promise<Outcome<TransferResourcesResult>> => {
                try {
                  const value = await (sourceFirst
                    ? run(outer, innerClient)
                    : run(innerClient, outer));
                  return { ok: true, value };
                } catch (err) {
                  if (!(err instanceof TransferSideError)) throw err;
                  if (err.side === outerSide) {
                    // Keep this error away from the handler of the inner connection
                    return { ok: false, error: err.cause };
                  }
                  throw err.cause;
                }
              },
              progress,
              context
            );
          } catch (error) {
            // The handler of the inner connection already handled this error
            return { ok: false, error };
          }
          if (!inner.ok) {
            // The outer connection caused this error. Let the handler of the outer connection handle it.
            throw inner.error;
          }
          return inner;
        },
        progress,
        context
      );
      if (!outcome.ok) {
        throw outcome.error;
      }
      return outcome.value;
    } finally {
      state.stopped = true;
    }
  }

  /**
   * Backs up the resources on the source system, sends the archive to the target system as a stream, and restores it.
   * The temporary archives on the two systems are always deleted.
   * Throws a {@link TransferSideError} that names the system that caused the error.
   */
  private async runTransfer(
    source: ZSshClient,
    target: ZSshClient,
    resources: string[],
    options: TransferResourcesOptions,
    state: TransferState,
    progress?: BackendProgressCallback
  ): Promise<TransferResourcesResult> {
    const sameConnection = source === target;
    const sourceFile = tempArchivePath();
    const targetFile = sameConnection ? sourceFile : tempArchivePath();
    const onSide = <T>(side: TransferSide, promise: Promise<T>): Promise<T> =>
      promise.catch((err: unknown) => {
        throw new TransferSideError(side, err);
      });
    const checkNotStopped = (): void => {
      if (state.stopped) {
        throw new TransferSideError('source', new Error('The transfer was stopped.'));
      }
    };
    let archiveCount: number;
    let restoredCount: number;
    try {
      progress?.('Running the DFSMSdss backup job on the source system');
      const archive = await onSide(
        'source',
        source.backup.create({ resources, file: sourceFile, ...options.backup })
      );
      archiveCount = archive.resourceCount;
      if (!sameConnection) {
        // Create the file first so that only its owner can read the archive
        await onSide('target', target.uss.createFile({ fspath: targetFile, permissions: '600' }));
        const pipe = new PassThrough();
        // If one side fails, the other side must not wait for data. Report the first error:
        // the error of the other side is only the result of the closed stream.
        let firstError: TransferSideError | undefined;
        const stopOnError = (side: TransferSide) => (err: Error) => {
          firstError ??= new TransferSideError(side, err);
          pipe.destroy(err);
        };
        await Promise.all([
          source.uss
            .readFile(
              { fspath: archive.file, encoding: 'binary', stream: () => pipe },
              percentProgress(progress, 'Sending the archive to the target system')
            )
            .catch(stopOnError('source')),
          target.uss
            .writeFile({ fspath: targetFile, encoding: 'binary', stream: () => pipe })
            .catch(stopOnError('target')),
        ]);
        if (firstError) {
          throw firstError;
        }
      }
      checkNotStopped();
      progress?.('Running the DFSMSdss restore job on the target system');
      const restored = await onSide(
        'target',
        target.backup.restore({ file: targetFile, ...options.restore })
      );
      restoredCount = restored.resourceCount;
    } finally {
      // The file does not exist if the operation failed before the server created it
      await source.uss.deleteFile({ fspath: sourceFile }).catch(() => undefined);
      if (!sameConnection) {
        await target.uss.deleteFile({ fspath: targetFile }).catch(() => undefined);
      }
    }

    const deleted: string[] = [];
    const deleteErrors: { resource: string; message: string }[] = [];
    if (options.deleteSource) {
      // Delete only when the target system restored all the resources of the archive
      const complete = restoredCount === archiveCount && archiveCount >= resources.length;
      progress?.('Deleting the resources from the source system');
      for (const resource of resources) {
        if (!complete) {
          deleteErrors.push({
            resource,
            message: `Not deleted: the archive has ${archiveCount} resource(s) and the target system restored ${restoredCount}.`,
          });
          continue;
        }
        try {
          checkNotStopped();
          await this.deleteTransferredResource(source, resource);
          deleted.push(resource);
        } catch (err) {
          const cause = err instanceof TransferSideError ? err.cause : err;
          deleteErrors.push({
            resource,
            message: cause instanceof Error ? cause.message : String(cause),
          });
        }
      }
    }
    return { resourceCount: restoredCount, deleted, deleteErrors };
  }

  /** Deletes one USS path, VSAM cluster, or other data set after a move. */
  private async deleteTransferredResource(client: ZSshClient, resource: string): Promise<void> {
    if (resource.startsWith('/')) {
      await client.uss.deleteFile({ fspath: resource, recursive: true });
      return;
    }
    const listed = await client.ds.listDatasets({ pattern: resource, attributes: true });
    const entry = (listed.items ?? []).find(
      item => item.name.trim().toUpperCase() === resource.toUpperCase()
    );
    if (entry?.dsorg?.trim() === 'VS') {
      await client.ds.deleteVsam({ dsname: resource });
    } else {
      await client.ds.deleteDataset({ dsname: resource });
    }
  }

  async listApfLibraries(
    systemId: SystemId,
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<ListApfResult> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        const system = this.getSystem(client);
        const response = await system.listApf({});
        const items = (response.items ?? []).map(i => ({
          dsn: (sanitizeZowexString(i.dsname) ?? i.dsname).trim(),
          volser: (sanitizeZowexString(i.volume) ?? i.volume ?? '').trim(),
        }));
        return { items };
      },
      progress,
      { operation: 'listApfLibraries', params: {} }
    );
  }

  async listProclib(
    systemId: SystemId,
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<ListProclibResult> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        const system = this.getSystem(client);
        const response = await system.listProclib({});
        // Entries come back space-padded from the RPC, unlike listApf/listLinklist.
        const items = (response.items ?? []).map(i => ({
          dsn: (sanitizeZowexString(i) ?? i).trim(),
        }));
        return { items };
      },
      progress,
      { operation: 'listProclib', params: {} }
    );
  }

  async listParmlib(
    systemId: SystemId,
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<ListParmlibResult> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        const system = this.getSystem(client);
        const response = await system.listParmlib({});
        const items = (response.items ?? []).map(i => ({
          dsn: (sanitizeZowexString(i) ?? i).trim(),
        }));
        return { items };
      },
      progress,
      { operation: 'listParmlib', params: {} }
    );
  }

  async listLinklist(
    systemId: SystemId,
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<ListLinklistResult> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        const system = this.getSystem(client);
        const response = await system.listLinklist({});
        const items = (response.items ?? []).map(i => ({
          dsn: (sanitizeZowexString(i.dsname) ?? i.dsname).trim(),
          volser: (sanitizeZowexString(i.volume) ?? i.volume ?? '').trim(),
          apfAuthorized: i.apf ?? false,
        }));
        return { items };
      },
      progress,
      { operation: 'listLinklist', params: {} }
    );
  }

  async viewSyslog(
    systemId: SystemId,
    options?: ViewSyslogOptions,
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<ViewSyslogResult> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        const system = this.getSystem(client);
        const response = await system.viewSyslog({
          date: options?.date,
          time: options?.time,
          secondsAgo: options?.secondsAgo,
          maxLines: options?.maxLines,
        });
        return {
          text: response.data ?? '',
          startDate: response.startDate,
          startTime: response.startTime,
          endDate: response.endDate,
          endTime: response.endTime,
          returnedLines: response.returnedLines,
          hasMore: response.hasMore,
        };
      },
      progress,
      { operation: 'viewSyslog', params: { ...(options ?? {}) } }
    );
  }

  async connectCertificate(
    systemId: SystemId,
    options: ConnectCertificateOptions,
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<CertActionResult> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        const certificates = this.getCertificates(client);
        const response = await certificates.connectCertificate({
          owner: options.owner,
          keyring: options.keyring,
          label: options.label,
          fromRing: options.fromRing,
          fromDatabase: options.fromDatabase,
          usage: options.usage,
          default: options.isDefault,
        });
        return this.mapCertActionResult(response);
      },
      progress,
      {
        operation: 'connectCertificate',
        params: {
          owner: options.owner,
          keyring: options.keyring,
          label: options.label,
          fromRing: options.fromRing,
          fromDatabase: options.fromDatabase,
        },
      }
    );
  }

  async deleteCertificate(
    systemId: SystemId,
    options: DeleteCertificateOptions,
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<CertActionResult> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        const certificates = this.getCertificates(client);
        const response = await certificates.deleteCertificate({
          owner: options.owner,
          label: options.label,
          keyring: options.keyring,
          database: options.database,
          skipRefresh: options.skipRefresh,
        });
        return this.mapCertActionResult(response);
      },
      progress,
      {
        operation: 'deleteCertificate',
        params: { owner: options.owner, label: options.label, keyring: options.keyring },
      }
    );
  }

  async exportCertificate(
    systemId: SystemId,
    options: ExportCertificateOptions,
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<ExportCertificateResult> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        const certificates = this.getCertificates(client);
        const response = await certificates.exportCertificate({
          owner: options.owner,
          keyring: options.keyring,
          label: options.label,
          format: options.format,
          file: options.file,
          password: options.password,
        });
        const format = sanitizeZowexString(response.format) ?? response.format;
        return {
          label: sanitizeZowexString(response.label) ?? response.label,
          owner: sanitizeZowexString(response.owner) ?? response.owner,
          keyring: sanitizeZowexString(response.keyring) ?? response.keyring,
          format,
          file: response.file !== undefined ? sanitizeZowexString(response.file) : undefined,
          bytesWritten: response.bytesWritten,
          data:
            response.data !== undefined && format !== 'p12'
              ? Buffer.from(response.data, 'base64').toString('utf-8')
              : undefined,
        };
      },
      progress
    );
  }

  async importCertificate(
    systemId: SystemId,
    options: ImportCertificateOptions,
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<ImportCertificateResult> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        const certificates = this.getCertificates(client);
        const response = await certificates.importCertificate({
          owner: options.owner,
          keyring: options.keyring,
          label: options.label,
          usage: options.usage,
          file: options.file,
          password: options.password,
          skipRefresh: options.skipRefresh,
        });
        return {
          ...this.mapCertActionResult(response),
          label: sanitizeZowexString(response.label) ?? response.label,
          owner: sanitizeZowexString(response.owner) ?? response.owner,
          keyring: sanitizeZowexString(response.keyring) ?? response.keyring,
        };
      },
      progress
    );
  }

  async showCertificate(
    systemId: SystemId,
    options: ShowCertificateOptions,
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<ShowCertificateResult> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        const certificates = this.getCertificates(client);
        const response = await certificates.showCertificate({
          owner: options.owner,
          keyring: options.keyring,
          label: options.label,
        });
        return {
          label: sanitizeZowexString(response.label) ?? response.label,
          owner: sanitizeZowexString(response.owner) ?? response.owner,
          usage: sanitizeZowexString(response.usage) ?? response.usage,
          status: sanitizeZowexString(response.status) ?? response.status,
          isDefault: response.default,
          keyType: response.keyType,
          keySize: response.keySize,
          serialNumber:
            response.serialNumber !== undefined
              ? sanitizeZowexString(response.serialNumber)
              : undefined,
          notBefore: response.notBefore,
          notAfter: response.notAfter,
          recordId:
            response.recordId !== undefined ? sanitizeZowexString(response.recordId) : undefined,
        };
      },
      progress,
      {
        operation: 'showCertificate',
        params: { owner: options.owner, keyring: options.keyring, label: options.label },
      }
    );
  }

  async setDefaultCertificate(
    systemId: SystemId,
    options: SetDefaultCertificateOptions,
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<CertActionResult> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        const certificates = this.getCertificates(client);
        const response = await certificates.setDefaultCertificate({
          owner: options.owner,
          keyring: options.keyring,
          label: options.label,
        });
        return this.mapCertActionResult(response);
      },
      progress,
      {
        operation: 'setDefaultCertificate',
        params: { owner: options.owner, keyring: options.keyring, label: options.label },
      }
    );
  }

  async trustCertificate(
    systemId: SystemId,
    options: TrustCertificateOptions,
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<CertActionResult> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        const certificates = this.getCertificates(client);
        const response = await certificates.trustCertificate({
          owner: options.owner,
          label: options.label,
          status: options.status,
        });
        return this.mapCertActionResult(response);
      },
      progress,
      {
        operation: 'trustCertificate',
        params: { owner: options.owner, label: options.label, status: options.status },
      }
    );
  }

  async renameCertificate(
    systemId: SystemId,
    options: RenameCertificateOptions,
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<CertActionResult> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        const certificates = this.getCertificates(client);
        const response = await certificates.renameCertificate({
          owner: options.owner,
          label: options.label,
          newLabel: options.newLabel,
        });
        return this.mapCertActionResult(response);
      },
      progress,
      {
        operation: 'renameCertificate',
        params: { owner: options.owner, label: options.label, newLabel: options.newLabel },
      }
    );
  }

  async refreshCertificateClass(
    systemId: SystemId,
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<CertActionResult> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        const certificates = this.getCertificates(client);
        const response = await certificates.refreshDigtcert({});
        return this.mapCertActionResult(response);
      },
      progress,
      { operation: 'refreshCertificateClass', params: {} }
    );
  }

  async getUssHome(
    systemId: SystemId,
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<string> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        log.info('getUssHome resolving uss API', { systemId });
        const uss = this.getUss(client);
        try {
          log.info('getUssHome calling uss.issueCmd(echo $HOME)', { systemId });
          const response = await uss.issueCmd({ commandText: 'echo $HOME' });
          const home = (response.data ?? '').trim();
          log.debug('getUssHome issueUnix response', {
            systemId,
            homeLength: home.length,
            home: home || '(empty)',
          });
          if (!home) {
            throw new Error('Could not determine USS home directory (echo $HOME returned empty).');
          }
          return home;
        } catch (err) {
          log.warning('getUssHome uss.issueCmd failed', {
            systemId,
            error: (err as Error).message,
          });
          throw err;
        }
      },
      progress
    );
  }

  async getUssTempDir(
    systemId: SystemId,
    basePath: string,
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<string> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        const uss = this.getUss(client);
        const existing = await uss.listFiles({
          fspath: basePath,
          all: true,
          maxItems: 5000,
        });
        const names = new Set((existing.items ?? []).map(e => e.name));
        const { randomBytes } = await import('node:crypto');
        for (let i = 0; i < 20; i++) {
          const name = `tmp.${randomBytes(4).toString('hex')}`;
          if (!names.has(name)) {
            return `${basePath.replace(/\/$/, '')}/${name}`;
          }
        }
        throw new Error('Could not find unique temp directory after 20 attempts.');
      },
      progress
    );
  }

  async getUssTempPath(
    systemId: SystemId,
    dirPath: string,
    prefix?: string,
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<string> {
    return this.withNativeClient(
      systemId,
      userId,
      async client => {
        const uss = this.getUss(client);
        const existing = await uss.listFiles({
          fspath: dirPath,
          all: true,
          maxItems: 5000,
        });
        const names = new Set((existing.items ?? []).map(e => e.name));
        const { randomBytes } = await import('node:crypto');
        for (let i = 0; i < 20; i++) {
          const name = prefix
            ? `${prefix}.${randomBytes(4).toString('hex')}`
            : randomBytes(8).toString('hex');
          if (!names.has(name)) {
            return `${dirPath.replace(/\/$/, '')}/${name}`;
          }
        }
        throw new Error('Could not find unique temp path after 20 attempts.');
      },
      progress
    );
  }

  async deleteUssUnderPath(
    systemId: SystemId,
    path: string,
    userId?: string,
    progress?: BackendProgressCallback
  ): Promise<{ deleted: string[] }> {
    const normalized = path.replace(/\/$/, '') || path;
    await this.withNativeClient(
      systemId,
      userId,
      async client => {
        const uss = this.getUss(client);
        progress?.(`Deleting ${normalized}`);
        await uss.deleteFile({ fspath: normalized, recursive: true });
      },
      progress
    );
    return { deleted: [normalized] };
  }

  private getJobs(client: ZSshClient): NativeJobsApi {
    const clientWithJobs = client as unknown as { jobs?: NativeJobsApi };
    const jobs = clientWithJobs.jobs;
    if (jobs == null) {
      log.debug('ZNP client.jobs is missing', {
        clientKeys: typeof client === 'object' && client !== null ? Object.keys(client) : [],
      });
      throw new Error(
        'Zowe Remote SSH (zowex-sdk) client does not expose jobs API (client.jobs is missing). Ensure the SDK and z/OS server support job operations.'
      );
    }
    const jobsRecord = jobs as unknown as Record<string, unknown>;
    requireMethods(log, 'ZNP client.jobs', jobsRecord, [
      'getStatus',
      'submitJcl',
      'listSpools',
      'readSpool',
      'listJobs',
      'getJcl',
      'cancelJob',
      'holdJob',
      'releaseJob',
      'deleteJob',
      'submitJob',
      'submitUss',
    ]);
    return jobs;
  }

  private mapZowexJobToEntry(item: ZowexJobItem, jobId: string): JobEntry {
    return {
      id: sanitizeZowexString(item.id) ?? jobId,
      name: sanitizeZowexString(item.name) ?? '',
      owner: sanitizeZowexString(item.owner) ?? '',
      status: sanitizeZowexString(item.status) ?? '',
      type: sanitizeZowexString(item.type) ?? '',
      class: sanitizeZowexString(item.class) ?? '',
      retcode: sanitizeZowexString(item.retcode) ?? item.retcode,
      subsystem: sanitizeZowexString(item.subsystem) ?? item.subsystem,
      phase: item.phase ?? 0,
      phaseName: sanitizeZowexString(item.phaseName) ?? '',
      correlator: sanitizeZowexString(item.correlator) ?? item.correlator,
    };
  }

  async submitJob(
    systemId: SystemId,
    jcl: string,
    progress?: BackendProgressCallback
  ): Promise<SubmitJobResult> {
    return this.withNativeClient(
      systemId,
      undefined,
      async client => {
        progress?.(`Submitting job to ${systemId}`);
        const jobs = this.getJobs(client);
        const jclBase64 = Buffer.from(jcl, 'utf-8').toString('base64');
        const response = await jobs.submitJcl({
          jcl: jclBase64,
          localEncoding: LOCAL_ENCODING_UTF8,
        });
        const jobId = response.jobId ?? '';
        const jobName = response.jobName ?? '';
        if (!jobId) {
          throw new Error('Submit JCL did not return a job ID');
        }
        const result: SubmitJobResult = { jobId, jobName };
        const raw = (typeof response === 'object' && response !== null ? response : {}) as Record<
          string,
          unknown
        >;
        logZowexRpcResponse(log, 'submitJcl', raw, result, {
          matchesExpectation:
            typeof jobId === 'string' && typeof jobName === 'string' && jobId.length > 0,
        });
        return result;
      },
      progress
    );
  }

  async getJobStatus(
    systemId: SystemId,
    jobId: string,
    progress?: BackendProgressCallback
  ): Promise<JobStatusResult> {
    return this.withNativeClient(
      systemId,
      undefined,
      async client => {
        progress?.(`Getting status for job ${jobId}`);
        const jobs = this.getJobs(client);
        const jobIdUpper = jobId.toUpperCase();
        log.debug('getJobStatus calling ZNP getStatus', { jobId: jobIdUpper });
        const r = await jobs.getStatus({ jobId: jobIdUpper });
        const raw = (typeof r === 'object' && r !== null ? r : {}) as Record<string, unknown>;
        const result: JobStatusResult = {
          id: r.id ?? jobIdUpper,
          name: sanitizeZowexString(r.name) ?? r.name ?? '',
          owner: sanitizeZowexString(r.owner) ?? r.owner ?? '',
          status: sanitizeZowexString(r.status) ?? r.status ?? '',
          type: sanitizeZowexString(r.type) ?? r.type ?? '',
          class: sanitizeZowexString(r.class) ?? r.class ?? '',
          retcode: sanitizeZowexString(r.retcode) ?? r.retcode,
          subsystem: sanitizeZowexString(r.subsystem) ?? r.subsystem,
          phase: r.phase ?? 0,
          phaseName: sanitizeZowexString(r.phaseName) ?? r.phaseName ?? '',
          correlator: sanitizeZowexString(r.correlator) ?? r.correlator,
        };
        const expectedKeys = [
          'id',
          'name',
          'owner',
          'status',
          'type',
          'class',
          'retcode',
          'subsystem',
          'phase',
          'phaseName',
          'correlator',
        ];
        logZowexRpcResponse(log, 'getStatus', raw, result, {
          expectedKeys,
          matchesExpectation: typeof result.id === 'string' && typeof result.status === 'string',
        });
        return result;
      },
      progress
    );
  }

  async listJobFiles(
    systemId: SystemId,
    jobId: string,
    progress?: BackendProgressCallback
  ): Promise<JobFileEntry[]> {
    return this.withNativeClient(
      systemId,
      undefined,
      async client => {
        progress?.(`Listing job files for ${jobId}`);
        const jobs = this.getJobs(client);
        const jobIdUpper = jobId.toUpperCase();
        const response = await jobs.listSpools({ jobId: jobIdUpper });
        const items: ZowexSpoolItem[] = response.items ?? [];
        const result: JobFileEntry[] = [];
        for (const item of items) {
          const id = item.id ?? item.spoolId ?? 0;
          result.push({
            id: typeof id === 'number' ? id : parseInt(String(id), 10) || 0,
            ddname: sanitizeZowexString(item.ddname) ?? item.ddname,
            stepname: sanitizeZowexString(item.stepname) ?? item.stepname,
            dsname: sanitizeZowexString(item.dsname) ?? item.dsname,
            procstep: sanitizeZowexString(item.procstep) ?? item.procstep,
          });
        }
        log.debug('listJobFiles', { jobId: jobIdUpper, count: result.length });
        return result;
      },
      progress
    );
  }

  async readJobFile(
    systemId: SystemId,
    jobId: string,
    jobFileId: number,
    progress?: BackendProgressCallback,
    _encoding?: string
  ): Promise<ReadJobFileResult> {
    return this.withNativeClient(
      systemId,
      undefined,
      async client => {
        progress?.(`Reading job file ${jobFileId} for job ${jobId}`);
        const jobs = this.getJobs(client);
        const jobIdUpper = jobId.toUpperCase();
        const response = await jobs.readSpool({
          jobId: jobIdUpper,
          spoolId: jobFileId,
          localEncoding: LOCAL_ENCODING_UTF8,
        });
        let text = response.data ?? '';
        if (typeof text === 'string' && /^[A-Za-z0-9+/=]+$/.test(text.trim())) {
          try {
            text = Buffer.from(text, 'base64').toString('utf-8');
          } catch {
            // leave as-is if not valid base64
          }
        }
        return { text };
      },
      progress
    );
  }

  async listJobs(
    systemId: SystemId,
    options?: ListJobsOptions,
    progress?: BackendProgressCallback
  ): Promise<JobEntry[]> {
    return this.withNativeClient(
      systemId,
      undefined,
      async client => {
        progress?.(`Listing jobs on ${systemId}`);
        const jobs = this.getJobs(client);
        const response = await jobs.listJobs({
          owner: options?.owner,
          prefix: options?.prefix,
          status: options?.status,
          maxItems: options?.maxItems,
        });
        const items: ZowexJobItem[] = response.items ?? [];
        const result: JobEntry[] = [];
        for (const item of items) {
          const id = sanitizeZowexString(item.id) ?? '';
          result.push(this.mapZowexJobToEntry(item, id));
        }
        log.debug('listJobs', { systemId, count: result.length });
        return result;
      },
      progress
    );
  }

  async getJcl(
    systemId: SystemId,
    jobId: string,
    progress?: BackendProgressCallback
  ): Promise<string> {
    return this.withNativeClient(
      systemId,
      undefined,
      async client => {
        progress?.(`Getting JCL for job ${jobId}`);
        const jobs = this.getJobs(client);
        const jobIdUpper = jobId.toUpperCase();
        const response = await jobs.getJcl({ jobId: jobIdUpper });
        const jcl = response.jcl ?? response.data ?? '';
        return typeof jcl === 'string' ? jcl : '';
      },
      progress
    );
  }

  async cancelJob(
    systemId: SystemId,
    jobId: string,
    progress?: BackendProgressCallback
  ): Promise<void> {
    return this.withNativeClient(
      systemId,
      undefined,
      async client => {
        progress?.(`Cancelling job ${jobId}`);
        const jobs = this.getJobs(client);
        await jobs.cancelJob({ jobId: jobId.toUpperCase() });
      },
      progress
    );
  }

  async holdJob(
    systemId: SystemId,
    jobId: string,
    progress?: BackendProgressCallback
  ): Promise<void> {
    return this.withNativeClient(
      systemId,
      undefined,
      async client => {
        progress?.(`Holding job ${jobId}`);
        const jobs = this.getJobs(client);
        await jobs.holdJob({ jobId: jobId.toUpperCase() });
      },
      progress
    );
  }

  async releaseJob(
    systemId: SystemId,
    jobId: string,
    progress?: BackendProgressCallback
  ): Promise<void> {
    return this.withNativeClient(
      systemId,
      undefined,
      async client => {
        progress?.(`Releasing job ${jobId}`);
        const jobs = this.getJobs(client);
        await jobs.releaseJob({ jobId: jobId.toUpperCase() });
      },
      progress
    );
  }

  async deleteJob(
    systemId: SystemId,
    jobId: string,
    progress?: BackendProgressCallback
  ): Promise<void> {
    return this.withNativeClient(
      systemId,
      undefined,
      async client => {
        progress?.(`Deleting job ${jobId}`);
        const jobs = this.getJobs(client);
        await jobs.deleteJob({ jobId: jobId.toUpperCase() });
      },
      progress
    );
  }

  async submitJobFromDataset(
    systemId: SystemId,
    dsn: string,
    progress?: BackendProgressCallback
  ): Promise<SubmitJobResult> {
    return this.withNativeClient(
      systemId,
      undefined,
      async client => {
        progress?.(`Submitting job from data set ${dsn}`);
        const jobs = this.getJobs(client);
        const dsnUpper = dsn.toUpperCase();
        const response = await jobs.submitJob({ dsname: dsnUpper });
        const jobId = response.jobId ?? '';
        const jobName = response.jobName ?? '';
        if (!jobId) {
          throw new Error('Submit job from data set did not return a job ID');
        }
        return { jobId, jobName };
      },
      progress
    );
  }

  async submitJobFromUss(
    systemId: SystemId,
    path: string,
    progress?: BackendProgressCallback
  ): Promise<SubmitJobResult> {
    return this.withNativeClient(
      systemId,
      undefined,
      async client => {
        progress?.(`Submitting job from USS ${path}`);
        const jobs = this.getJobs(client);
        const response = await jobs.submitUss({ fspath: path });
        const jobId = response.jobId ?? '';
        const jobName = response.jobName ?? '';
        if (!jobId) {
          throw new Error('Submit job from USS did not return a job ID');
        }
        return { jobId, jobName };
      },
      progress
    );
  }
}
