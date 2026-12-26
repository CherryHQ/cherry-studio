import * as z from 'zod'

import {
  CleanupPolicySchema,
  ContentHashSchema,
  DanglingStateSchema,
  FileEntryIdSchema,
  FileEntrySchema,
  FileHandleSchema,
  FilePathHandleSchema,
  SafeNameSchema
} from '@shared/data/types/file'
import {
  AbsoluteFilePathSchema,
  Base64StringSchema,
  FileStatSchema,
  FileVersionSchema,
  PhysicalFileMetadataSchema,
  SafeExtSchema,
  UrlStringSchema
} from '@shared/types/file'
import { type CreateTreeIpcResult, DirectoryTreeOptionsSchema, type TreeMutationPushPayload } from '@shared/utils/file'

import { defineRoute } from '../define'
import { FILE_IPC_MAX_BATCH_BYTES_TOTAL, FILE_IPC_MAX_BYTES_PER_ENTRY } from '../limits'
import { uint8ArraySchema } from './common'
import { fileEditRequestSchemas } from './fileEdit'

/** Maximum entry ids accepted by one file batch IPC call. */
export const FILE_IPC_MAX_BATCH_IDS = 500
/** Maximum items accepted by one internal-entry batch-create IPC call. */
export const FILE_IPC_MAX_BATCH_CREATE_ITEMS = 100
/** Maximum bytes returned by one range-read IPC call. */
export const FILE_IPC_MAX_READ_CHUNK_BYTES = 4 * 1024 * 1024
/** Maximum bytes accepted by one file.save_stream.write IPC call. */
export const FILE_IPC_MAX_SAVE_CHUNK_BYTES = 4 * 1024 * 1024

/**
 * Decoded byte size of a `data:<mime>;base64,…` URL, consistent with the
 * decoder: strips the `data:…;base64,` prefix and subtracts base64 padding
 * (`=` / `==`) instead of counting it as payload. Used by both the per-entry
 * base64 guard and the batch-total estimate so a 50 MiB + 1 byte image is
 * rejected in both places and an exactly-100 MiB mix (50 MiB base64 + 50 MiB
 * bytes) is accepted.
 */
export function decodedBase64DataUrlBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(',')
  const payload = comma === -1 ? dataUrl : dataUrl.slice(comma + 1)
  let padding = 0
  if (payload.endsWith('==')) padding = 2
  else if (payload.endsWith('=')) padding = 1
  return Math.floor((payload.length * 3) / 4) - padding
}

/**
 * Single binary payload guard — mirrors the `entityImage.ts`
 * `ImageBytesSchema` refinement pattern. Runs main-side after deserialization,
 * so it is defense-in-depth; renderer callers pre-check sizes before sending.
 */
const ipcBytesSchema = uint8ArraySchema.refine(
  (data) => data.byteLength <= FILE_IPC_MAX_BYTES_PER_ENTRY,
  'bytes exceed max size'
)

const fileEntryIdsInputSchema = z.strictObject({
  ids: z.array(FileEntryIdSchema).max(FILE_IPC_MAX_BATCH_IDS)
})

const batchGetMetadataInputSchema = z.strictObject({
  items: z.array(z.strictObject({ key: z.string().min(1), handle: FileHandleSchema })).max(FILE_IPC_MAX_BATCH_IDS)
})

const batchStatInputSchema = z.strictObject({
  paths: z.array(AbsoluteFilePathSchema).max(FILE_IPC_MAX_BATCH_IDS)
})

const batchMutationResultSchema = z.strictObject({
  succeeded: z.array(FileEntryIdSchema),
  failed: z.array(z.strictObject({ id: FileEntryIdSchema, error: z.string() }))
})

const batchCreateResultSchema = z.strictObject({
  succeeded: z.array(z.strictObject({ id: FileEntryIdSchema, sourceRef: z.string() })),
  failed: z.array(z.strictObject({ sourceRef: z.string(), error: z.string() }))
})

const fullBinaryReadOptionsSchema = z.strictObject({ mode: z.literal('full'), encoding: z.literal('binary') })

// Explicit `never` keys reject `withContentHash` in the derived type too — union
// assignability would otherwise let the key slip in via the hashed branch.
const binaryReadOptionsSchema = z.discriminatedUnion('mode', [
  fullBinaryReadOptionsSchema.extend({ withContentHash: z.never().optional() }),
  z.strictObject({
    mode: z.literal('range'),
    offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    length: z.number().int().positive().max(FILE_IPC_MAX_READ_CHUNK_BYTES),
    withContentHash: z.never().optional()
  })
])

