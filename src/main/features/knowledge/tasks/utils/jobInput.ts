import type { FileProcessingTaskId } from '@main/features/fileProcessing'
import type { JobSnapshot } from '@shared/data/api/schemas/jobs'

import type {
  KnowledgeCheckFileProcessingResultPayload,
  KnowledgeCopySourcesPayload,
  KnowledgeDeleteSubtreePayload,
  KnowledgeIndexDocumentsPayload,
  KnowledgePrepareRootPayload,
  KnowledgeReindexSubtreePayload
} from '../jobTypes'

export type NarrowedKnowledgeJobInput =
  | {
      type: 'knowledge.copy-sources'
      input: KnowledgeCopySourcesPayload
    }
  | {
      type: 'knowledge.prepare-root'
      input: KnowledgePrepareRootPayload
    }
  | {
      type: 'knowledge.index-documents'
      input: KnowledgeIndexDocumentsPayload
    }
  | {
      type: 'knowledge.check-file-processing-result'
      input: KnowledgeCheckFileProcessingResultPayload
    }
  | {
      type: 'knowledge.delete-subtree'
      input: KnowledgeDeleteSubtreePayload
    }
  | {
      type: 'knowledge.reindex-subtree'
      input: KnowledgeReindexSubtreePayload
    }

type JobSnapshotInput = Pick<JobSnapshot, 'type' | 'input'>
type JobInputObject = Record<string, unknown>

export function narrowKnowledgeJobInput(snapshot: JobSnapshotInput): NarrowedKnowledgeJobInput | null {
  switch (snapshot.type) {
    case 'knowledge.copy-sources': {
      const payload = narrowCopySourcesJobPayload(snapshot.input)
      return payload ? { type: snapshot.type, input: payload } : null
    }
    case 'knowledge.prepare-root': {
      const payload = narrowItemJobPayload(snapshot.input)
      return payload ? { type: snapshot.type, input: payload } : null
    }
    case 'knowledge.index-documents': {
      const payload = narrowIndexDocumentsJobPayload(snapshot.input)
      return payload ? { type: snapshot.type, input: payload } : null
    }
    case 'knowledge.check-file-processing-result': {
      const payload = narrowFileProcessingCheckJobPayload(snapshot.input)
      return payload ? { type: snapshot.type, input: payload } : null
    }
    case 'knowledge.delete-subtree': {
      const payload = narrowDeleteSubtreeJobPayload(snapshot.input)
      return payload ? { type: snapshot.type, input: payload } : null
    }
    case 'knowledge.reindex-subtree': {
      const payload = narrowReindexSubtreeJobPayload(snapshot.input)
      return payload ? { type: snapshot.type, input: payload } : null
    }
    default:
      return null
  }
}

function narrowFileProcessingCheckJobPayload(
  rawInput: JobSnapshot['input']
): KnowledgeCheckFileProcessingResultPayload | null {
  const input = narrowJobInputObject(rawInput)
  if (!input) return null
  const basePayload = narrowItemJobPayload(rawInput)
  if (!basePayload) return null
  if (typeof input.fileProcessingTaskId !== 'string') return null
  if (typeof input.processedRelativePath !== 'string') return null

  return {
    baseId: basePayload.baseId,
    itemId: basePayload.itemId,
    fileProcessingTaskId: input.fileProcessingTaskId as FileProcessingTaskId,
    processedRelativePath: input.processedRelativePath
  }
}

function narrowItemJobPayload(
  rawInput: JobSnapshot['input']
): KnowledgePrepareRootPayload | Pick<KnowledgeIndexDocumentsPayload, 'baseId' | 'itemId'> | null {
  const input = narrowJobInputObject(rawInput)
  if (!input) return null
  if (typeof input.baseId !== 'string') return null
  if (typeof input.itemId !== 'string') return null

  return {
    baseId: input.baseId,
    itemId: input.itemId
  }
}

function narrowIndexDocumentsJobPayload(rawInput: JobSnapshot['input']): KnowledgeIndexDocumentsPayload | null {
  return narrowItemJobPayload(rawInput)
}

function narrowCopySourcesJobPayload(rawInput: JobSnapshot['input']): KnowledgeCopySourcesPayload | null {
  const input = narrowJobInputObject(rawInput)
  if (!input) return null
  const basePayload = narrowItemJobPayload(rawInput)
  if (!basePayload) return null
  if (!Array.isArray(input.copies)) return null
  const copiesAreValid = input.copies.every((copy: unknown) => {
    const entry = narrowJobInputObject(copy)
    return entry !== null && typeof entry.from === 'string' && typeof entry.relativePath === 'string'
  })
  if (!copiesAreValid) return null

  return {
    baseId: basePayload.baseId,
    itemId: basePayload.itemId,
    copies: input.copies as KnowledgeCopySourcesPayload['copies']
  }
}

function narrowDeleteSubtreeJobPayload(rawInput: JobSnapshot['input']): KnowledgeDeleteSubtreePayload | null {
  const input = narrowJobInputObject(rawInput)
  if (!input) return null
  if (typeof input.baseId !== 'string') return null
  if (!Array.isArray(input.rootItemIds)) return null
  if (!input.rootItemIds.every((itemId) => typeof itemId === 'string')) return null

  return {
    baseId: input.baseId,
    rootItemIds: input.rootItemIds
  }
}

function narrowReindexSubtreeJobPayload(rawInput: JobSnapshot['input']): KnowledgeReindexSubtreePayload | null {
  const basePayload = narrowDeleteSubtreeJobPayload(rawInput)
  if (!basePayload) return null
  const input = narrowJobInputObject(rawInput)
  if (!input) return null
  if (input.force !== undefined && typeof input.force !== 'boolean') return null

  return {
    ...basePayload,
    ...(input.force !== undefined ? { force: input.force } : {})
  }
}

function narrowJobInputObject(rawInput: JobSnapshot['input']): JobInputObject | null {
  if (!rawInput || typeof rawInput !== 'object') return null
  return rawInput as JobInputObject
}
