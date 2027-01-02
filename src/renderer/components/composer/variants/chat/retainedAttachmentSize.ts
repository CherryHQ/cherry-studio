import { ipcApi } from '@renderer/ipc'
import type { ComposerAttachment } from '@renderer/utils/message/composerAttachment'
import { FileEntryIdSchema, type FileHandle } from '@shared/data/types/file'
import type { CherryMessagePart } from '@shared/data/types/message'
import { readCherryMeta } from '@shared/data/types/uiParts'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { createFileEntryHandle, createFilePathHandle, tryFileUrlToPath } from '@shared/utils/file'

import { chatComposerTokenId } from '../chatComposerTokens'
import type { ComposerFileCapabilities } from '../shared/useComposerFileCapabilities'

type FilePart = Extract<CherryMessagePart, { type: 'file' }>

async function readFileSize(handle: FileHandle): Promise<number | undefined> {
  try {
    const metadata = await ipcApi.request('file.get_metadata', handle)
    return metadata?.kind === 'file' ? metadata.size : undefined
  } catch {
    // A stale handle is not evidence that the attachment exceeds the limit.
    return undefined
  }
}

export async function resolveRetainedFilePartSize(part: FilePart): Promise<number | undefined> {
  const rawEntryId = readCherryMeta(part)?.fileEntryId
  if (rawEntryId) {
    const entryId = FileEntryIdSchema.safeParse(rawEntryId)
    if (entryId.success) {
      const size = await readFileSize(createFileEntryHandle(entryId.data))
      if (size !== undefined) return size
    }
    // Main only falls back to a local file when a managed entry cannot be read.
    if (!part.url.startsWith('file://')) return undefined
  } else if (part.url.startsWith('data:')) {
    const comma = part.url.indexOf(',')
    if (comma < 0) return undefined
    const payload = part.url.slice(comma + 1)
    if (part.url.slice(0, comma).toLowerCase().endsWith(';base64')) {
      const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0
      return Math.floor((payload.length * 3) / 4) - padding
    }
    // Each percent escape represents one byte, including non-UTF-8 binary data.
    return new TextEncoder().encode(payload.replace(/%[\da-f]{2}/gi, '_')).byteLength
  }

  const path = AbsoluteFilePathSchema.safeParse(tryFileUrlToPath(part.url))
  return path.success ? readFileSize(createFilePathHandle(path.data)) : undefined
}

export async function resolveAttachmentsForValidation(
  files: readonly ComposerAttachment[],
  originalFilePartsByTokenId: ReadonlyMap<string, FilePart>,
  acceptsFile: ComposerFileCapabilities['acceptsFile']
): Promise<ComposerAttachment[]> {
  return Promise.all(
    files.map(async (file) => {
      const part = originalFilePartsByTokenId.get(chatComposerTokenId.file(file))
      if (!part || (Number.isFinite(file.size) && file.size > 0)) return file

      // Only probe files whose acceptance can change with size on the resend target.
      if (!acceptsFile(file) || acceptsFile({ ext: file.ext, size: Number.POSITIVE_INFINITY })) return file
      const size = await resolveRetainedFilePartSize(part)
      return size === undefined ? file : { ...file, size }
    })
  )
}
