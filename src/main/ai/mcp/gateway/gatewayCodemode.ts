import type {
  CodemodeOutputItem,
  CodemodeResult,
  CodemodeSandbox,
  CodemodeStoreWrites,
  CodemodeTool
} from '@earendil-works/pi-codemode'
import type { DiscoveryCatalog } from '@earendil-works/pi-codemode/discovery'
import type { ParsedCodemodeSource } from '@earendil-works/pi-codemode/source'
import {
  type AudioContent,
  type CallToolResult,
  type ContentBlock,
  type EmbeddedResource,
  type ImageContent,
  type InputRequiredResult,
  isInputRequiredResult,
  type ResourceLink
} from '@modelcontextprotocol/server'

import { loggerService } from '@logger'
import { clampSurrogateBoundary } from '@shared/utils/text'

import { buildGatewayDiscoveryCatalog, GATEWAY_TOOL_INVOKE_NAME } from './metaTools'
import { loadPiCodemode, type PiCodemodeModules } from './piCodemodeLoader'
import type { GatewayInstructionSection, GatewayMappedTool } from './types'
import { DEFAULT_GATEWAY_MAX_TOTAL_TIMEOUT_MS, GatewayCallWaitTimer } from './waitTimer'

const logger = loggerService.withContext('GatewayCodemode')

const DEFAULT_CODEMODE_IDLE_TIMEOUT_MS = 60_000
const DEFAULT_CODEMODE_MEMORY_LIMIT_BYTES = 128 * 1024 * 1024
const DEFAULT_MAX_OUTPUT_TOKENS = 10_000
const MAX_OUTPUT_TOKENS_CEILING = 50_000
const CHARS_PER_TOKEN = 4
const MAX_OUTPUT_IMAGES = 8
const MAX_EMITTED_CONTENT_BLOCKS = 8
const MAX_EMITTED_CONTENT_TOTAL_CHARS = 8 * 1024 * 1024
const DEFAULT_MAX_STORE_TOTAL_CHARS = 1024 * 1024

export interface GatewayCodemodeExecutionHooks {
  readonly signal: AbortSignal
  readonly onWaitStart: () => void
  readonly onWaitEnd: () => void
  readonly onActivity: () => void
}

export interface RunGatewayCodemodeInput {
  readonly code: string
  readonly mappedTools: readonly GatewayMappedTool[]
  readonly instructionSections?: readonly GatewayInstructionSection[]
  readonly signal: AbortSignal
  readonly store?: Readonly<Record<string, unknown>>
  readonly onStoreWrites?: (writes: CodemodeStoreWrites) => void
  readonly idleTimeoutMs?: number
  readonly maxTotalTimeoutMs?: number
  readonly memoryLimitBytes?: number
  readonly registerSandbox?: (sandbox: CodemodeSandbox) => () => void
  readonly executeTool: (
    entry: GatewayMappedTool,
    args: Record<string, unknown>,
    hooks: GatewayCodemodeExecutionHooks
  ) => Promise<CallToolResult | InputRequiredResult>
}

function extractTextParts(result: CallToolResult): string[] {
  const parts: string[] = []
  for (const item of result.content ?? []) {
    if (item.type === 'text' && typeof item.text === 'string') {
      parts.push(item.text)
    }
  }
  return parts
}

