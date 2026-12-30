import type { SharedV3ProviderMetadata } from '@ai-sdk/provider'

import { isPlainRecord, nonEmptyString } from '@shared/utils/type'

export type StandardContentPart =
  | { type: 'text'; text: string; state: 'done'; providerMetadata?: SharedV3ProviderMetadata }
  | { type: 'reasoning'; text: string; state: 'done'; providerMetadata?: SharedV3ProviderMetadata }
  | {
      type: 'file'
      mediaType: string
      url: string
      filename?: string
      providerMetadata?: SharedV3ProviderMetadata
    }

function filenameFromUri(uri: string | undefined): string | undefined {
  if (!uri) return undefined
  const clean = uri.split(/[?#]/, 1)[0]
  const segment = clean.split(/[/\\]/).filter(Boolean).at(-1)
  return segment || undefined
}

function formatResourceLinkMarkdown(block: Record<string, unknown>): string | undefined {
  const uri = nonEmptyString(block.uri)
  if (!uri) return undefined
  const label = nonEmptyString(block.title) ?? nonEmptyString(block.name) ?? uri
  const description = nonEmptyString(block.description)
  const link = `[${label}](${uri})`
  return description ? `${link}\n\n${description}` : link
}

function formatEmbeddedTextResource(resource: Record<string, unknown>): string | undefined {
  const text = typeof resource.text === 'string' ? resource.text : undefined
  if (text === undefined) return undefined
  const uri = nonEmptyString(resource.uri)
  if (!uri) return text
  const longestBacktickRun = Math.max(0, ...Array.from(text.matchAll(/`+/g), (match) => match[0].length))
  const fence = '`'.repeat(Math.max(3, longestBacktickRun + 1))
  return `\`${uri}\`\n\n${fence}\n${text}\n${fence}`
}

/** Merge consecutive text content blocks into a single block before rendering or emission. */
export function coalesceContentBlocks(blocks: readonly unknown[]): unknown[] {
  const merged: unknown[] = []
  for (const block of blocks) {
    const previous = merged.at(-1)
    if (
      isPlainRecord(previous) &&
      previous.type === 'text' &&
      typeof previous.text === 'string' &&
      isPlainRecord(block) &&
      block.type === 'text' &&
      typeof block.text === 'string'
    ) {
      merged[merged.length - 1] = { ...previous, text: previous.text + block.text }
      continue
    }
    merged.push(block)
  }
  return merged
}

function withFileReasoningMeta(
  providerMetadata: SharedV3ProviderMetadata | undefined,
  reasoning: boolean | undefined
): SharedV3ProviderMetadata | undefined {
  if (!reasoning) return providerMetadata
  const existingCherry =
    providerMetadata?.cherry && typeof providerMetadata.cherry === 'object' ? providerMetadata.cherry : {}
  return {
    ...providerMetadata,
    cherry: { ...existingCherry, reasoning: true }
  }
}

/**
 * Project a runtime/MCP ContentBlock (`text`, `image`, `audio`, `resource_link`, `resource`)
 * into a standard AI SDK part (`text`, `reasoning`, or `file`).
 */
export function projectContentBlockToStandardPart(
  block: unknown,
  options: { reasoning?: boolean; providerMetadata?: SharedV3ProviderMetadata } = {}
): StandardContentPart | undefined {
  if (!isPlainRecord(block) || typeof block.type !== 'string') return undefined
  const metaPatch = options.providerMetadata ? { providerMetadata: options.providerMetadata } : {}
  const fileMeta = withFileReasoningMeta(options.providerMetadata, options.reasoning)
  const fileMetaPatch = fileMeta ? { providerMetadata: fileMeta } : {}

  switch (block.type) {
    case 'text': {
      if (typeof block.text !== 'string') return undefined
      return {
        type: options.reasoning ? 'reasoning' : 'text',
        text: block.text,
        state: 'done',
        ...metaPatch
      }
    }
    case 'image': {
      const mimeType = nonEmptyString(block.mimeType) ?? 'image/png'
      const data = typeof block.data === 'string' ? block.data : undefined
      const uri = nonEmptyString(block.uri)
      const url = uri ?? (data !== undefined ? `data:${mimeType};base64,${data}` : undefined)
      if (!url) return undefined
      return { type: 'file', mediaType: mimeType, url, ...fileMetaPatch }
    }
    case 'audio': {
      const mimeType = nonEmptyString(block.mimeType) ?? 'audio/wav'
      const data = typeof block.data === 'string' ? block.data : undefined
      if (data === undefined) return undefined
      return { type: 'file', mediaType: mimeType, url: `data:${mimeType};base64,${data}`, ...fileMetaPatch }
    }
    case 'resource_link': {
      const markdown = formatResourceLinkMarkdown(block)
      if (!markdown) return undefined
      return {
        type: options.reasoning ? 'reasoning' : 'text',
        text: markdown,
        state: 'done',
        ...metaPatch
      }
    }
    case 'resource': {
      if (!isPlainRecord(block.resource)) return undefined
      const resource = block.resource
      const textMarkdown = formatEmbeddedTextResource(resource)
      if (textMarkdown !== undefined) {
        return {
          type: options.reasoning ? 'reasoning' : 'text',
          text: textMarkdown,
          state: 'done',
          ...metaPatch
        }
      }
      if (typeof resource.blob === 'string') {
        const mimeType = nonEmptyString(resource.mimeType) ?? 'application/octet-stream'
        const filename = filenameFromUri(nonEmptyString(resource.uri))
        return {
          type: 'file',
          mediaType: mimeType,
          url: `data:${mimeType};base64,${resource.blob}`,
          ...(filename && { filename }),
          ...fileMetaPatch
        }
      }
      return undefined
    }
    default:
      return undefined
  }
}

export function projectContentBlocksToStandardParts(
  blocks: readonly unknown[],
  options: { reasoning?: boolean; providerMetadata?: SharedV3ProviderMetadata } = {}
): StandardContentPart[] {
  const parts: StandardContentPart[] = []
  for (const block of coalesceContentBlocks(blocks)) {
    const projected = projectContentBlockToStandardPart(block, options)
    if (projected) parts.push(projected)
  }
  return parts
}
