/**
 * Capability-aware message shaping: drop audio/video a model can't accept before
 * it reaches the provider. Images are gated earlier by attachment routing: legacy
 * images remain capability-gated, while first-party non-vision images become OCR
 * text or a deliberate native fallback that must reach the provider.
 *
 * Modality support is **model-intrinsic** (a model is vision/video/audio-capable
 * regardless of which `@ai-sdk/*` adapter or endpoint it routes through), so this
 * keys on model predicates — unlike message *shape* (alternation etc.), which is
 * adapter-determined. The renderer already gates new audio/video attachments by
 * capability, but history is replayed from the DB unfiltered, so switching models
 * would otherwise send unsupported audio/video → provider error.
 */

import type { ImagePart, ModelMessage, ToolResultPart, UIMessage } from 'ai'

import { mcpModelContent } from '@main/ai/mcp/toolResult'
import {
  hasInlineToolMedia,
  hasPersistedToolMediaRef,
  inlineToolAudioSchema,
  inlineToolImageSchema,
  inlineToolResourceBlobSchema,
  inlineToolVideoSchema,
  persistedToolAudioRefSchema,
  persistedToolImageRefSchema,
  persistedToolResourceBlobSchema,
  persistedToolVideoRefSchema
} from '@shared/ai/toolMediaRef'
import type { Model } from '@shared/data/types/model'
import { hasMcpAppResult } from '@shared/types/mcpApp'
import { isAudioModel, isVideoModel, isVisionModel } from '@shared/utils/model'

import type { TokenDialect } from '../tokens/dialect'
import { isAutomationObservationToolText, PRESERVE_IMAGE_GEOMETRY_OPTION } from './outboundMediaBudget'

export interface MediaCapabilities {
  image: boolean
  video: boolean
  audio: boolean
}

/** All-accepting — used as the safe default when capabilities are unknown. */
export const ALL_MEDIA: MediaCapabilities = { image: true, video: true, audio: true }

export function resolveMediaCapabilities(model: Model): MediaCapabilities {
  return { image: isVisionModel(model), video: isVideoModel(model), audio: isAudioModel(model) }
}

const NO_MEDIA: MediaCapabilities = { image: false, video: false, audio: false }

/**
 * Media a tool result can carry to this wire+model. OpenAI-style wires (openai, ollama)
 * have no media slot in tool messages — the SDK JSON-stringifies `{type:'content'}` outputs,
 * so an image there would ride as unreadable base64 text. Gate it to the omitted-media note
 * instead, even for vision models; other wires fall back to the model's own capabilities.
 */
export function resolveToolResultMediaCapabilities(caps: MediaCapabilities, dialect: TokenDialect): MediaCapabilities {
  return dialect === 'openai' || dialect === 'ollama' ? NO_MEDIA : caps
}

type GatedModality = keyof MediaCapabilities

/** Image routing is already complete; only video/audio still need gating here. */
function gatedModality(mediaType: string): GatedModality | undefined {
  if (mediaType.startsWith('video/')) return 'video'
  if (mediaType.startsWith('audio/')) return 'audio'
  return undefined
}

/** The placeholder that replaces a modality the model can't accept. */
function omittedMediaNote(modality: GatedModality): string {
  return `[${modality} attachment omitted: this model does not accept ${modality} input]`
}

/**
 * Replace audio/video `file` parts the model can't accept with a text note.
 *
 * Replacing in place (vs. dropping) keeps the turn non-empty and tells the model
 * an attachment was there, without depending on the coalesce/empty-assistant
 * rules to clean up after a deletion. Images have already been handled by
 * `prepareChatMessages`; other files (e.g. PDFs) are a separate concern. Operates
 * on UIMessages before conversion.
 */
export function stripUnsupportedMedia<T extends UIMessage = UIMessage>(messages: T[], caps: MediaCapabilities): T[] {
  return messages.map((message) => {
    if (!message.parts?.length) return message
    let changed = false
    const parts = message.parts.map((part) => {
      if (part.type !== 'file') return part
      const modality = gatedModality(part.mediaType)
      if (!modality || caps[modality]) return part
      changed = true
      return { type: 'text', text: omittedMediaNote(modality) }
    })
    return changed ? { ...message, parts } : message
  })
}

/** A single item in a tool-result `{type:'content'}` output. */
type ToolResultContentItem = Extract<ToolResultPart['output'], { type: 'content' }>['value'][number]

/** Modality of a tool-result content item, or `undefined` when it isn't gated media. */
function itemModality(item: ToolResultContentItem): GatedModality | undefined {
  switch (item.type) {
    case 'image-data':
    case 'image-url':
    case 'image-file-id':
      return 'image'
    case 'media':
    case 'file-data':
      return gatedModality(item.mediaType)
    default:
      return undefined
  }
}

