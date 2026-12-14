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
 * Zod output schemas for the backup, restore, and cross-system transfer tools.
 */

import { z } from 'zod';
import { baseContextSchema } from '../datasets/dataset-output-schemas.js';

const backupFileContextSchema = baseContextSchema
  .extend({
    resolvedLocalPath: z.string().describe('Absolute local filesystem path of the archive.'),
    rootUri: z.string().describe('file:// URI of the workspace root that contained the path.'),
    rootsSource: z
      .enum(['mcp', 'fallback'])
      .describe('Whether paths came from MCP roots/list or env/CLI fallback.'),
  })
  .describe('Context for backup archive tools.');

export const backupToFileOutputSchema = z.object({
  _context: backupFileContextSchema,
  data: z.object({
    resources: z
      .array(z.string())
      .describe('Resolved data set names, data set filters, and USS paths that were backed up.'),
    resourceCount: z.number().int().describe('Number of resources in the archive.'),
    bytesWritten: z.number().describe('Size of the local archive in bytes.'),
  }),
});

export const restoreFromBackupFileOutputSchema = z.object({
  _context: backupFileContextSchema,
  data: z.object({
    resourceCount: z.number().int().describe('Number of resources that were restored.'),
    bytesRead: z.number().describe('Size of the local archive in bytes.'),
    rename: z.array(z.string()).optional().describe('Resolved OLD=NEW rename rules.'),
  }),
});

export const transferResourcesOutputSchema = z.object({
  _context: baseContextSchema,
  data: z.object({
    sourceSystem: z.string().describe('z/OS system that had the resources.'),
    targetSystem: z.string().describe('z/OS system that received the resources.'),
    resources: z
      .array(z.string())
      .describe('Resolved data set names, data set filters, and USS paths that were transferred.'),
    resourceCount: z
      .number()
      .int()
      .describe('Number of resources that were restored on the target system.'),
    rename: z.array(z.string()).optional().describe('Resolved OLD=NEW rename rules.'),
    deleted: z
      .array(z.string())
      .optional()
      .describe('Resources that were deleted from the source system (move only).'),
    deleteErrors: z
      .array(z.object({ resource: z.string(), message: z.string() }))
      .optional()
      .describe(
        'Resources that were copied but could not be deleted from the source system (move only).'
      ),
  }),
  messages: z.array(z.string()).optional(),
});
