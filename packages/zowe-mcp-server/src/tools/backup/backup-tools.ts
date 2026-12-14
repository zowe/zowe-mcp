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
 * Backup, restore, and cross-system transfer tools.
 *
 * The z/OS server runs a DFSMSdss batch job and makes a pax archive of the resources.
 * The archive goes to a local file (backup and restore), or from one system to another
 * system as a stream (copy and move).
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ResourceEffect } from '../../capability-level.js';
import type { Logger } from '../../log.js';
import type { BackendProgressCallback, BackupJobOptions } from '../../zos/backend.js';
import type { JobCardStore } from '../../zos/job-cards.js';
import { buildScopePrefixesForSystem } from '../../zos/response-cache.js';
import { resolveSystemForTool } from '../../zos/session.js';
import { resolveUssPath } from '../../zos/uss-path.js';
import { applyJobCardTemplate, connectionSpecFor } from '../jobs/jobs-tools.js';
import {
  resolveLocalPathForTool,
  type LocalFileToolDeps,
} from '../local-files/local-file-tools.js';
import { createToolProgress } from '../progress.js';
import { SYSTEM_PARAM_DESCRIPTION, wrapResponse, type ResponseContext } from '../response.js';
import { ensureContext, errorResult } from '../tool-utils.js';
import {
  backupToFileOutputSchema,
  restoreFromBackupFileOutputSchema,
  transferResourcesOutputSchema,
} from './backup-output-schemas.js';

export interface BackupToolDeps extends LocalFileToolDeps {
  /** Job cards per connection. A stored job card is the default JOB statement of the DFSMSdss job. */
  jobCardStore?: JobCardStore;
  /** Maps a system and a user to the connection spec key of the job card store. */
  resolveJobCardConnectionSpec?: (systemId: string, userId: string) => string;
}