function sanitizeAnnotations(raw: unknown): ImageContent['annotations'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const out: NonNullable<ImageContent['annotations']> = {}
  if (Array.isArray(record.audience)) {
    const audience = record.audience.filter(
      (entry): entry is 'user' | 'assistant' => entry === 'user' || entry === 'assistant'
    )
    if (audience.length > 0) out.audience = audience
  }
  if (typeof record.priority === 'number' && Number.isFinite(record.priority)) {
    out.priority = record.priority
  }
  if (typeof record.lastModified === 'string' && record.lastModified) {
    out.lastModified = record.lastModified
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function extractImageParts(result: CallToolResult): ImageContent[] {
  const parts: ImageContent[] = []
  for (const item of result.content ?? []) {
    if (item.type === 'image' && typeof item.data === 'string' && typeof item.mimeType === 'string') {
      const annotations = sanitizeAnnotations(item.annotations)
      parts.push({
        type: 'image',
        data: item.data,
        mimeType: item.mimeType,
        ...(annotations ? { annotations } : {})
      })
    }
  }
  return parts
}

function extractNonTextParts(result: CallToolResult): Exclude<ContentBlock, { type: 'text' }>[] {
  const parts: Exclude<ContentBlock, { type: 'text' }>[] = []
  for (const item of result.content ?? []) {
    if (item.type !== 'text') {
      parts.push(item)
    }
  }
  return parts
}

export interface NestedMixedToolResult {
  readonly text?: string
  readonly images?: readonly ImageContent[]
  readonly content: CallToolResult['content']
  readonly structuredContent?: unknown
}

type EmittedContentBlock = ImageContent | AudioContent | EmbeddedResource | ResourceLink

function validateEmittedContentBlock(raw: unknown): EmittedContentBlock {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('emitContent(block) expects an MCP content block object.')
  }
  const block = raw as Record<string, unknown>
  const type = block.type
  const annotations = sanitizeAnnotations(block.annotations)
  if (type === 'text') {
    throw new Error('Use text() or return for text output; emitContent() is for non-text MCP content blocks.')
  }
  if (type === 'image') {
    if (typeof block.data !== 'string' || !block.data || typeof block.mimeType !== 'string' || !block.mimeType) {
      throw new Error('emitContent(image) requires non-empty string `data` and `mimeType`.')
    }
    return { type: 'image', data: block.data, mimeType: block.mimeType, ...(annotations ? { annotations } : {}) }
  }
  if (type === 'audio') {
    if (typeof block.data !== 'string' || !block.data || typeof block.mimeType !== 'string' || !block.mimeType) {
      throw new Error('emitContent(audio) requires non-empty string `data` and `mimeType`.')
    }
    return { type: 'audio', data: block.data, mimeType: block.mimeType, ...(annotations ? { annotations } : {}) }
  }
  if (type === 'resource') {
    const resource = block.resource
    if (!resource || typeof resource !== 'object' || Array.isArray(resource)) {
      throw new Error('emitContent(resource) requires a `resource` object.')
    }
    const res = resource as Record<string, unknown>
    if (typeof res.uri !== 'string' || !res.uri) {
      throw new Error('emitContent(resource) requires a non-empty `resource.uri` string.')
    }
    const mimeType = typeof res.mimeType === 'string' && res.mimeType ? res.mimeType : undefined
    if (typeof res.text === 'string') {
      return {
        type: 'resource',
        resource: { uri: res.uri, text: res.text, ...(mimeType ? { mimeType } : {}) },
        ...(annotations ? { annotations } : {})
      }
    }
    if (typeof res.blob === 'string') {
      return {
        type: 'resource',
        resource: { uri: res.uri, blob: res.blob, ...(mimeType ? { mimeType } : {}) },
        ...(annotations ? { annotations } : {})
      }
    }
    throw new Error('emitContent(resource) requires either string `resource.text` or base64 `resource.blob`.')
  }
  if (type === 'resource_link') {
    if (typeof block.uri !== 'string' || !block.uri || typeof block.name !== 'string' || !block.name) {
      throw new Error('emitContent(resource_link) requires non-empty string `uri` and `name`.')
    }
    return {
      type: 'resource_link',
      uri: block.uri,
      name: block.name,
      ...(typeof block.title === 'string' ? { title: block.title } : {}),
      ...(typeof block.description === 'string' ? { description: block.description } : {}),
      ...(typeof block.mimeType === 'string' ? { mimeType: block.mimeType } : {}),
      ...(typeof block.size === 'number' && Number.isFinite(block.size) ? { size: block.size } : {}),
      ...(annotations ? { annotations } : {})
    }
  }
  throw new Error(
    `emitContent() supports MCP content block types "audio", "resource", "resource_link", and "image" (got ${JSON.stringify(type)}).`
  )
}

function unpackNestedToolResult(wireName: string, result: CallToolResult | InputRequiredResult): unknown {
  if (isInputRequiredResult(result)) {
    throw new Error(
      `Tool "${wireName}" requires interactive input_required continuation, which cannot suspend mid-script. Call it directly via ${GATEWAY_TOOL_INVOKE_NAME}({ name: "${wireName}", arguments: ... }).`
    )
  }
  if (result.isError === true) {
    const message = extractTextParts(result).join('\n').trim()
    throw new Error(message || `Tool ${wireName} failed`)
  }
  const textParts = extractTextParts(result)
  const imageParts = extractImageParts(result)
  const nonTextParts = extractNonTextParts(result)
  if (result.structuredContent !== undefined) {
    if (nonTextParts.length === 0) return result.structuredContent
    return {
      structuredContent: result.structuredContent,
      ...(textParts.length > 0 ? { text: textParts.join('\n') } : {}),
      ...(imageParts.length > 0 ? { images: imageParts } : {}),
      content: result.content
    } satisfies NestedMixedToolResult
  }
  if (textParts.length > 0 && nonTextParts.length === 0) {
    return textParts.join('\n')
  }
  if (textParts.length === 0 && nonTextParts.length === 1) {
    return nonTextParts[0]
  }
  if (textParts.length === 0 && nonTextParts.length > 1 && nonTextParts.length === imageParts.length) {
    return imageParts
  }
  if (nonTextParts.length > 0) {
    return {
      ...(textParts.length > 0 ? { text: textParts.join('\n') } : {}),
      ...(imageParts.length > 0 ? { images: imageParts } : {}),
      content: result.content
    } satisfies NestedMixedToolResult
  }
  if (Array.isArray(result.content) && result.content.length > 0) {
    return JSON.stringify(result.content)
  }
  return ''
}

function stringifyReturnValue(value: unknown): string {
  if (typeof value === 'string') return value
  return JSON.stringify(value, null, 2) ?? String(value)
}

function formatCodemodeError(result: Extract<CodemodeResult, { ok: false }>): string {
  const { error, calls } = result
  const head =
    error.kind === 'script'
      ? (error.stack ?? `${error.name ?? 'Error'}: ${error.message}`)
      : error.kind === 'timeout'
        ? `Script timed out: ${error.message}`
        : error.kind === 'aborted'
          ? `Script aborted: ${error.message}`
          : `Script sandbox failed: ${error.message}`
  const summary =
    calls.length === 0
      ? 'No tool calls were made.'
      : `Tool calls made before the failure (they are not undone): ${calls.map((c) => `${c.name} (${c.status})`).join(', ')}`
  return `${head}\n\n${summary}`
}

function truncateTextToBudget(text: string, maxTokens: number): string {
  const clampedTokens = Math.max(0, Math.min(MAX_OUTPUT_TOKENS_CEILING, maxTokens))
  const budgetChars = clampedTokens * CHARS_PER_TOKEN
  if (budgetChars === 0) return '[Output suppressed by max_output_tokens=0]'
  if (text.length <= budgetChars) return text
  const headChars = Math.floor(budgetChars / 2)
  const tailChars = budgetChars - headChars
  const head = text.slice(0, clampSurrogateBoundary(text, headChars))
  const tailStart = clampSurrogateBoundary(text, Math.max(head.length, text.length - tailChars))
  const tail = text.slice(tailStart)
  const removed = Math.max(0, text.length - head.length - tail.length)
  return `Warning: truncated output (original ~${Math.ceil(text.length / CHARS_PER_TOKEN)} tokens)\n\n${head}\n…${Math.ceil(removed / CHARS_PER_TOKEN)} tokens truncated…\n${tail}`
}

interface FormatCodemodeExtras {
  readonly nestedReturnedImages?: number
  readonly nestedReturnedOtherMedia?: number
  readonly emittedBlocks?: readonly EmittedContentBlock[]
}

function formatCodemodeCallResult(
  result: CodemodeResult,
  maxOutputTokens: number,
  extras: FormatCodemodeExtras = {}
): CallToolResult {
  const items: CodemodeOutputItem[] = [...result.output]
  if (result.ok && result.value !== undefined) {
    items.push({ type: 'text', text: stringifyReturnValue(result.value) })
  }

  const textBlocks: string[] = []
  const consoleLines: string[] = []
  const imageBlocks: ImageContent[] = []
  const emittedBlocks = extras.emittedBlocks ?? []
  let droppedImages = 0

  for (const item of items) {
    if (item.type === 'image') {
      if (imageBlocks.length < MAX_OUTPUT_IMAGES) {
        imageBlocks.push({ type: 'image', data: item.data, mimeType: item.mimeType })
      } else {
        droppedImages += 1
      }
    } else if (item.console) {
      consoleLines.push(item.text)
    } else {
      textBlocks.push(item.text)
    }
  }

  const emittedImageCount = imageBlocks.length + emittedBlocks.filter((block) => block.type === 'image').length
  const emittedOtherMediaCount = emittedBlocks.filter((block) => block.type !== 'image').length
  const nestedReturnedImages = extras.nestedReturnedImages ?? 0
  const nestedReturnedOtherMedia = extras.nestedReturnedOtherMedia ?? 0

  const sections: string[] = []
  if (textBlocks.length === 1) {
    sections.push(textBlocks[0])
  } else if (textBlocks.length > 1) {
    textBlocks.forEach((block, index) => {
      sections.push(`==> text ${index + 1}/${textBlocks.length} <==\n${block}`)
    })
  }
  if (consoleLines.length > 0) {
    sections.push(`<console_output>\n${consoleLines.join('\n')}\n</console_output>`)
  }
  if (droppedImages > 0) {
    sections.push(`[${droppedImages} additional image(s) omitted beyond the ${MAX_OUTPUT_IMAGES}-image limit]`)
  }
  if (result.ok && nestedReturnedImages > 0 && emittedImageCount === 0) {
    sections.push(
      `Note: nested tool call(s) returned ${nestedReturnedImages} image${nestedReturnedImages === 1 ? '' : 's'} that the script did not emit via image(block) or await emitContent(block). Pass each image block from result.images to image(block) (or await emitContent(block) for non-raster images like SVG) to return them.`
    )
  }
  if (result.ok && nestedReturnedOtherMedia > 0 && emittedOtherMediaCount === 0) {
    sections.push(
      `Note: nested tool call(s) returned ${nestedReturnedOtherMedia} non-text MCP content block${nestedReturnedOtherMedia === 1 ? '' : 's'} (audio/resource/resource_link) that the script did not emit. Pass blocks from result.content to await emitContent(block) (or call the tool directly via ${GATEWAY_TOOL_INVOKE_NAME}) to return them.`
    )
  }
  if (!result.ok) {
    sections.push(`Script error:\n${formatCodemodeError(result)}`)
  }

  const combinedText = sections.join('\n\n')
  const content: CallToolResult['content'] = []
  if (combinedText.length > 0) {
    content.push({ type: 'text', text: truncateTextToBudget(combinedText, maxOutputTokens) })
  } else if (imageBlocks.length === 0 && emittedBlocks.length === 0) {
    content.push({ type: 'text', text: result.ok ? '(script completed with no output)' : 'Script failed' })
  }
  content.push(...imageBlocks, ...emittedBlocks)

  return {
    ...(result.ok ? {} : { isError: true }),
    content
  }
}

/** Merge successful script `store()` writes into a session store while respecting the 1 MiB ceiling. */
export function applyCodemodeStoreWrites(
  current: Readonly<Record<string, unknown>> | undefined,
  writes: CodemodeStoreWrites,
  maxStoreTotalChars: number = DEFAULT_MAX_STORE_TOTAL_CHARS
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...current }
  for (const key of writes.delete) {
    delete next[key]
  }
  for (const [key, value] of Object.entries(writes.set)) {
    next[key] = value
  }
  const serialized = JSON.stringify(next)
  if (serialized && serialized.length > maxStoreTotalChars) {
    logger.warn('Ignoring codemode store writes that exceed total size budget', {
      size: serialized.length,
      limit: maxStoreTotalChars
    })
    return { ...current }
  }
  return next
}

