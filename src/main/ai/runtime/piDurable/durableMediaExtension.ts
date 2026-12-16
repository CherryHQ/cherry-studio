/**
 * Native `pi-durable` extension for long-session multimedia control:
 *   - `afterTools` schedules `cherry.image_offload` to commit immutable `ContextEdit` overrides that
 *     replace oldest historical `ImageContent` blocks in-place with deterministic path/metadata
 *     placeholders. Native `edits` update `contextUsage()`, `compaction`, and `fork` consistently
 *     without mutating original transcript entries or UI projections.
 *   - `beforeRequest` projects switched-model non-vision images into deterministic downgrade text,
 *     applies two-zone deterministic compression (`compactOutboundImageBase64`), and enforces a
 *     stateless safety-net prune for pre-tool multi-image turns.
 */

import path from 'node:path'

import type { ImageContent, Message, TextContent, ToolResultMessage, UserMessage } from '@earendil-works/pi-ai'
import {
  type ContextEdit,
  type Cursor,
  defineExtension,
  defineTask,
  type EntryId,
  type EntryRecord,
  type Extension,
  GenerationTask,
  hook,
  hookTask
} from '@earendil-works/pi-durable'

import {
  compactOutboundImageBase64,
  computeShortSha256,
  currentTurnMaxImageBytesFor,
  extractPathFromToolArgs,
  formatBudgetOmittedMediaPlaceholder,
  formatUnsupportedModalityPlaceholder,
  HISTORICAL_IMAGE_COMPACT_THRESHOLD,
  type OutboundImageVariantMode,
  type OutboundMediaBudget,
  outboundMediaBudgetFor,
  upstreamBodyLimit
} from '@main/ai/messages/outboundMediaBudget'
import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { isVisionModel } from '@shared/utils/model'

export const IMAGE_OFFLOAD_TASK_NAME = 'cherry.image_offload'

export interface PiDurableMediaPolicy {
  bodyLimit: number
  budget: OutboundMediaBudget
  supportsImage: boolean
}

export function resolvePiDurableMediaPolicy(
  provider: Pick<Provider, 'id' | 'presetProviderId'>,
  model: Model
): PiDurableMediaPolicy {
  const bodyLimit = upstreamBodyLimit(provider)
  return {
    bodyLimit,
    budget: outboundMediaBudgetFor(bodyLimit, model),
    supportsImage: isVisionModel(model)
  }
}

export const imageOffloadTask = defineTask<{ editsJson: string }, { phase: 'run' }, null>({
  name: IMAGE_OFFLOAD_TASK_NAME,
  version: 1,
  initial: () => ({ phase: 'run' }),
  phases: {
    async run(task, runtime, callContext) {
      await runtime.commit(async (tx) => {
        const edits = JSON.parse(task.input.editsJson) as ContextEdit[]
        if (edits.length > 0) {
          await tx.appendEntry(runtime.conversationId, {
            kind: IMAGE_OFFLOAD_TASK_NAME,
            edits
          })
        }
        return { status: 'terminal', outcome: { status: 'completed', result: null } }
      }, callContext)
    }
  },
  async abort(_task, runtime, callContext) {
    await runtime.commit(async () => ({ status: 'terminal', outcome: { status: 'aborted' } }), callContext)
  }
})

/**
 * Registers the shared `cherry.image_offload` task definition once per `DurableBackend` registry so
 * concurrent roots sharing that backend never hit duplicate task registration errors.
 */
export function createDurableMediaTasksExtension(): Extension {
  return defineExtension({
    name: 'cherry.media-tasks',
    tasks: [imageOffloadTask]
  })
}

function collectPiToolCallPaths(messages: readonly Message[]): Map<string, string> {
  const paths = new Map<string, string>()
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    for (const block of message.content) {
      if (block.type !== 'toolCall') continue
      const toolPath = extractPathFromToolArgs(block.arguments)
      if (toolPath) paths.set(block.id, toolPath)
    }
  }
  return paths
}

function effectiveEntryMessages(entry: EntryRecord, edit: ContextEdit | undefined): readonly Message[] {
  if (edit?.action === 'omit') return []
  if (edit?.action === 'replace') return edit.messages
  return entry.model ?? []
}

function replaceImageBlocksInPiMessage<T extends UserMessage | ToolResultMessage>(
  message: T,
  transform: (block: ImageContent, sourcePath: string | undefined) => TextContent | ImageContent | undefined,
  sourcePath: string | undefined
): { message: T; changed: boolean } {
  if (typeof message.content === 'string') return { message, changed: false }
  let changed = false
  const nextContent = message.content.map((block) => {
    if (block.type !== 'image') return block
    const replaced = transform(block, sourcePath)
    if (!replaced || replaced === block) return block
    changed = true
    return replaced
  })
  if (!changed) return { message, changed: false }
  return {
    message: { ...message, content: nextContent },
    changed: true
  }
}

