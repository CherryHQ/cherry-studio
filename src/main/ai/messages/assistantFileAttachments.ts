import { createHash } from 'node:crypto'

import type { UIMessage } from 'ai'

import type { FileAttachmentRef } from '@main/ai/messages/attachmentTypes'
import type { CherryMessagePart, FileUIPart } from '@shared/data/types/message'
import { readCherryMeta } from '@shared/data/types/uiParts'

import { collectComposerFileTokenIds, isActiveManagedFilePart } from './composerFileParts'

export function isAssistantFileAttachmentHandle(value: unknown): value is string {
  return typeof value === 'string' && /^file_[a-f0-9]{16}$/.test(value)
}

export function createAssistantFileAttachmentHandle(fileEntryId: string): string {
  const digest = createHash('sha256').update(fileEntryId).digest('hex').slice(0, 16)
  return `file_${digest}`
}

export interface SourceFile {
  id: string
  filePart: FileUIPart
}

/** Labels are local to this input. Parts removed from its composer snapshot remain unselectable. */
export function coordinatorSourceFiles(body: readonly CherryMessagePart[] = []): SourceFile[] {
  const active = collectComposerFileTokenIds({ id: '', role: 'user', parts: [...body] })
  return body
    .filter((part): part is FileUIPart => part.type === 'file')
    .flatMap((filePart, index) =>
      isActiveManagedFilePart(filePart, active) ? [{ id: `f${index + 1}`, filePart }] : []
    )
}

// A handle can stand in for a position only when it identifies exactly one active part of this input.
export function withFileReferences<T extends { ref: string; fileEntryId?: string }>(sources: readonly T[]) {
  const counts = new Map<string, number>()
  const entries = sources.map((source) => {
    const handle = source.fileEntryId && createAssistantFileAttachmentHandle(source.fileEntryId)
    if (handle) counts.set(handle, (counts.get(handle) ?? 0) + 1)
    return { source, handle }
  })
  return entries.map(({ source, handle }) => ({
    source,
    ref: handle && counts.get(handle) === 1 ? handle : source.ref
  }))
}

export function coordinatorFileReferences(files: readonly SourceFile[]) {
  return withFileReferences(
    files.map(({ id, filePart }) => ({ ref: id, fileEntryId: readCherryMeta(filePart)?.fileEntryId, filePart }))
  )
}

export function formatCoordinatorAttachments(files: readonly SourceFile[]) {
  return coordinatorFileReferences(files).map(
    ({ ref, source: { filePart } }) => `${ref} ${JSON.stringify(filePart.filename ?? 'file')}`
  )
}

export function collectAssistantFileAttachments(messages: UIMessage[] | undefined): FileAttachmentRef[] {
  const attachments = new Map<string, FileAttachmentRef>()

  for (const message of messages ?? []) {
    const composerFileTokenIds = collectComposerFileTokenIds(message)
    for (const part of message.parts ?? []) {
      if (part.type !== 'file') continue
      const fileEntryId = readCherryMeta(part)?.fileEntryId
      if (!fileEntryId || attachments.has(fileEntryId)) continue
      if (!isActiveManagedFilePart(part, composerFileTokenIds)) continue

      attachments.set(fileEntryId, {
        fileEntryId,
        handle: createAssistantFileAttachmentHandle(fileEntryId),
        displayName: part.filename?.trim() || 'file'
      })
    }
  }

  return Array.from(attachments.values())
}