function buildDiscoveryGlobals(
  discovery: PiCodemodeModules['discovery'],
  catalog: DiscoveryCatalog,
  onActivity: () => void
): CodemodeTool[] {
  return discovery.DISCOVERY_GLOBALS.map((globalName) => ({
    name: globalName,
    spread: true,
    execute: (rawArgs) => {
      onActivity()
      const args = Array.isArray(rawArgs) ? rawArgs : rawArgs === undefined ? [] : [rawArgs]
      return discovery.discover(catalog, globalName, args)
    }
  }))
}

/** Execute a gateway `codemode` script in an isolated QuickJS WASM sandbox with pause-aware timeouts. */
export async function runGatewayCodemode(input: RunGatewayCodemodeInput): Promise<CallToolResult> {
  const { codemode, discovery, source } = await loadPiCodemode()
  let parsed: ParsedCodemodeSource
  try {
    parsed = source.parseCodemodeSource(input.code)
  } catch (error) {
    const message = error instanceof source.CodemodeSourceError ? error.message : String(error)
    return { isError: true, content: [{ type: 'text', text: message }] }
  }

  const maxTotalTimeoutMs = input.maxTotalTimeoutMs ?? DEFAULT_GATEWAY_MAX_TOTAL_TIMEOUT_MS
  const requestedIdleMs = parsed.options.timeoutMs ?? input.idleTimeoutMs ?? DEFAULT_CODEMODE_IDLE_TIMEOUT_MS
  const effectiveIdleMs = Math.max(1, Math.min(maxTotalTimeoutMs, requestedIdleMs))
  const effectiveTotalMs = Math.max(maxTotalTimeoutMs, effectiveIdleMs)
  const maxOutputTokens = parsed.options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS

  const waitTimer = new GatewayCallWaitTimer({
    signal: input.signal,
    idleTimeoutMs: effectiveIdleMs,
    maxTotalTimeoutMs: effectiveTotalMs,
    label: 'codemode'
  })

  const catalog = buildGatewayDiscoveryCatalog(input.mappedTools, input.instructionSections)
  const emittedBlocks: EmittedContentBlock[] = []
  let emittedContentChars = 0
  const emitContentGlobal: CodemodeTool = {
    name: 'emitContent',
    description:
      'Emit a non-text MCP content block (audio, embedded resource, resource_link, or image such as SVG) directly into the codemode tool result.',
    signature:
      '(block: { type: "audio" | "resource" | "resource_link" | "image"; [key: string]: unknown }): Promise<void>',
    execute: (rawBlock) => {
      waitTimer.touch()
      const validated = validateEmittedContentBlock(rawBlock)
      if (emittedBlocks.length >= MAX_EMITTED_CONTENT_BLOCKS) {
        throw new Error(`emitContent() limit exceeded (maximum ${MAX_EMITTED_CONTENT_BLOCKS} blocks per script).`)
      }
      const blockSize = JSON.stringify(validated).length
      if (emittedContentChars + blockSize > MAX_EMITTED_CONTENT_TOTAL_CHARS) {
        throw new Error(
          `emitContent() payload budget exceeded (maximum ${MAX_EMITTED_CONTENT_TOTAL_CHARS} serialized characters per script).`
        )
      }
      emittedBlocks.push(validated)
      emittedContentChars += blockSize
      return undefined
    }
  }
  const globals = [...buildDiscoveryGlobals(discovery, catalog, () => waitTimer.touch()), emitContentGlobal]
  let nestedReturnedImages = 0
  let nestedReturnedOtherMedia = 0

  const tools: CodemodeTool[] = input.mappedTools.map((entry) => ({
    name: entry.wireName,
    description: entry.descriptor.tool.description ?? entry.descriptor.displayName ?? entry.descriptor.rawToolName,
    inputSchema: entry.descriptor.tool.inputSchema,
    ...(entry.descriptor.tool.outputSchema ? { outputSchema: entry.descriptor.tool.outputSchema } : {}),
    execute: async (rawArgs, toolCtx) => {
      waitTimer.touch()
      if (rawArgs !== undefined && rawArgs !== null && (typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
        throw new Error(`Tool ${entry.wireName} expects a JSON object argument.`)
      }
      const args = (rawArgs as Record<string, unknown> | undefined | null) ?? {}
      const result = await input.executeTool(entry, args, {
        signal: toolCtx.signal,
        onWaitStart: () => waitTimer.pause(),
        onWaitEnd: () => waitTimer.resume(),
        onActivity: () => waitTimer.touch()
      })
      waitTimer.touch()
      if (!isInputRequiredResult(result) && result.isError !== true) {
        const nonText = extractNonTextParts(result)
        for (const item of nonText) {
          if (item.type === 'image') nestedReturnedImages += 1
          else nestedReturnedOtherMedia += 1
        }
      }
      return unpackNestedToolResult(entry.wireName, result)
    }
  }))

  // Delegate timeout enforcement to GatewayCallWaitTimer so user approval and elicitation pause the idle clock.
  const sandbox = new codemode.CodemodeSandbox({
    tools,
    globals,
    timeoutMs: Number.POSITIVE_INFINITY,
    memoryLimitBytes: input.memoryLimitBytes ?? DEFAULT_CODEMODE_MEMORY_LIMIT_BYTES
  })
  const unregister = input.registerSandbox?.(sandbox)

  try {
    const result = await sandbox.execute(parsed.code, {
      signal: waitTimer.signal,
      timeoutMs: Number.POSITIVE_INFINITY,
      ...(input.store ? { store: input.store } : {})
    })
    if (result.ok && (Object.keys(result.storeWrites.set).length > 0 || result.storeWrites.delete.length > 0)) {
      input.onStoreWrites?.(result.storeWrites)
    }
    if (!result.ok && result.error.kind === 'aborted' && waitTimer.signal.aborted && !input.signal.aborted) {
      const reason = waitTimer.signal.reason
      const message = reason instanceof Error ? reason.message : String(reason ?? result.error.message)
      return formatCodemodeCallResult(
        {
          ...result,
          error: { kind: 'timeout', message }
        },
        maxOutputTokens,
        { nestedReturnedImages, nestedReturnedOtherMedia, emittedBlocks }
      )
    }
    return formatCodemodeCallResult(result, maxOutputTokens, {
      nestedReturnedImages,
      nestedReturnedOtherMedia,
      emittedBlocks
    })
  } finally {
    unregister?.()
    waitTimer.dispose()
    await sandbox.close().catch(() => undefined)
  }
}