/**
 * Capability-gate media embedded in tool-result `{type:'content'}` outputs — the sibling of
 * {@link stripUnsupportedMedia}, which only handles top-level `file` parts. Runs on
 * `ModelMessage[]` after conversion (the stable SDK shape); replaces each image/video/audio
 * item the model can't accept with a text note, preserving references when nothing changes.
 */
export function gateToolResultMedia(messages: ModelMessage[], caps: MediaCapabilities): ModelMessage[] {
  return messages.map((message) => {
    if (message.role !== 'tool') return message
    let messageChanged = false
    const content = message.content.map((part) => {
      if (part.type !== 'tool-result' || part.output.type !== 'content') return part
      let changed = false
      const value = part.output.value.map((item) => {
        const modality = itemModality(item)
        if (!modality || caps[modality]) return item
        changed = true
        return { type: 'text' as const, text: omittedMediaNote(modality) }
      })
      if (!changed) return part
      messageChanged = true
      return { ...part, output: { ...part.output, value } }
    })
    return messageChanged ? { ...message, content } : message
  })
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function unwrapRecognizedMediaNode(item: unknown): unknown {
  if (isObjectRecord(item) && item.type === 'content' && 'content' in item && isObjectRecord(item.content)) {
    return item.content
  }
  return item
}

function toContentItemFromUnformattedBlock(rawItem: unknown): ToolResultContentItem {
  const item = unwrapRecognizedMediaNode(rawItem)
  const image = inlineToolImageSchema.safeParse(item).data
  if (image) return { type: 'image-data', data: image.data, mediaType: image.mimeType }

  const audio = inlineToolAudioSchema.safeParse(item).data
  if (audio) return { type: 'file-data', data: audio.data, mediaType: audio.mimeType }

  const video = inlineToolVideoSchema.safeParse(item).data
  if (video) return { type: 'file-data', data: video.data, mediaType: video.mimeType }

  const resourceBlob = inlineToolResourceBlobSchema.safeParse(item).data
  if (resourceBlob) {
    const mime = resourceBlob.resource.mimeType || 'application/octet-stream'
    return {
      type: 'text',
      text: `[Resource: ${mime}, uri=${resourceBlob.resource.uri} — the model cannot see this content]`
    }
  }

  const persistedImage = persistedToolImageRefSchema.safeParse(item).data
  if (persistedImage)
    return { type: 'text', text: `[Image: ${persistedImage.mimeType} — the model cannot see this content]` }

  const persistedAudio = persistedToolAudioRefSchema.safeParse(item).data
  if (persistedAudio)
    return { type: 'text', text: `[Audio: ${persistedAudio.mimeType} — the model cannot see this content]` }

  const persistedVideo = persistedToolVideoRefSchema.safeParse(item).data
  if (persistedVideo)
    return { type: 'text', text: `[Video: ${persistedVideo.mimeType} — the model cannot see this content]` }

  const persistedResource = persistedToolResourceBlobSchema.safeParse(item).data
  if (persistedResource) {
    const mime = persistedResource.resource.mimeType || persistedResource.resource.blobRef.mimeType
    return {
      type: 'text',
      text: `[Resource: ${mime}, uri=${persistedResource.resource.uri} — the model cannot see this content]`
    }
  }

  if (isObjectRecord(item) && item.type === 'text' && typeof item.text === 'string') {
    return { type: 'text', text: item.text }
  }
  if (
    isObjectRecord(item) &&
    item.type === 'resource' &&
    isObjectRecord(item.resource) &&
    typeof item.resource.uri === 'string' &&
    typeof item.resource.text === 'string'
  ) {
    const filtered = { ...item, _meta: undefined, resource: { ...item.resource, _meta: undefined } }
    const value = rawItem !== item && isObjectRecord(rawItem) ? { ...rawItem, content: filtered } : filtered
    return { type: 'text', text: JSON.stringify(value) }
  }
  return { type: 'text', text: typeof rawItem === 'string' ? rawItem : JSON.stringify(rawItem) }
}

const IGNORED_UNFORMATTED_ENVELOPE_KEYS = new Set(['content', 'structuredContent', 'isError', '_meta', 'metadata'])

function tagObservationContentItems(items: ToolResultContentItem[]): ToolResultContentItem[] {
  if (!items.some((item) => item.type === 'text' && isAutomationObservationToolText(item.text))) return items
  return items.map((item) =>
    item.type === 'image-data' ? { ...item, providerOptions: withPreservedImageGeometry(item.providerOptions) } : item
  )
}

function unformattedMediaContent(raw: unknown): ToolResultContentItem[] {
  if (!isObjectRecord(raw) || !Array.isArray(raw.content)) {
    return tagObservationContentItems((Array.isArray(raw) ? raw : [raw]).map(toContentItemFromUnformattedBlock))
  }

  const content = mcpModelContent({
    content: raw.content.map(toContentItemFromUnformattedBlock),
    structuredContent: raw.structuredContent
  })
  // Non-standard tool results can carry business fields alongside the MCP envelope.
  const extraFields = Object.entries(raw).filter(
    ([key, value]) => !IGNORED_UNFORMATTED_ENVELOPE_KEYS.has(key) && value !== undefined
  )
  const resolved = extraFields.length
    ? mcpModelContent({ content, structuredContent: Object.fromEntries(extraFields) })
    : content
  return tagObservationContentItems(resolved)
}

/**
 * Project a stored `tool_exec` App result for the provider when no live
 * `tool_exec` formatter ran — e.g. Code Mode was disabled after the cell ran,
 * so the current request exposes no `tool_exec` and the SDK would otherwise
 * JSON-serialize the stored outer output verbatim. The stored output keeps
 * its promoted App metadata for the UI (app card + launch), but that
 * `_meta`/`metadata` (app reference + invocation args) is private: it must
 * never reach the provider at either the promoted top level or nested under
 * `result`. Mirrors `tool_exec`'s own replay fallback (same content
 * projection, captured logs ahead of the result); without a content array
 * both levels are stripped and the remaining shape is kept as JSON.
 */
function toolExecAppModelOutput(rawValue: unknown): ToolResultPart['output'] | undefined {
  if (!isObjectRecord(rawValue)) return undefined
  const nested = isObjectRecord(rawValue.result) ? rawValue.result : undefined
  if (!hasMcpAppResult(rawValue) && !(nested !== undefined && hasMcpAppResult(nested))) return undefined

  const logs = Array.isArray(rawValue.logs)
    ? rawValue.logs.filter((entry): entry is string => typeof entry === 'string')
    : []
  const prefix = logs.length > 0 ? `logs:\n${logs.join('\n')}` : undefined
  // Prefer the promoted top-level content over the retained nested copy:
  // the promoted copy sits in the recognized media position hydration and
  // the outbound media budget actually process (externalize → hydrate →
  // compact/omit), while the copy under `result` is invisible to that
  // traversal (it stops at the top-level `content` array). Projecting the
  // nested copy would re-expand an inline image the budget had already
  // omitted or compacted in the promoted copy. Synthesize the source from
  // the promoted envelope only — passing the whole outer record would leak
  // the nested `result` (App metadata included) as an extra field.
  const promoted =
    Array.isArray(rawValue.content) && rawValue.content.length > 0
      ? { content: rawValue.content, structuredContent: rawValue.structuredContent }
      : undefined
  const source =
    promoted ??
    (nested !== undefined && Array.isArray(nested.content)
      ? nested
      : Array.isArray(rawValue.content)
        ? { content: rawValue.content, structuredContent: rawValue.structuredContent }
        : undefined)
  if (source !== undefined) {
    const items = unformattedMediaContent(source)
    if (items.every((item) => item.type === 'text')) {
      const text = items.map((item) => item.text).join('\n')
      return { type: 'text', value: prefix !== undefined ? `${prefix}\n${text}` : text }
    }
    return {
      type: 'content',
      value: prefix !== undefined ? [{ type: 'text', text: prefix }, ...items] : items
    }
  }

  const { content: _content, structuredContent: _structured, _meta, metadata: _metadata, ...rest } = rawValue
  const safeResult = nested !== undefined ? omitAppEnvelopeMetadata(nested) : rest.result
  const value: Record<string, unknown> = { ...rest }
  if (nested !== undefined) value.result = safeResult
  return {
    type: 'json',
    value: stripAppEnvelopeMetadata(value) as Extract<ToolResultPart['output'], { type: 'json' }>['value']
  }
}

function omitAppEnvelopeMetadata(result: Record<string, unknown>): Record<string, unknown> {
  const { _meta, metadata: _metadata, ...rest } = result
  return rest
}

/**
 * Recursively drop `_meta`/`metadata` from records carrying an MCP App
 * envelope — the source-less fallback above already stripped the outer and
 * `result` levels, this covers deeper carriers (e.g. a deferred skeleton).
 */
function stripAppEnvelopeMetadata(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripAppEnvelopeMetadata)
  if (!isObjectRecord(value)) return value
  const stripSelf = hasMcpAppResult(value)
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (stripSelf && (key === '_meta' || key === 'metadata')) continue
    out[key] = stripAppEnvelopeMetadata(entry)
  }
  return out
}