// withContentHash binds an xxh3 hash to the returned bytes for a later write_if_unchanged
// (same-second mtime ambiguity on FAT32/SMB/NFS); only the path arm computes it.
const binaryReadInputSchema = z.union([
  z.strictObject({ handle: FileHandleSchema, options: binaryReadOptionsSchema }),
  z.strictObject({
    handle: FilePathHandleSchema,
    options: fullBinaryReadOptionsSchema.extend({ withContentHash: z.literal(true) })
  })
])

const binaryReadResultSchema = z.strictObject({
  content: uint8ArraySchema,
  mime: z.string().min(1),
  version: FileVersionSchema,
  contentHash: ContentHashSchema.optional()
})

const writeIfUnchangedInputSchema = z
  .strictObject({
    handle: FileHandleSchema,
    data: uint8ArraySchema,
    expectedVersion: FileVersionSchema,
    expectedContentHash: ContentHashSchema.optional()
  })
  // Entry writes create internal attachments (chat paste, notes images) and
  // must stay capped. Path writes target user documents — Notes imports and
  // folder-mode Export repairs legitimately exceed 50 MiB (image-heavy
  // Markdown saved via the export dialog) — so only entry handles are capped
  // here; the renderer still pre-checks clipboard sizes before the clone.
  .superRefine((value, ctx) => {
    if (value.handle.kind === 'entry' && value.data.byteLength > FILE_IPC_MAX_BYTES_PER_ENTRY) {
      ctx.addIssue({
        code: 'custom',
        message: 'bytes exceed max size',
        path: ['data']
      })
    }
  })

// Fields common to every create-entry source. `cleanupPolicy` is required at
// all creation surfaces (file-entry-cleanup.md §4.1) — written once here, not
// per union branch. `.extend()` keeps the branches strict.
const createInternalEntryBaseSchema = z.strictObject({ cleanupPolicy: CleanupPolicySchema })

// TODO(file-ipc): Unify these schemas with the transport types in
// `src/shared/types/file/ipc.ts`, which still hand-mirror this union. Every
// branch's payload schema now carries its transport type (`AbsoluteFilePath`,
// `UrlString`, `Base64String`), so the two can finally be collapsed onto one
// source of truth; see the matching TODO there for what remains to check.
//
// Shared by the single and batch create routes — one source of truth.
export const createInternalEntryInputSchema = z.discriminatedUnion('source', [
  createInternalEntryBaseSchema.extend({ source: z.literal('path'), path: AbsoluteFilePathSchema }),
  createInternalEntryBaseSchema.extend({ source: z.literal('url'), url: UrlStringSchema }),
  createInternalEntryBaseSchema.extend({
    source: z.literal('base64'),
    data: Base64StringSchema.refine(
      (data) => decodedBase64DataUrlBytes(data) <= FILE_IPC_MAX_BYTES_PER_ENTRY,
      'base64 payload exceeds max size'
    ),
    name: SafeNameSchema.optional()
  }),
  createInternalEntryBaseSchema.extend({
    source: z.literal('bytes'),
    data: ipcBytesSchema,
    name: SafeNameSchema,
    ext: SafeExtSchema.nullable()
  })
])

export type CreateInternalEntryInput = z.infer<typeof createInternalEntryInputSchema>

const ensureExternalEntryInputSchema = z.strictObject({
  externalPath: AbsoluteFilePathSchema,
  cleanupPolicy: CleanupPolicySchema
})

// The item-count cap alone would still admit 100 × 50 MiB in one IPC message,
// so bound the summed decoded bytes too. Whole-batch reject: `createInternalEntry`
// copies bytes before inserting a row, so a mid-flight per-item failure would
// leave permanent residue (see `buildFilePartsForAttachments`).
const batchCreateInternalEntriesInputSchema = z
  .strictObject({
    items: z.array(createInternalEntryInputSchema).min(1).max(FILE_IPC_MAX_BATCH_CREATE_ITEMS)
  })
  .superRefine((value, ctx) => {
    let totalBytes = 0
    for (const item of value.items) {
      if (item.source === 'bytes') totalBytes += item.data.byteLength
      else if (item.source === 'base64') totalBytes += decodedBase64DataUrlBytes(item.data)
    }
    if (totalBytes > FILE_IPC_MAX_BATCH_BYTES_TOTAL) {
      ctx.addIssue({
        code: 'custom',
        message: 'batch bytes exceed max size',
        path: ['items']
      })
    }
  })

