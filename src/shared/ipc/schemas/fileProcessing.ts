import * as z from 'zod'

import { FILE_PROCESSOR_FEATURES, FILE_PROCESSOR_IDS } from '@shared/data/preference/preferenceTypes'
import { FileHandleSchema } from '@shared/data/types/file'
import {
  FileProcessingOutputTargetSchema,
  FileProcessingTaskIdSchema,
  FileProcessingTaskSchema,
  ListAvailableFileProcessorsResultSchema
} from '@shared/data/types/fileProcessing'

import { defineRoute } from '../define'

/**
 * File-processing IPC schemas — caller-facing runtime operations that delegate to
 * the stateful FileProcessingService in main.
 *
 * Only a Request block: these are zod *values* (renderer→main, untrusted → always
 * parsed). The file-processing domain pushes nothing main→renderer — a task's state
 * reaches the renderer via the shared Cache (`file_processing.task.*`, cross-window-synced
 * by CacheService; `get_task` reads a task whose entry has expired), not IPC events — so
 * there is no Event block (unlike window.ts/selection.ts).
 *
 * Inputs reuse the canonical file zod schemas. `FileHandleSchema.path` is
 * `AbsoluteFilePathSchema`, so the schema infers the branded `FileHandle` directly —
 * the parsed `start_task` input's `file` is already a `FileHandle`, needing no cast.
 */

const startTaskInputSchema = z
  .object({
    feature: z.enum(FILE_PROCESSOR_FEATURES),
    file: FileHandleSchema,
    output: FileProcessingOutputTargetSchema.optional(),
    context: z
      .object({
        dataId: z.string().trim().min(1).optional()
      })
      .strict()
      .optional(),
    processorId: z.enum(FILE_PROCESSOR_IDS).optional()
  })
  .strict()

const capabilityFieldSchema = z.enum(['apiHost', 'modelId', 'formulaLevel', 'mergeCrossPageForms'])

/** One field edit against the current processor override; the file-processing domain resolves its meaning. */
const fileProcessorOptionEditSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('apiKeys'), apiKeys: z.array(z.string()) }).strict(),
  z.object({ type: z.literal('langs'), langs: z.array(z.string()) }).strict(),
  z
    .object({
      type: z.literal('capability'),
      feature: z.enum(FILE_PROCESSOR_FEATURES),
      field: capabilityFieldSchema,
      value: z.union([z.string(), z.number(), z.boolean()])
    })
    .strict(),
  z
    .object({
      type: z.literal('clearCapabilityField'),
      feature: z.enum(FILE_PROCESSOR_FEATURES),
      field: capabilityFieldSchema
    })
    .strict()
])

const processorCapabilityOverrideSchema = z.object({
  apiHost: z.string().optional(),
  modelId: z.string().optional(),
  formulaLevel: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
  mergeCrossPageForms: z.boolean().optional()
})

const processorOverrideSchema = z.object({
  apiKeys: z.array(z.string()).optional(),
  capabilities: z
    .object({
      document_to_markdown: processorCapabilityOverrideSchema.optional(),
      image_to_text: processorCapabilityOverrideSchema.optional()
    })
    .optional(),
  options: z.object({ langs: z.array(z.string()).optional() }).optional()
})

/**
 * The masked override map main committed. The edit reply carries it so the caller can apply the
 * stored value to its own cache instead of relying on the separate preference broadcast arriving
 * first — the two travel on different channels, so their order is not guaranteed.
 */
export const fileProcessorOverridesSchema = z.partialRecord(z.enum(FILE_PROCESSOR_IDS), processorOverrideSchema)

// ── Request: renderer→main calls (zod values, always parsed) ──
export const fileProcessingRequestSchemas = {
  'file_processing.start_task': defineRoute({ input: startTaskInputSchema, output: FileProcessingTaskSchema }),
  /** Null when no such task exists. */
  'file_processing.get_task': defineRoute({
    input: z.object({ taskId: FileProcessingTaskIdSchema }).strict(),
    output: FileProcessingTaskSchema.nullable()
  }),
  'file_processing.list_available_processors': defineRoute({
    input: z.void(),
    output: ListAvailableFileProcessorsResultSchema
  }),
  /**
   * Is the configured Open MinerU host answering? A probe that cannot reach the
   * host is an answer, not a failure, so it resolves false rather than rejecting.
   */
  /**
   * Apply one field edit to a processor override. The file-processing domain owns the edit's
   * meaning (including preset inheritance); the preference store only persists the result.
   */
  'file_processing.edit_processor_option': defineRoute({
    input: z.object({ processorId: z.enum(FILE_PROCESSOR_IDS), edit: fileProcessorOptionEditSchema }).strict(),
    output: fileProcessorOverridesSchema
  }),
  'file_processing.open_mineru.check_connectivity': defineRoute({
    input: z.void(),
    output: z.boolean()
  })
}