/**
 * Absent tools skip toModelOutput. Convert inline media, persisted references and
 * hydration placeholders to text or content without exposing the tool envelope.
 */
export function normalizeUnformattedToolMediaOutputs(
  messages: ModelMessage[],
  normalizedMediaToolCallIds?: ReadonlySet<string>
): ModelMessage[] {
  return messages.map((message) => {
    if (message.role !== 'tool') return message
    let messageChanged = false
    const content = message.content.map((part) => {
      if (part.type !== 'tool-result' || part.output.type !== 'json') return part
      const rawValue = part.output.value
      // Unconditional `tool_exec` App sanitization: when the live tool ran
      // its formatter the output here is already text/content (or a
      // formatter projection without App metadata), and when it didn't —
      // Code Mode disabled since the cell ran — this is the only barrier
      // keeping the stored promoted/nested App metadata off the wire.
      if (part.toolName === 'tool_exec') {
        const appOutput = toolExecAppModelOutput(rawValue)
        if (appOutput !== undefined) {
          messageChanged = true
          return { ...part, output: appOutput }
        }
      }
      if (
        !hasInlineToolMedia(rawValue) &&
        !hasPersistedToolMediaRef(rawValue) &&
        !normalizedMediaToolCallIds?.has(part.toolCallId)
      ) {
        return part
      }

      const value = unformattedMediaContent(rawValue)
      messageChanged = true
      if (value.every((item) => item.type === 'text')) {
        return { ...part, output: { type: 'text' as const, value: value.map((item) => item.text).join('\n') } }
      }
      return { ...part, output: { type: 'content' as const, value } }
    })
    return messageChanged ? { ...message, content } : message
  })
}