const treeIdSchema = z.string().min(1)

/** Availability probe result for file.copy_to_clipboard: ready or unavailable. */
const clipboardCopyStatusSchema = z.union([
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({ ok: z.literal(false), reason: z.enum(['missing', 'inaccessible']) })
])

const saveFileFilterSchema = z.strictObject({
  name: z.string().min(1).max(128),
  extensions: z.array(z.string().min(1).max(32)).min(1).max(32)
})

const saveFileStreamIdSchema = z.string().min(1).max(128)

const saveFileStreamOpenInputSchema = z.strictObject({
  name: SafeNameSchema,
  title: z.string().min(1).max(256).optional(),
  filters: z.array(saveFileFilterSchema).max(16).optional()
})

const saveFileStreamWriteInputSchema = z.strictObject({
  streamId: saveFileStreamIdSchema,
  chunk: uint8ArraySchema.refine(
    (value) => value.byteLength <= FILE_IPC_MAX_SAVE_CHUNK_BYTES,
    'File save chunk exceeds limit'
  )
})

const saveFileStreamIdInputSchema = z.strictObject({
  streamId: saveFileStreamIdSchema
})

/**
 * File IPC schemas — filesystem-backed FileManager operations.
 *
 * SQL-only FileEntry reads stay on DataApi (`/files/entries`). These routes cover
 * live FS metadata and mutations / system actions that must run in main.
 */