const DSN_MAX_LEN = 44;
/** One qualifier of a data set name. */
const DSN_QUALIFIER = /^[A-Z$#@][A-Z0-9$#@-]{0,7}$/;
/** One qualifier of a DFSMSdss data set filter: `**`, or a qualifier with `*` and `%`. */
const FILTER_QUALIFIER = /^(\*\*|[A-Z0-9$#@*%-]{1,8})$/;

/** Returns true for a data set filter (a name with `*` or `%`). */
function isFilter(name: string): boolean {
  return /[*%]/.test(name);
}

/**
 * Removes quotes, makes the name uppercase, and checks it.
 * The first qualifier of a filter must be a full qualifier, so that a filter cannot select all catalogs.
 */
function resolveDsnOrFilter(input: string): string | undefined {
  const dsn = input.replace(/^'(.*)'$/, '$1').toUpperCase();
  const qualifiers = dsn.split('.');
  const valid =
    dsn.length <= DSN_MAX_LEN &&
    DSN_QUALIFIER.test(qualifiers[0]) &&
    qualifiers
      .slice(1)
      .every(q => (isFilter(q) ? FILTER_QUALIFIER.test(q) : DSN_QUALIFIER.test(q)));
  return valid ? dsn : undefined;
}

/** Normalizes an absolute USS path. Rejects the root directory and a path with `..`. */
function checkUssPath(ussPath: string, input: string): string {
  if (!ussPath.startsWith('/')) {
    throw new Error(`USS path '${input}' is not absolute. Give an absolute path.`);
  }
  if (ussPath.split('/').includes('..')) {
    throw new Error(`USS path '${input}' is not valid. Give a path with no '..' part.`);
  }
  const normalized = ussPath.replace(/\/+/g, '/').replace(/(.)\/$/, '$1');
  if (normalized === '/') {
    throw new Error('The root directory is not a valid resource.');
  }
  return normalized;
}

const RESOURCES_DESCRIPTION =
  'Resources to process. Each item is a fully qualified data set name (sequential, PDS, PDS/E, or VSAM cluster), ' +
  'a DFSMSdss data set filter with * or % (USER.TEST.**), or a USS file or directory path.';

const RENAME_DESCRIPTION =
  'New names for the restored resources. Each item is OLD=NEW. ' +
  'For data sets, OLD and NEW are data set names or DFSMSdss filters (USER.VSAM.KSDS=USER.VSAM.KSDS2). ' +
  'For a VSAM cluster, add one rule for the cluster and one rule for each component (USER.VSAM.KSDS.**=USER.VSAM.KSDS2.**) ' +
  'when the components must have new names. ' +
  'For USS, OLD and NEW are absolute paths, and the rule also applies to the paths below OLD.';

const REPLACE_DESCRIPTION =
  'Replace resources that already exist on the target system (default false). ' +
  'When false, the restore stops at the first resource that exists.';

const CATALOG_DESCRIPTION =
  'Catalog for the restored data sets. Omit it to use the standard order of search of the system.';

const JOB_CARD_DESCRIPTION =
  'JOB statement for the DFSMSdss batch job. Omit it to use the job card that is configured for the connection, ' +
  'or the default JOB statement of the z/OS server.';

const SPACE_DESCRIPTION =
  'space, in cylinders, of the work data sets for each data set resource (default 20). Increase it for a large data set.';

/** Returns the message of an error of unknown type. */
function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Resolves the resources of a tool call.
 * A resource with a slash is a USS path. All other resources are data set names or data set filters.
 *
 * @param ussCwd - USS working directory, for relative paths.
 * @param ussHome - USS home directory, for paths that start with `~`.
 */
export function resolveBackupResources(
  resources: string[],
  ussCwd: string | undefined,
  ussHome?: string
): string[] {
  const resolved: string[] = [];
  for (const raw of resources) {
    let item = raw.trim();
    if (item === '') continue;
    if (item === '~' || item.startsWith('~/')) {
      if (!ussHome) {
        throw new Error(`The home directory is not known for '${raw}'. Give an absolute path.`);
      }
      item = ussHome.replace(/\/+$/, '') + item.slice(1);
    }
    if (item.includes('/')) {
      resolved.push(checkUssPath(resolveUssPath(item, ussCwd), raw));
      continue;
    }
    const dsn = resolveDsnOrFilter(item);
    if (!dsn) {
      throw new Error(
        `'${raw}' is not a valid data set name, data set filter, or USS path. ` +
          'The first qualifier of a data set filter must be a full qualifier.'
      );
    }
    resolved.push(dsn);
  }
  if (resolved.length === 0) {
    throw new Error('Give at least one resource.');
  }
  return [...new Set(resolved)];
}

/** Resolves OLD=NEW rename rules. Data set names become uppercase. USS paths stay as they are. */
export function resolveRenameRules(rename: string[] | undefined): string[] | undefined {
  if (!rename || rename.length === 0) return undefined;
  return rename.map(raw => {
    const rule = raw.trim();
    const eq = rule.indexOf('=');
    if (eq <= 0 || eq === rule.length - 1) {
      throw new Error(`Rename rule '${raw}' is not valid. Use the format OLD=NEW.`);
    }
    const oldName = rule.slice(0, eq).trim();
    const newName = rule.slice(eq + 1).trim();
    if (oldName.startsWith('/')) {
      if (!newName.startsWith('/')) {
        throw new Error(`Rename rule '${raw}' is not valid. The new USS path must be absolute.`);
      }
      return `${checkUssPath(oldName, raw)}=${checkUssPath(newName, raw)}`;
    }
    const oldDsn = resolveDsnOrFilter(oldName);
    const newDsn = resolveDsnOrFilter(newName);
    if (!oldDsn || !newDsn) {
      throw new Error(
        `Rename rule '${raw}' is not valid. '${oldDsn ? newName : oldName}' is not a data set name or a data set filter.`
      );
    }
    return `${oldDsn}=${newDsn}`;
  });
}

export function registerBackupTools(
  server: McpServer,
  deps: BackupToolDeps,
  logger: Logger
): void {
  const log = logger.child('backup');

  interface SystemCtx {
    systemId: string;
    userId: string | undefined;
    ussCwd: string | undefined;
    ussHome: string | undefined;
  }

  /** Resolves a system, its user, and its USS working directory. */
  async function resolveSystemCtx(system: string | undefined): Promise<SystemCtx> {
    const { systemId, userId: resolvedUserId } = resolveSystemForTool(
      deps.systemRegistry,
      deps.sessionState,
      system
    );
    await ensureContext(deps, systemId, resolvedUserId);
    const sessionCtx = deps.sessionState.getContext(systemId);
    // A context exists for each host. When the caller gives user@host, that user wins over the user of the context.
    const explicitUser = system?.includes('@') ? resolvedUserId : undefined;
    const sameUser = !explicitUser || explicitUser === sessionCtx?.userId;
    return {
      systemId,
      userId: explicitUser ?? sessionCtx?.userId ?? resolvedUserId,
      ussCwd: sameUser ? (sessionCtx?.ussCwd ?? sessionCtx?.ussHome) : undefined,
      ussHome: sameUser ? sessionCtx?.ussHome : undefined,
    };
  }

  /**
   * Returns the job options for one system.
   * The order of the job card is: the tool argument, the job card of the connection, the default of the z/OS server.
   */
  function jobOptionsFor(
    ctx: SystemCtx,
    jobCard: string | undefined,
    volume: string | undefined
  ): BackupJobOptions {
    const options: BackupJobOptions = {};
    const trimmedVolume = volume?.trim().toUpperCase();
    if (trimmedVolume) options.volume = trimmedVolume;
    const explicit = jobCard?.trim();
    if (explicit) {
      options.jobCard = explicit;
      return options;
    }
    const userId = ctx.userId ?? '';
    const connectionSpec =
      deps.resolveJobCardConnectionSpec?.(ctx.systemId, userId) ??
      connectionSpecFor(ctx.systemId, userId);
    const template = deps.jobCardStore?.get(connectionSpec)?.trim();
    if (template) {
      options.jobCard = applyJobCardTemplate(template, { userId });
    }
    return options;
  }

  /**
   * Removes all cached responses of a system after a restore or a delete.
   * A restore can replace data sets whose names are not known here (a filter, or the content of an archive).
   */
  function invalidateCache(systemId: string): void {
    for (const prefix of buildScopePrefixesForSystem(systemId)) {
      deps.responseCache?.invalidateScopePrefix(prefix);
    }
  }

  function progressCallback(
    extra: { _meta?: { progressToken?: string | number } },
    progress: { step: (msg: string) => Promise<void> }
  ): BackendProgressCallback | undefined {
    return extra._meta?.progressToken ? (msg: string) => void progress.step(msg) : undefined;
  }

  // -------------------------------------------------------------------------
  // backupToFile
  // -------------------------------------------------------------------------
  server.registerTool(
    'backupToFile',
    {
      description:
        'Back up data sets (VSAM clusters included) and USS files or directories from z/OS to one local archive file under the workspace. ' +
        'The z/OS server runs a DFSMSdss batch job, so the archive keeps the data set attributes and the VSAM definition. ' +
        'Use restoreFromBackupFile to restore the archive on the same system or on a different system. ' +
        'Use copyResourcesBetweenSystems when no local copy is necessary. ' +
        'This tool is not related to HSM: restoreDataset recalls a migrated data set.',
      _meta: { resourceEffectLevel: ResourceEffect.EXECUTE },
      outputSchema: backupToFileOutputSchema,
      inputSchema: {
        resources: z.array(z.string()).min(1).describe(RESOURCES_DESCRIPTION),
        localPath: z
          .string()
          .describe(
            'Destination archive path (for example backups/vsam.pax): absolute, or relative to the first workspace root. ' +
              'Parent directories are created automatically if missing.'
          ),
        system: z.string().optional().describe(SYSTEM_PARAM_DESCRIPTION),
        overwrite: z
          .boolean()
          .optional()
          .describe('Allow overwriting an existing local file (default false).'),
        volume: z
          .string()
          .optional()
          .describe(
            'Volume serial for the work data sets. Omit it to let the system select the volume.'
          ),
        jobCard: z.string().optional().describe(JOB_CARD_DESCRIPTION),
        primarySpace: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(`Primary ${SPACE_DESCRIPTION}`),
        secondarySpace: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(`Secondary ${SPACE_DESCRIPTION}`),
      },
    },
    async (
      { resources, localPath, system, overwrite, volume, jobCard, primarySpace, secondarySpace },
      extra
    ) => {
      const progress = createToolProgress(extra, `Back up resources to ${localPath}`);
      await progress.start();
      try {
        const localResolved = await resolveLocalPathForTool(deps, localPath);
        const ctx = await resolveSystemCtx(system);
        const resolvedResources = resolveBackupResources(resources, ctx.ussCwd, ctx.ussHome);
        log.info('backupToFile called', { system: ctx.systemId, resources: resolvedResources });

        let exists = true;
        try {
          await fs.access(localResolved.absolutePath);
        } catch {
          exists = false;
        }
        if (exists && !overwrite) {
          await progress.complete('File exists');
          return errorResult(
            'Local file already exists. Pass overwrite: true to replace it, or choose a different localPath.'
          );
        }
        await fs.mkdir(path.dirname(localResolved.absolutePath), { recursive: true });
        // The backend writes to a new file. Move the archive into place only after the backup completes,
        // so that a failed backup does not remove an archive that exists.
        const partialPath = `${localResolved.absolutePath}.partial-${process.pid}-${Date.now()}`;
        let result;
        try {
          result = await deps.backend.backupToFile(
            ctx.systemId,
            resolvedResources,
            partialPath,
            {
              ...jobOptionsFor(ctx, jobCard, volume),
              ...(primarySpace !== undefined ? { primarySpace } : {}),
              ...(secondarySpace !== undefined ? { secondarySpace } : {}),
            },
            ctx.userId,
            progressCallback(extra, progress)
          );
          if (overwrite) {
            await fs.rename(partialPath, localResolved.absolutePath);
          } else {
            // A link fails if a file appeared at the path while the backup ran
            await fs.link(partialPath, localResolved.absolutePath);
            await fs.rm(partialPath, { force: true });
          }
        } catch (err) {
          await fs.rm(partialPath, { force: true });
          throw err;
        }

        const responseCtx: ResponseContext = {
          system: ctx.systemId,
          resolvedLocalPath: localResolved.absolutePath,
          rootUri: localResolved.rootUri,
          rootsSource: localResolved.source,
        };
        await progress.complete(`Backed up ${result.resourceCount} resource(s)`);
        return wrapResponse(responseCtx, undefined, {
          resources: resolvedResources,
          resourceCount: result.resourceCount,
          bytesWritten: result.bytesWritten,
        });
      } catch (err) {
        const message = messageOf(err);
        await progress.complete(message);
        return errorResult(message);
      }
    }
  );

  // -------------------------------------------------------------------------
  // restoreFromBackupFile
  // -------------------------------------------------------------------------
  server.registerTool(
    'restoreFromBackupFile',
    {
      description:
        'Restore the data sets (VSAM clusters included) and USS files or directories of a local archive file to z/OS. ' +
        'The archive must come from backupToFile. The target system can be different from the system of the backup. ' +
        'Resources keep their original names unless rename gives new names. ' +
        'Restore only an archive from a source that you trust. ' +
        'This tool is not related to HSM: restoreDataset recalls a migrated data set.',
      _meta: { resourceEffectLevel: ResourceEffect.EXECUTE },
      outputSchema: restoreFromBackupFileOutputSchema,
      inputSchema: {
        localPath: z
          .string()
          .describe(
            'Archive file path: absolute, or relative to the first workspace root when using roots/fallback.'
          ),
        system: z.string().optional().describe(SYSTEM_PARAM_DESCRIPTION),
        rename: z.array(z.string()).optional().describe(RENAME_DESCRIPTION),
        replace: z.boolean().optional().describe(REPLACE_DESCRIPTION),
        catalog: z.string().optional().describe(CATALOG_DESCRIPTION),
        volume: z
          .string()
          .optional()
          .describe(
            'Volume serial for the restored data sets and the work data sets. Omit it to let the system select the volume.'
          ),
        jobCard: z.string().optional().describe(JOB_CARD_DESCRIPTION),
      },
    },
    async ({ localPath, system, rename, replace, catalog, volume, jobCard }, extra) => {
      const progress = createToolProgress(extra, `Restore resources from ${localPath}`);
      await progress.start();
      try {
        const localResolved = await resolveLocalPathForTool(deps, localPath);
        const stat = await fs.stat(localResolved.absolutePath).catch(() => undefined);
        if (!stat?.isFile()) {
          await progress.complete('File not found');
          return errorResult(`Local archive file not found: ${localResolved.absolutePath}`);
        }
        const ctx = await resolveSystemCtx(system);
        const renameRules = resolveRenameRules(rename);
        const trimmedCatalog = catalog?.trim().toUpperCase();
        log.info('restoreFromBackupFile called', {
          system: ctx.systemId,
          rename: renameRules,
          replace,
        });

        const result = await deps.backend
          .restoreFromFile(
            ctx.systemId,
            localResolved.absolutePath,
            {
              ...jobOptionsFor(ctx, jobCard, volume),
              ...(replace ? { replace: true } : {}),
              ...(trimmedCatalog ? { catalog: trimmedCatalog } : {}),
              ...(renameRules ? { rename: renameRules } : {}),
            },
            ctx.userId,
            progressCallback(extra, progress)
          )
          // A restore that fails can leave a part of the resources restored
          .finally(() => invalidateCache(ctx.systemId));

        const responseCtx: ResponseContext = {
          system: ctx.systemId,
          resolvedLocalPath: localResolved.absolutePath,
          rootUri: localResolved.rootUri,
          rootsSource: localResolved.source,
        };
        await progress.complete(`Restored ${result.resourceCount} resource(s)`);
        return wrapResponse(responseCtx, undefined, {
          resourceCount: result.resourceCount,
          bytesRead: result.bytesRead,
          ...(renameRules ? { rename: renameRules } : {}),
        });
      } catch (err) {
        const message = messageOf(err);
        await progress.complete(message);
        return errorResult(message);
      }
    }
  );

  // -------------------------------------------------------------------------
  // copyResourcesBetweenSystems / moveResourcesBetweenSystems
  // -------------------------------------------------------------------------
  const transferInputSchema = {
    resources: z.array(z.string()).min(1).describe(RESOURCES_DESCRIPTION),
    targetSystem: z
      .string()
      .describe(
        'z/OS system that receives the resources (a host, or user@host when several connections exist). ' +
          'It can be the source system when rename gives new names.'
      ),
    sourceSystem: z
      .string()
      .optional()
      .describe(
        'z/OS system that has the resources (a host, or user@host when several connections exist). ' +
          'Omit it to use the active/default connection.'
      ),
    rename: z.array(z.string()).optional().describe(RENAME_DESCRIPTION),
    replace: z.boolean().optional().describe(REPLACE_DESCRIPTION),
    catalog: z.string().optional().describe(CATALOG_DESCRIPTION),
    targetVolume: z
      .string()
      .optional()
      .describe(
        'Volume serial on the target system for the restored data sets. Omit it to let the system select the volume.'
      ),
    sourceVolume: z
      .string()
      .optional()
      .describe(
        'Volume serial on the source system for the work data sets. Omit it to let the system select the volume.'
      ),
    jobCard: z
      .string()
      .optional()
      .describe(`${JOB_CARD_DESCRIPTION} The value applies to the two systems.`),
    primarySpace: z.number().int().positive().optional().describe(`Primary ${SPACE_DESCRIPTION}`),
    secondarySpace: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(`Secondary ${SPACE_DESCRIPTION}`),
  };

  interface TransferArgs {
    resources: string[];
    targetSystem: string;
    sourceSystem?: string;
    rename?: string[];
    replace?: boolean;
    catalog?: string;
    targetVolume?: string;
    sourceVolume?: string;
    jobCard?: string;
    primarySpace?: number;
    secondarySpace?: number;
  }

  async function transfer(
    args: TransferArgs,
    move: boolean,
    extra: Parameters<typeof createToolProgress>[0]
  ) {
    const verb = move ? 'Move' : 'Copy';
    const progress = createToolProgress(
      extra,
      `${verb} ${args.resources.length} resource(s) to ${args.targetSystem}`
    );
    await progress.start();
    try {
      const source = await resolveSystemCtx(args.sourceSystem);
      const target = await resolveSystemCtx(args.targetSystem);
      const resources = resolveBackupResources(args.resources, source.ussCwd, source.ussHome);
      const renameRules = resolveRenameRules(args.rename);
      if (move && resources.some(resource => !resource.startsWith('/') && isFilter(resource))) {
        await progress.complete('Filter not allowed');
        return errorResult(
          'A move needs full names, because the server deletes each named resource from the source system. ' +
            'Use listDatasets to get the names, or use copyResourcesBetweenSystems with the filter.'
        );
      }
      const sameSystem = source.systemId === target.systemId && source.userId === target.userId;
      if (sameSystem && !renameRules) {
        await progress.complete('Same system');
        return errorResult(
          'The source system and the target system are the same. Give rename rules to copy the resources to new names.'
        );
      }
      if (sameSystem && move) {
        await progress.complete('Same system');
        return errorResult(
          'A move on one system is a rename. Use renameDataset, or copy the resources with rename rules.'
        );
      }
      const trimmedCatalog = args.catalog?.trim().toUpperCase();
      log.info(`${verb.toLowerCase()}ResourcesBetweenSystems called`, {
        source: source.systemId,
        target: target.systemId,
        resources,
        rename: renameRules,
      });

      const result = await deps.backend
        .transferResources(
          source.systemId,
          target.systemId,
          resources,
          {
            backup: {
              ...jobOptionsFor(source, args.jobCard, args.sourceVolume),
              ...(args.primarySpace !== undefined ? { primarySpace: args.primarySpace } : {}),
              ...(args.secondarySpace !== undefined
                ? { secondarySpace: args.secondarySpace }
                : {}),
            },
            restore: {
              ...jobOptionsFor(target, args.jobCard, args.targetVolume),
              ...(args.replace ? { replace: true } : {}),
              ...(trimmedCatalog ? { catalog: trimmedCatalog } : {}),
              ...(renameRules ? { rename: renameRules } : {}),
            },
            deleteSource: move,
            sourceUserId: source.userId,
            targetUserId: target.userId,
          },
          extra._meta?.progressToken ? (msg: string) => void progress.step(msg) : undefined
        )
        // A transfer that fails can leave a part of the resources restored or deleted
        .finally(() => {
          invalidateCache(target.systemId);
          if (move) invalidateCache(source.systemId);
        });
      const messages: string[] = [];
      if (result.deleteErrors.length > 0) {
        messages.push(
          `${result.deleteErrors.length} resource(s) are on the target system but were not deleted from the source system. ` +
            'Delete them from the source system to complete the move.'
        );
      }
      await progress.complete(
        `${move ? 'Moved' : 'Copied'} ${result.resourceCount} resource(s) to ${target.systemId}`
      );
      return wrapResponse(
        { system: source.systemId },
        undefined,
        {
          sourceSystem: source.systemId,
          targetSystem: target.systemId,
          resources,
          resourceCount: result.resourceCount,
          ...(renameRules ? { rename: renameRules } : {}),
          ...(move ? { deleted: result.deleted } : {}),
          ...(result.deleteErrors.length > 0 ? { deleteErrors: result.deleteErrors } : {}),
        },
        messages
      );
    } catch (err) {
      const message = messageOf(err);
      await progress.complete(message);
      return errorResult(message);
    }
  }

  server.registerTool(
    'copyResourcesBetweenSystems',
    {
      description:
        'Copy data sets (VSAM clusters included) and USS files or directories from one z/OS system (LPAR) to a different z/OS system. ' +
        'The source system runs a DFSMSdss backup job, the archive goes to the target system as a stream with no local file, ' +
        'and the target system runs a DFSMSdss restore job. ' +
        'Resources keep their original names unless rename gives new names. ' +
        'With rename, the target system can be the source system, which copies a VSAM cluster to a new name. ' +
        'Use copyDataset for a copy of a sequential or partitioned data set on one system.',
      _meta: { resourceEffectLevel: ResourceEffect.EXECUTE },
      outputSchema: transferResourcesOutputSchema,
      inputSchema: transferInputSchema,
    },
    async (args, extra) => transfer(args, false, extra)
  );

  server.registerTool(
    'moveResourcesBetweenSystems',
    {
      description:
        'Move data sets (VSAM clusters included) and USS files or directories from one z/OS system (LPAR) to a different z/OS system. ' +
        'The tool copies the resources as copyResourcesBetweenSystems does. ' +
        'After the restore of all resources completes, the tool deletes the resources from the source system. ' +
        'Each resource must be a full name: a data set filter is not allowed. ' +
        'Do not use this tool when the two connections reach the same catalog or the same file system: the delete would then remove the restored resource.',
      _meta: { resourceEffectLevel: ResourceEffect.EXECUTE },
      outputSchema: transferResourcesOutputSchema,
      inputSchema: transferInputSchema,
    },
    async (args, extra) => transfer(args, true, extra)
  );

  log.info(
    'Backup tools registered: backupToFile, restoreFromBackupFile, copyResourcesBetweenSystems, moveResourcesBetweenSystems'
  );
}
