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

import type {
  Api,
  ImageContent,
  Message,
  Model as PiModel,
  TextContent,
  ToolResultMessage,
  UserMessage
} from '@earendil-works/pi-ai'
import {
  AgentDoc,
  type ContextEdit,
  type ConversationId,
  type Cursor,
  defineExtension,
  defineTask,
  type EntryId,
  type EntryRecord,
  type Extension,
  GenerationTask,
  hook,
  type HookApi,
  hookTask,
  type ModelRef
} from '@earendil-works/pi-durable'

import {
  allocateImageWireBudgets,
  compactOutboundImageBase64,
  computeBudgetOmissionTargets,
  computeShortSha256,
  currentTurnMaxImageBytesFor,
  declaredUpstreamBodyLimit,
  extractPathFromToolArgs,
  fitOutboundImageBase64,
  fitOutboundImageSameDimensionsBase64,
  formatBudgetOmittedMediaPlaceholder,
  formatRejectedMediaPlaceholder,
  formatUnsupportedModalityPlaceholder,
  hardOutboundPayloadCapFor,
  HISTORICAL_IMAGE_COMPACT_THRESHOLD,
  isAutomationObservationToolText,
  type OutboundImageVariantMode,
  type OutboundMediaBudget,
  outboundMediaBudgetFor,
  resolveProtectedMessageIndex,
  upstreamBodyLimit
} from '@main/ai/messages/outboundMediaBudget'
import { LOCAL_LLM_PROVIDER_ID } from '@shared/data/presets/localLlm'
import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { readCherryMeta } from '@shared/data/types/uiParts'
import { isVisionModel } from '@shared/utils/model'

import { tryInlineFileContent } from '../localContent'
import type { AgentRuntimeCommand } from '../types'

export const IMAGE_OFFLOAD_TASK_NAME = 'cherry.image_offload'
const ACTIVE_MEDIA_TRACKER_LIMIT = 64
const BOUNDED_ENTRY_SCAN_PAGE_SIZE = 50

export interface PiDurableMediaPolicy {
  bodyLimit: number
  /** Explicit provider hard wire cap; omit when using only the default planning budget. */
  hardBodyLimit?: number
  budget: OutboundMediaBudget
  supportsImage: boolean
}

export interface PiDurableResolvedModelContext {
  modelRef?: ModelRef
  piModel?: PiModel<Api>
}

export function resolvePiDurableMediaPolicy(
  provider: Pick<Provider, 'id' | 'presetProviderId' | 'endpointConfigs'>,
  model: Model
): PiDurableMediaPolicy {
  const hardBodyLimit = declaredUpstreamBodyLimit(provider)
  const bodyLimit = upstreamBodyLimit(provider)
  return {
    bodyLimit,
    ...(hardBodyLimit !== undefined ? { hardBodyLimit } : {}),
    budget: outboundMediaBudgetFor(bodyLimit, model),
    supportsImage: isVisionModel(model)
  }
}