export function planPiDurableImageOffloadEdits(
  entries: readonly EntryRecord[],
  options: { protectedEntryIds: ReadonlySet<EntryId>; budget: OutboundMediaBudget }
): ContextEdit[] {
  if (entries.length === 0) return []

  let latestHead: EntryRecord | undefined
  for (const entry of entries) {
    if (entry.head !== undefined) latestHead = entry
  }

  const headTarget = latestHead?.head
  const range = headTarget !== undefined ? entries.filter((entry) => entry.id >= headTarget) : entries
  const edits = new Map<EntryId, ContextEdit>()
  for (const entry of range) {
    for (const edit of entry.edits ?? []) {
      edits.set(edit.target, edit)
    }
  }

  const active = latestHead
    ? [latestHead, ...range.filter((entry) => entry.id !== latestHead.id && entry.head === undefined)]
    : range

  const resolvedMessages = active.map((entry) => effectiveEntryMessages(entry, edits.get(entry.id)))
  const toolCallPaths = collectPiToolCallPaths(resolvedMessages.flat())

  let protectedStartIndex = active.findIndex((entry) => options.protectedEntryIds.has(entry.id))
  if (protectedStartIndex < 0) protectedStartIndex = Math.max(0, active.length - 1)

  let totalBytes = 0
  let totalImages = 0
  for (const messages of resolvedMessages) {
    for (const message of messages) {
      if ((message.role !== 'user' && message.role !== 'toolResult') || typeof message.content === 'string') continue
      for (const block of message.content) {
        if (block.type === 'image') {
          totalBytes += block.data.length
          totalImages++
        }
      }
    }
  }

  const { budget } = options
  if (totalBytes <= budget.highBytes && totalImages <= budget.highImages) return []

  const toOmitBytes =
    totalBytes > budget.highBytes
      ? Math.ceil((totalBytes - budget.targetBytes) / budget.stepBytes) * budget.stepBytes
      : 0
  const toOmitImages =
    totalImages > budget.highImages
      ? Math.ceil((totalImages - budget.targetImages) / budget.stepImages) * budget.stepImages
      : 0

  let omittedBytes = 0
  let omittedImages = 0
  const plannedEdits: ContextEdit[] = []

  for (let index = 0; index < protectedStartIndex; index++) {
    if (omittedBytes >= toOmitBytes && omittedImages >= toOmitImages) break
    const entry = active[index]
    const messages = resolvedMessages[index]
    if (messages.length === 0) continue

    let entryChanged = false
    const updatedMessages = messages.map((message) => {
      if (omittedBytes >= toOmitBytes && omittedImages >= toOmitImages) return message
      if (message.role !== 'user' && message.role !== 'toolResult') return message
      const sourcePath = message.role === 'toolResult' ? toolCallPaths.get(message.toolCallId) : undefined

      const { message: nextMessage, changed } = replaceImageBlocksInPiMessage(
        message,
        (block, resolvedPath) => {
          if (omittedBytes >= toOmitBytes && omittedImages >= toOmitImages) return undefined
          omittedBytes += block.data.length
          omittedImages++
          return {
            type: 'text',
            text: formatBudgetOmittedMediaPlaceholder({
              name: resolvedPath ? path.basename(resolvedPath) : undefined,
              mimeType: block.mimeType,
              sha256: computeShortSha256(block.data),
              sourcePath: resolvedPath
            })
          }
        },
        sourcePath
      )
      if (changed) entryChanged = true
      return nextMessage
    })

    if (entryChanged) {
      plannedEdits.push({
        target: entry.id,
        action: 'replace',
        messages: updatedMessages
      })
    }
  }

  return plannedEdits
}

function resolvePiProtectedMessageIndex(messages: readonly Message[]): number {
  if (messages.length === 0) return 0
  const lastUser = messages.findLastIndex((message) => message.role === 'user')
  const lastAssistant = messages.findLastIndex((message) => message.role === 'assistant')
  return Math.min(lastAssistant + 1, lastUser >= 0 ? lastUser : messages.length - 1)
}