function withPreservedImageGeometry(
  providerOptions: ImagePart['providerOptions']
): NonNullable<ImagePart['providerOptions']> {
  return {
    ...providerOptions,
    cherry: { ...providerOptions?.cherry, [PRESERVE_IMAGE_GEOMETRY_OPTION]: true }
  }
}

/**
 * OpenAI-style tool messages have no image slot. When the model itself supports vision, move
 * base64 tool-result images into one synthetic user message after the complete contiguous tool
 * result run; keeping the run intact preserves multi-tool call/result adjacency.
 */
export function routeToolResultMedia(
  messages: ModelMessage[],
  modelCaps: MediaCapabilities,
  toolResultCaps: MediaCapabilities
): ModelMessage[] {
  if (toolResultCaps.image || !modelCaps.image) return gateToolResultMedia(messages, toolResultCaps)

  let changed = false
  const out: ModelMessage[] = []
  let pendingParts: Array<{ type: 'text'; text: string } | ImagePart> = []

  const flushImages = () => {
    if (pendingParts.length === 0) return
    out.push({ role: 'user', content: pendingParts, providerOptions: { cherry: { toolResultMedia: true } } })
    pendingParts = []
  }

  messages.forEach((message, index) => {
    if (message.role !== 'tool') {
      flushImages()
      out.push(message)
      return
    }

    let messageChanged = false
    const content = message.content.map((part) => {
      if (part.type !== 'tool-result' || part.output.type !== 'content') return part
      // Automation observation screenshots are coordinate-bearing; keep that provenance when relocating images.
      const preservesImageGeometry = part.output.value.some(
        (item) => item.type === 'text' && isAutomationObservationToolText(item.text)
      )
      let partChanged = false
      let imageIndex = 0
      const value = part.output.value.map((item) => {
        if (item.type !== 'image-data') return item
        const anchor = `[tool-result attachment call_id=${JSON.stringify(part.toolCallId)} image=${++imageIndex}]`
        const itemPreservesGeometry =
          preservesImageGeometry || item.providerOptions?.cherry?.[PRESERVE_IMAGE_GEOMETRY_OPTION] === true
        const imageProviderOptions = itemPreservesGeometry
          ? withPreservedImageGeometry(item.providerOptions)
          : item.providerOptions
        pendingParts.push(
          { type: 'text', text: anchor },
          {
            type: 'image',
            image: item.data,
            mediaType: item.mediaType,
            ...(imageProviderOptions && { providerOptions: imageProviderOptions })
          }
        )
        partChanged = true
        return {
          type: 'text' as const,
          text: `${anchor} (${item.mediaType}): attached in the following user message`
        }
      })
      if (!partChanged) return part
      messageChanged = true
      return { ...part, output: { ...part.output, value } }
    })
    if (messageChanged) {
      changed = true
      out.push({ ...message, content })
    } else {
      out.push(message)
    }

    if (messages[index + 1]?.role !== 'tool') flushImages()
  })

  return gateToolResultMedia(changed ? out : messages, toolResultCaps)
}