/** Local vision models often answer from the filename alone. Send bounded, managed images with the prompt. */
export async function localVisionInput(message: AgentRuntimeCommand['message'], model: Model, provider: Provider) {
  const parts = message.data.parts ?? []
  const images: ImageContent[] = []
  if (
    model.providerId !== LOCAL_LLM_PROVIDER_ID ||
    !isVisionModel(model) ||
    !parts.some((part) => part.type === 'file')
  ) {
    return { message, images }
  }
  const { budget, bodyLimit } = resolvePiDurableMediaPolicy(provider, model)
  const maxBytes = currentTurnMaxImageBytesFor(bodyLimit)
  let remaining = budget.targetBytes
  const retained: typeof parts = []
  for (const part of parts) {
    if (
      part.type === 'file' &&
      part.mediaType.startsWith('image/') &&
      readCherryMeta(part)?.fileEntryId &&
      remaining > 0 &&
      images.length < budget.targetImages
    ) {
      // Only resolve the managed entry. Never read a path supplied in the message without tool authorization.
      const media = await tryInlineFileContent({ ...part, url: '' })
      if (media && /^image\/(png|jpeg|webp|gif)$/i.test(media.mimeType)) {
        const compact = await compactOutboundImageBase64(media.data, media.mimeType, 'current-turn', maxBytes)
        const data = compact?.base64 ?? media.data
        if (data.length <= Math.min(remaining, maxBytes)) {
          images.push({ type: 'image', data, mimeType: compact?.mimeType ?? media.mimeType })
          remaining -= data.length
          continue
        }
      }
    }
    retained.push(part)
  }
  return { message: { ...message, data: { ...message.data, parts: retained } }, images }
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

function countImageBlocksInMessages(messages: readonly Message[]): { bytes: number; images: number } {
  let bytes = 0
  let images = 0
  for (const message of messages) {
    if ((message.role !== 'user' && message.role !== 'toolResult') || typeof message.content === 'string') continue
    for (const block of message.content) {
      if (block.type === 'image') {
        bytes += block.data.length
        images++
      }
    }
  }
  return { bytes, images }
}

function resolveActiveWindow(entries: readonly EntryRecord[]): {
  active: readonly EntryRecord[]
  resolvedMessages: Array<readonly Message[]>
} {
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
  return { active, resolvedMessages }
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

async function measureHistoricalCompactedImageBytes(
  messageGroups: ReadonlyArray<readonly Message[]>,
  protectedStartIndex: number
): Promise<{
  totalBytes: number
  totalImages: number
  prunable: { bytes: number; images: number }
  wireBytesByBlock: Map<ImageContent, number>
}> {
  let totalBytes = 0
  let totalImages = 0
  let prunableBytes = 0
  let prunableImages = 0
  const wireBytesByBlock = new Map<ImageContent, number>()

  for (let index = 0; index < messageGroups.length; index++) {
    const isHistorical = index < protectedStartIndex
    for (const message of messageGroups[index]) {
      if ((message.role !== 'user' && message.role !== 'toolResult') || typeof message.content === 'string') continue
      for (const block of message.content) {
        if (block.type !== 'image') continue
        let wireBytes = block.data.length
        if (isHistorical && block.mimeType !== 'image/svg+xml' && wireBytes > HISTORICAL_IMAGE_COMPACT_THRESHOLD) {
          const compacted = await compactOutboundImageBase64(
            block.data,
            block.mimeType,
            'historical',
            HISTORICAL_IMAGE_COMPACT_THRESHOLD
          )
          if (compacted) wireBytes = compacted.base64.length
        }
        wireBytesByBlock.set(block, wireBytes)
        totalBytes += wireBytes
        totalImages++
        if (isHistorical) {
          prunableBytes += wireBytes
          prunableImages++
        }
      }
    }
  }

  return {
    totalBytes,
    totalImages,
    prunable: { bytes: prunableBytes, images: prunableImages },
    wireBytesByBlock
  }
}

export async function planPiDurableImageOffloadEdits(
  entries: readonly EntryRecord[],
  options: { protectedEntryIds: ReadonlySet<EntryId>; budget: OutboundMediaBudget }
): Promise<ContextEdit[]> {
  if (entries.length === 0) return []

  const { active, resolvedMessages } = resolveActiveWindow(entries)
  const toolCallPaths = collectPiToolCallPaths(resolvedMessages.flat())

  let protectedStartIndex = active.findIndex((entry) => options.protectedEntryIds.has(entry.id))
  if (protectedStartIndex < 0) protectedStartIndex = Math.max(0, active.length - 1)

  const { totalBytes, totalImages, prunable, wireBytesByBlock } = await measureHistoricalCompactedImageBytes(
    resolvedMessages,
    protectedStartIndex
  )
  const { budget } = options
  if (totalBytes <= budget.highBytes && totalImages <= budget.highImages) return []

  const { toOmitBytes, toOmitImages } = computeBudgetOmissionTargets(totalBytes, totalImages, budget, prunable)
  if (toOmitBytes === 0 && toOmitImages === 0) return []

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
          omittedBytes += wireBytesByBlock.get(block) ?? block.data.length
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

export async function projectPiDurableRequestMessages(
  messages: readonly Message[],
  policy: PiDurableMediaPolicy,
  options?: { systemPrompt?: string }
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

  const protectedIndex = resolveProtectedMessageIndex(messages)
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

  const candidate: Message[] = compactedAny ? compacted : [...messages]

  // Pass 2: enforce explicit provider `hardBodyLimit` on protected current-turn images.
  const hardCap = policy.hardBodyLimit !== undefined ? hardOutboundPayloadCapFor(policy.hardBodyLimit) : undefined
  let cachedNonMediaBytes: number | undefined
  const getNonMediaBytes = (): number =>
    (cachedNonMediaBytes ??= estimatePiNonImageBytes(candidate, options?.systemPrompt))

  if (hardCap !== undefined) {
    let protectedSvgBytes = 0
    const geometryBlocks: Array<{ messageIndex: number; blockIndex: number; data: string; mimeType: string }> = []
    const resizableBlocks: Array<{ messageIndex: number; blockIndex: number; data: string; mimeType: string }> = []

    for (let messageIndex = protectedIndex; messageIndex < candidate.length; messageIndex++) {
      const message = candidate[messageIndex]
      if ((message.role !== 'user' && message.role !== 'toolResult') || typeof message.content === 'string') continue
      const isAutomationObservation =
        message.role === 'toolResult' &&
        message.content.some((block) => block.type === 'text' && isAutomationObservationToolText(block.text))
      message.content.forEach((block, blockIndex) => {
        if (block.type !== 'image') return
        if (block.mimeType === 'image/svg+xml') {
          protectedSvgBytes += block.data.length
        } else if (isAutomationObservation) {
          geometryBlocks.push({ messageIndex, blockIndex, data: block.data, mimeType: block.mimeType })
        } else {
          resizableBlocks.push({ messageIndex, blockIndex, data: block.data, mimeType: block.mimeType })
        }
      })
    }

    if (geometryBlocks.length > 0 || resizableBlocks.length > 0) {
      const effectiveSvgBytes = protectedSvgBytes + getNonMediaBytes() <= hardCap ? protectedSvgBytes : 0
      const availableForProtected = Math.max(0, hardCap - getNonMediaBytes() - effectiveSvgBytes)
      const totalProtectedRasterBytes =
        geometryBlocks.reduce((sum, item) => sum + item.data.length, 0) +
        resizableBlocks.reduce((sum, item) => sum + item.data.length, 0)

      const applyBlockFit = (
        item: { messageIndex: number; blockIndex: number; data: string; mimeType: string },
        fitted: { base64: string; mimeType: string }
      ) => {
        const message = candidate[item.messageIndex]
        if ((message.role !== 'user' && message.role !== 'toolResult') || typeof message.content === 'string') return
        const nextContent = [...message.content]
        const orig = nextContent[item.blockIndex]
        if (orig.type === 'image') {
          nextContent[item.blockIndex] = { ...orig, mimeType: fitted.mimeType, data: fitted.base64 }
          candidate[item.messageIndex] = { ...message, content: nextContent }
          item.data = fitted.base64
          item.mimeType = fitted.mimeType
          compactedAny = true
        }
      }

      if (totalProtectedRasterBytes > availableForProtected) {
        if (geometryBlocks.length > 0) {
          const jointTargets = allocateImageWireBudgets(
            [...geometryBlocks.map((item) => item.data.length), ...resizableBlocks.map((item) => item.data.length)],
            availableForProtected
          )
          for (let i = 0; i < geometryBlocks.length; i++) {
            const targetBytes = jointTargets.get(i)
            if (targetBytes === undefined) continue
            const item = geometryBlocks[i]
            const fitted = await fitOutboundImageSameDimensionsBase64(item.data, item.mimeType, targetBytes)
            if (fitted) applyBlockFit(item, fitted)
          }
        }

        if (resizableBlocks.length > 0) {
          const currentGeometryBytes = geometryBlocks.reduce((sum, item) => sum + item.data.length, 0)
          const availableForResizable = Math.max(0, availableForProtected - currentGeometryBytes)
          const perImageTargets = allocateImageWireBudgets(
            resizableBlocks.map((item) => item.data.length),
            availableForResizable
          )
          for (const [idx, targetBytes] of perImageTargets.entries()) {
            const item = resizableBlocks[idx]
            const fitted = await fitOutboundImageBase64(item.data, item.mimeType, targetBytes)
            if (fitted) applyBlockFit(item, fitted)
          }
        }
      }
    }
  }

  const { bytes: totalBytes, images: totalImages } = countImageBlocksInMessages(candidate)
  const { budget } = policy
  const exceedsSoftBudget = totalBytes > budget.highBytes || totalImages > budget.highImages
  const exceedsHardCap = hardCap !== undefined && totalBytes > 0 && totalBytes + getNonMediaBytes() > hardCap
  if (!exceedsSoftBudget && !exceedsHardCap) return compactedAny ? candidate : messages

  const prunable = countImageBlocksInMessages(candidate.slice(0, protectedIndex))
  const { toOmitBytes: softOmitBytes, toOmitImages } = computeBudgetOmissionTargets(
    totalBytes,
    totalImages,
    budget,
    prunable
  )
  const hardExcessBytes =
    hardCap !== undefined && totalBytes > 0 ? Math.max(0, totalBytes + getNonMediaBytes() - hardCap) : 0
  const toOmitBytes = Math.max(softOmitBytes, hardExcessBytes)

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

  // If protected current-turn images still breach `hardCap`, evict impossible items then oldest-first (freshest survives).
  if (hardCap !== undefined && totalBytes > 0 && totalBytes - omittedBytes + getNonMediaBytes() > hardCap) {
    let remainingTotal = totalBytes - omittedBytes + getNonMediaBytes()
    const currentCandidates: Array<{ messageIndex: number; blockIndex: number; bytes: number }> = []
    for (let messageIndex = protectedIndex; messageIndex < pruned.length; messageIndex++) {
      const message = pruned[messageIndex]
      if ((message.role !== 'user' && message.role !== 'toolResult') || typeof message.content === 'string') continue
      message.content.forEach((block, blockIndex) => {
        if (block.type === 'image') {
          currentCandidates.push({ messageIndex, blockIndex, bytes: block.data.length })
        }
      })
    }
    const replacements = new Set<string>()
    for (const item of currentCandidates) {
      if (item.bytes + getNonMediaBytes() <= hardCap) continue
      replacements.add(`${item.messageIndex}:${item.blockIndex}`)
      remainingTotal -= item.bytes
    }
    for (const item of currentCandidates) {
      if (remainingTotal <= hardCap) break
      const key = `${item.messageIndex}:${item.blockIndex}`
      if (replacements.has(key)) continue
      replacements.add(key)
      remainingTotal -= item.bytes
    }
    if (replacements.size > 0) {
      for (let messageIndex = protectedIndex; messageIndex < pruned.length; messageIndex++) {
        const message = pruned[messageIndex]
        if ((message.role !== 'user' && message.role !== 'toolResult') || typeof message.content === 'string') continue
        const sourcePath = message.role === 'toolResult' ? toolCallPaths.get(message.toolCallId) : undefined
        let changed = false
        const nextContent = message.content.map((block, blockIndex) => {
          if (block.type !== 'image' || !replacements.has(`${messageIndex}:${blockIndex}`)) return block
          changed = true
          prunedAny = true
          return {
            type: 'text' as const,
            text: formatRejectedMediaPlaceholder({
              modality: 'image',
              reason: 'exceeds provider payload limit',
              name: sourcePath ? path.basename(sourcePath) : undefined,
              mimeType: block.mimeType,
              sha256: computeShortSha256(block.data)
            })
          }
        })
        if (changed) pruned[messageIndex] = { ...message, content: nextContent }
      }
    }
  }

  return prunedAny ? pruned : compactedAny ? candidate : messages
}

function estimatePiNonImageBytes(messages: readonly Message[], systemPrompt?: string): number {
  let bytes = 64
  if (systemPrompt) {
    bytes += Buffer.byteLength(systemPrompt, 'utf8') + 64
  }
  const activeSections = new Map<string, string>()
  const activeTools = new Map<string, unknown>()

  for (const message of messages) {
    bytes += 96
    if (message.role === 'system') {
      if (message.sections) {
        for (const [key, val] of Object.entries(message.sections)) {
          if (val === null) activeSections.delete(key)
          else if (typeof val === 'string') activeSections.set(key, val)
        }
      }
      if (Array.isArray(message.toolsAdded)) {
        for (const tool of message.toolsAdded) {
          activeTools.set(tool.name, tool)
        }
      }
      if (Array.isArray(message.toolsRemoved)) {
        for (const ref of message.toolsRemoved) {
          activeTools.delete(ref.name)
        }
      }
    }
    if (typeof message.content === 'string') {
      bytes += Buffer.byteLength(message.content, 'utf8') + 32
      continue
    }
    for (const block of message.content) {
      if (block.type === 'image') {
        bytes += 128
      } else if (block.type === 'text') {
        bytes += Buffer.byteLength(block.text, 'utf8') + 32
      } else {
        try {
          bytes += Buffer.byteLength(JSON.stringify(block), 'utf8') + 16
        } catch {
          bytes += 128
        }
      }
    }
  }

  for (const sectionText of activeSections.values()) {
    bytes += Buffer.byteLength(sectionText, 'utf8') + 32
  }
  for (const tool of activeTools.values()) {
    try {
      bytes += Buffer.byteLength(JSON.stringify(tool), 'utf8') + 32
    } catch {
      bytes += 256
    }
  }
  return bytes
}

type HookContext = Parameters<HookApi['entries']>[3]

async function resolvePolicyForConversation(
  api: Partial<Pick<HookApi, 'snapshot' | 'conversationId' | 'models'>>,
  context: HookContext,
  getRoutePolicy: (resolved?: PiDurableResolvedModelContext) => PiDurableMediaPolicy
): Promise<PiDurableMediaPolicy> {
  const modelRef =
    api.snapshot && api.conversationId !== undefined
      ? (await api.snapshot(AgentDoc, api.conversationId, context))?.model
      : undefined
  const piModel = modelRef && api.models ? api.models.getModel(modelRef.provider, modelRef.modelId) : undefined
  return getRoutePolicy({ modelRef, piModel })
}

async function fetchBoundedActiveEntries(api: HookApi, context: HookContext): Promise<EntryRecord[]> {
  const descending: EntryRecord[] = []
  let latestHead: EntryRecord | undefined
  let cursor: Cursor | undefined
  let reachedHeadTarget = false

  do {
    const page = await api.entries({ order: 'descending' }, BOUNDED_ENTRY_SCAN_PAGE_SIZE, cursor, context)
    for (const entry of page.items) {
      if (latestHead === undefined && entry.head !== undefined) {
        latestHead = entry
      }
      descending.push(entry)
      if (latestHead !== undefined && entry.id <= latestHead.head!) {
        reachedHeadTarget = true
        break
      }
    }
    cursor = reachedHeadTarget ? undefined : page.next
  } while (cursor !== undefined)

  return descending.reverse()
}

export function createDurableMediaExtension(options: {
  getRoutePolicy: (resolved?: PiDurableResolvedModelContext) => PiDurableMediaPolicy
}): Extension {
  const observedActiveMedia = new Map<ConversationId, { bytes: number; images: number }>()

  const setObserved = (conversationId: ConversationId, totals: { bytes: number; images: number }): void => {
    observedActiveMedia.delete(conversationId)
    observedActiveMedia.set(conversationId, totals)
    if (observedActiveMedia.size > ACTIVE_MEDIA_TRACKER_LIMIT) {
      observedActiveMedia.delete(observedActiveMedia.keys().next().value!)
    }
  }

  return defineExtension({
    name: 'cherry.media',
    hooks: [
      hook(GenerationTask, {
        async beforeRequest(request, api, context) {
          const policy = await resolvePolicyForConversation(api, context, options.getRoutePolicy)
          const projected = await projectPiDurableRequestMessages(request.messages, policy)
          if (api?.conversationId) {
            setObserved(api.conversationId, countImageBlocksInMessages(projected))
          }
          return projected === request.messages ? undefined : { messages: projected }
        },
        async afterTools(assistant, results, api, context) {
          const policy = await resolvePolicyForConversation(api, context, options.getRoutePolicy)
          const observed = api.conversationId ? observedActiveMedia.get(api.conversationId) : undefined

          if (observed !== undefined && typeof api.entry === 'function') {
            const resultEntries = await Promise.all(results.map((id) => api.entry(id, context)))
            const added = countImageBlocksInMessages(resultEntries.flatMap((entry) => entry?.model ?? []))
            const nextTotals = { bytes: observed.bytes + added.bytes, images: observed.images + added.images }
            setObserved(api.conversationId, nextTotals)
            if (nextTotals.bytes <= policy.budget.highBytes && nextTotals.images <= policy.budget.highImages) {
              return undefined
            }
          }

          const entries = await fetchBoundedActiveEntries(api, context)
          const protectedEntryIds = new Set([assistant, ...results])
          const edits = await planPiDurableImageOffloadEdits(entries, {
            protectedEntryIds,
            budget: policy.budget
          })
          if (edits.length > 0) {
            if (api.conversationId) observedActiveMedia.delete(api.conversationId)
            return { tasks: [hookTask(imageOffloadTask, { editsJson: JSON.stringify(edits) })] }
          }

          if (api.conversationId) {
            const { active, resolvedMessages } = resolveActiveWindow(entries)
            let protectedStartIndex = active.findIndex((entry) => protectedEntryIds.has(entry.id))
            if (protectedStartIndex < 0) protectedStartIndex = Math.max(0, active.length - 1)
            const compactedTotals = await measureHistoricalCompactedImageBytes(resolvedMessages, protectedStartIndex)
            setObserved(api.conversationId, {
              bytes: compactedTotals.totalBytes,
              images: compactedTotals.totalImages
            })
          }
          return undefined
        }
      })
    ]
  })
}