export const fileRequestSchemas = {
  ...fileEditRequestSchemas,
  'file.save_stream.open': defineRoute({
    input: saveFileStreamOpenInputSchema,
    output: z.strictObject({ streamId: saveFileStreamIdSchema }).nullable()
  }),
  'file.save_stream.write': defineRoute({
    input: saveFileStreamWriteInputSchema,
    output: z.void()
  }),
  'file.save_stream.finish': defineRoute({
    input: saveFileStreamIdInputSchema,
    output: AbsoluteFilePathSchema
  }),
  'file.save_stream.abort': defineRoute({
    input: saveFileStreamIdInputSchema,
    output: z.void()
  }),
  'file.save_text': defineRoute({
    input: z.strictObject({ name: SafeNameSchema, content: z.string().max(1024 * 1024) }),
    output: z.boolean()
  }),
  'file.read': defineRoute({ input: binaryReadInputSchema, output: binaryReadResultSchema }),
  // Plain-text read of an arbitrary path: UTF-8, or the detected encoding when asked.
  'file.read_text': defineRoute({
    input: z.strictObject({ path: AbsoluteFilePathSchema, detectEncoding: z.boolean().optional() }),
    output: z.string()
  }),
  // Text of an office or PDF document; any other file is read as text in its detected encoding.
  'file.extract_text': defineRoute({ input: z.strictObject({ path: AbsoluteFilePathSchema }), output: z.string() }),
  'file.write_if_unchanged': defineRoute({ input: writeIfUnchangedInputSchema, output: FileVersionSchema }),
  'file.batch_stat': defineRoute({
    input: batchStatInputSchema,
    output: z.record(z.string(), FileStatSchema.nullable())
  }),
  'file.batch_get_metadata': defineRoute({
    input: batchGetMetadataInputSchema,
    output: z.record(z.string(), PhysicalFileMetadataSchema.nullable())
  }),
  'file.get_metadata': defineRoute({ input: FileHandleSchema, output: PhysicalFileMetadataSchema.nullable() }),
  'file.batch_get_physical_paths': defineRoute({
    input: fileEntryIdsInputSchema,
    output: z.record(z.string(), AbsoluteFilePathSchema.nullable())
  }),
  'file.batch_get_dangling_states': defineRoute({
    input: fileEntryIdsInputSchema,
    output: z.record(z.string(), DanglingStateSchema)
  }),
  // Throws for an unknown id; the batch form maps it to `null` instead.
  'file.get_physical_path': defineRoute({
    input: z.strictObject({ id: FileEntryIdSchema }),
    output: AbsoluteFilePathSchema
  }),
  'file.create_internal_entry': defineRoute({ input: createInternalEntryInputSchema, output: FileEntrySchema }),
  // Pure upsert keyed by `externalPath`; an absent file yields a dangling entry.
  'file.ensure_external_entry': defineRoute({ input: ensureExternalEntryInputSchema, output: FileEntrySchema }),
  'file.batch_create_internal_entries': defineRoute({
    input: batchCreateInternalEntriesInputSchema,
    output: batchCreateResultSchema
  }),
  'file.batch_trash': defineRoute({ input: fileEntryIdsInputSchema, output: batchMutationResultSchema }),
  'file.batch_restore': defineRoute({ input: fileEntryIdsInputSchema, output: batchMutationResultSchema }),
  'file.batch_permanent_delete_from_trash': defineRoute({
    input: fileEntryIdsInputSchema,
    output: batchMutationResultSchema
  }),
  'file.batch_remove_from_library': defineRoute({
    input: fileEntryIdsInputSchema,
    output: batchMutationResultSchema
  }),
  'file.rename': defineRoute({
    input: z.strictObject({ id: FileEntryIdSchema, newName: SafeNameSchema }),
    output: FileEntrySchema
  }),
  // Create-only raw-path copy: an existing destination rejects with EEXIST,
  // never overwrites. Callers must generate fresh destination names.
  'file.copy': defineRoute({
    input: z.strictObject({ sourcePath: AbsoluteFilePathSchema, destPath: AbsoluteFilePathSchema }),
    output: z.void()
  }),
  'file.open': defineRoute({ input: FileHandleSchema, output: z.void() }),
  'file.select_folder': defineRoute({
    input: z.strictObject({
      defaultPath: AbsoluteFilePathSchema.optional(),
      title: z.string().min(1).optional(),
      canCreateDirectory: z.boolean().optional()
    }),
    output: AbsoluteFilePathSchema.nullable()
  }),
  'file.show_in_folder': defineRoute({ input: FileHandleSchema, output: z.void() }),
  'file.get_clipboard_status': defineRoute({ input: FileHandleSchema, output: clipboardCopyStatusSchema }),
  'file.copy_to_clipboard': defineRoute({ input: FileHandleSchema, output: z.void() }),
  'file.has_exact_entry': defineRoute({ input: AbsoluteFilePathSchema, output: z.boolean() }),
  'file.validate_notes_directory': defineRoute({ input: AbsoluteFilePathSchema, output: z.boolean() }),

  // DirectoryTreeBuilder primitive. `create` returns the snapshot with its revision;
  // `activate` releases the buffered mutations once the renderer mirror is listening.
  // See docs/dev/references/file/directory-tree.md.
  'file.tree.create': defineRoute({
    input: z.strictObject({
      rootPath: AbsoluteFilePathSchema,
      options: DirectoryTreeOptionsSchema.optional(),
      refresh: z.boolean().optional()
    }),
    // Output schemas are not parsed at runtime, and `SerializedTreeNode` is recursive —
    // mirror it as a type instead of hand-writing a `z.lazy` shape nobody validates.
    output: z.custom<CreateTreeIpcResult>()
  }),
  'file.tree.activate': defineRoute({
    input: z.strictObject({ treeId: treeIdSchema, revision: z.int().nonnegative() }),
    output: z.boolean()
  }),
  'file.tree.dispose': defineRoute({ input: z.strictObject({ treeId: treeIdSchema }), output: z.void() }),
  // Rename in place only. A destination *name* rather than a path is what the
  // primitive can actually honour: `TreeNode.path` repoints a basename inside the
  // node's existing parent and cannot re-attach it elsewhere, so a cross-parent
  // move would desync the child map from the path index. `SafeNameSchema` rejects
  // separators, making that input unexpressible instead of merely rejected.
  'file.tree.rename': defineRoute({
    input: z.strictObject({
      treeId: treeIdSchema,
      oldPath: AbsoluteFilePathSchema,
      newName: SafeNameSchema
    }),
    output: z.boolean()
  })
}

/**
 * Class-B topic stream: the manager `send`s each mutation straight to the owning
 * window's WebContents rather than broadcasting, so a tree only costs the windows
 * that asked for it. Consumers filter by `treeId` (the channel is shared).
 */
export type FileEventSchemas = {
  'file.tree.mutation': TreeMutationPushPayload
}