export async function projectPiDurableRequestMessages(
  messages: readonly Message[],
  policy: PiDurableMediaPolicy
): Promise<readonly Message[]> {
  const toolCallPaths = collectPiToolCallPaths(messages)

  if (!policy.supportsImage) {
    let changed = false
    const downgraded = messages.map((message) => {
      if (message.role !== 'user' && message.role !== 'toolResult') return message
      const sourcePath = message.role === 'toolResult' ? toolCallPaths.get(message.toolCallId) : undefined
      const res = replaceImageBlocksInPiMessage(
        message,
        (block, resolvedPath) => ({
          type: 'text',
          text: formatUnsupportedModalityPlaceholder({
            modality: 'image',
            name: resolvedPath ? path.basename(resolvedPath) : undefined,
            mimeType: block.mimeType,
            sha256: computeShortSha256(block.data),
            sourcePath: resolvedPath
          })
        }),
        sourcePath
      )
      if (res.changed) changed = true
      return res.message
    })
    return changed ? downgraded : messages
  }

  const protectedIndex = resolvePiProtectedMessageIndex(messages)
  const currentThreshold = currentTurnMaxImageBytesFor(policy.bodyLimit)
  let compactedAny = false
  const compacted: Message[] = []

  for (const [messageIndex, message] of messages.entries()) {
    if ((message.role !== 'user' && message.role !== 'toolResult') || typeof message.content === 'string') {
      compacted.push(message)
      continue
    }
    const mode: OutboundImageVariantMode = messageIndex >= protectedIndex ? 'current-turn' : 'historical'
    const threshold = mode === 'current-turn' ? currentThreshold : HISTORICAL_IMAGE_COMPACT_THRESHOLD
    let msgChanged = false
    const nextContent = await Promise.all(
      message.content.map(async (block) => {
        if (block.type !== 'image') return block
        const variant = await compactOutboundImageBase64(block.data, block.mimeType, mode, threshold)
        if (!variant) return block
        msgChanged = true
        compactedAny = true
        return { ...block, mimeType: variant.mimeType, data: variant.base64 }
      })
    )
    compacted.push(msgChanged ? { ...message, content: nextContent } : message)
  }

  const candidate = compactedAny ? compacted : messages
  let totalBytes = 0
  let totalImages = 0
  for (const message of candidate) {
    if ((message.role !== 'user' && message.role !== 'toolResult') || typeof message.content === 'string') continue
    for (const block of message.content) {
      if (block.type === 'image') {
        totalBytes += block.data.length
        totalImages++
      }
    }
  }

  const { budget } = policy
  if (totalBytes <= budget.highBytes && totalImages <= budget.highImages) return candidate

  const toOmitBytes =
    totalBytes > budget.highBytes
      ? Math.ceil((totalBytes - budget.targetBytes) / budget.stepBytes) * budget.stepBytes
      : 0
  const toOmitImages =
    totalImages > budget.highImages
      ? Math.ceil((totalImages - budget.targetImages) / budget.stepImages) * budget.stepImages
      : 0

  let omittedBytes = 0
  let omittedImages = 0
  let prunedAny = false
  const pruned = candidate.map((message, index) => {
    if (index >= protectedIndex || (omittedBytes >= toOmitBytes && omittedImages >= toOmitImages)) return message
    if (message.role !== 'user' && message.role !== 'toolResult') return message
    const sourcePath = message.role === 'toolResult' ? toolCallPaths.get(message.toolCallId) : undefined
    const res = replaceImageBlocksInPiMessage(
      message,
      (block, resolvedPath) => {
        if (omittedBytes >= toOmitBytes && omittedImages >= toOmitImages) return undefined
        omittedBytes += block.data.length
        omittedImages++
        return {
          type: 'text',
          text: formatBudgetOmittedMediaPlaceholder({
            name: resolvedPath ? path.basename(resolvedPath) : undefined,
            mimeType: block.mimeType,
            sha256: computeShortSha256(block.data),
            sourcePath: resolvedPath
          })
        }
      },
      sourcePath
    )
    if (res.changed) prunedAny = true
    return res.message
  })

  return prunedAny ? pruned : candidate
}

export function createDurableMediaExtension(options: { getRoutePolicy: () => PiDurableMediaPolicy }): Extension {
  return defineExtension({
    name: 'cherry.media',
    hooks: [
      hook(GenerationTask, {
        async beforeRequest(request) {
          const projected = await projectPiDurableRequestMessages(request.messages, options.getRoutePolicy())
          return projected === request.messages ? undefined : { messages: projected }
        },
        async afterTools(assistant, results, api, context) {
          const entries: EntryRecord[] = []
          let cursor: Cursor | undefined
          do {
            const page = await api.entries({ order: 'ascending' }, 200, cursor, context)
            entries.push(...page.items)
            cursor = page.next
          } while (cursor !== undefined)

          const edits = planPiDurableImageOffloadEdits(entries, {
            protectedEntryIds: new Set([assistant, ...results]),
            budget: options.getRoutePolicy().budget
          })
          return edits.length > 0
            ? { tasks: [hookTask(imageOffloadTask, { editsJson: JSON.stringify(edits) })] }
            : undefined
        }
      })
    ]
  })
}
