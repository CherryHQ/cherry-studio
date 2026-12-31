import {
  type CodemodeOutputItem,
  type CodemodeResult,
  CodemodeSandbox,
  type CodemodeStoreWrites,
  type CodemodeTool,
  MAX_STORE_TOTAL_CHARS
} from '@earendil-works/pi-codemode'
import { DISCOVERY_GLOBALS, discover, type DiscoveryCatalog } from '@earendil-works/pi-codemode/discovery'
import { CodemodeSourceError, parseCodemodeSource } from '@earendil-works/pi-codemode/source'
import { type CallToolResult, type InputRequiredResult, isInputRequiredResult } from '@modelcontextprotocol/server'

import { loggerService } from '@logger'
import { clampSurrogateBoundary } from '@shared/utils/text'

import { buildGatewayDiscoveryCatalog, GATEWAY_TOOL_INVOKE_NAME } from './metaTools'
import type { GatewayInstructionSection, GatewayMappedTool } from './types'
import { DEFAULT_GATEWAY_MAX_TOTAL_TIMEOUT_MS, GatewayCallWaitTimer } from './waitTimer'

const logger = loggerService.withContext('GatewayCodemode')

const DEFAULT_CODEMODE_IDLE_TIMEOUT_MS = 60_000
const DEFAULT_CODEMODE_MEMORY_LIMIT_BYTES = 128 * 1024 * 1024
const DEFAULT_MAX_OUTPUT_TOKENS = 10_000
const MAX_OUTPUT_TOKENS_CEILING = 50_000
const CHARS_PER_TOKEN = 4
const MAX_OUTPUT_IMAGES = 8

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

function extractImageParts(result: CallToolResult): Array<{ type: 'image'; data: string; mimeType: string }> {
  const parts: Array<{ type: 'image'; data: string; mimeType: string }> = []
  for (const item of result.content ?? []) {
    if (item.type === 'image' && typeof item.data === 'string' && typeof item.mimeType === 'string') {
      parts.push({ type: 'image', data: item.data, mimeType: item.mimeType })
    }
  }
  return parts
}

export interface NestedMixedToolResult {
  readonly text: string
  readonly images: readonly { readonly type: 'image'; readonly data: string; readonly mimeType: string }[]
  readonly content: CallToolResult['content']
  readonly structuredContent?: unknown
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
  if (result.structuredContent !== undefined) {
    if (imageParts.length === 0) return result.structuredContent
    return {
      structuredContent: result.structuredContent,
      ...(textParts.length > 0 ? { text: textParts.join('\n') } : {}),
      images: imageParts,
      content: result.content
    }
  }
  if (textParts.length > 0 && imageParts.length > 0) {
    return {
      text: textParts.join('\n'),
      images: imageParts,
      content: result.content
    } satisfies NestedMixedToolResult
  }
  if (textParts.length > 0) {
    return textParts.join('\n')
  }
  if (imageParts.length === 1) {
    return imageParts[0]
  }
  if (imageParts.length > 1) {
    return imageParts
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

function formatCodemodeCallResult(
  result: CodemodeResult,
  maxOutputTokens: number,
  nestedReturnedImages = 0
): CallToolResult {
  const items: CodemodeOutputItem[] = [...result.output]
  if (result.ok && result.value !== undefined) {
    items.push({ type: 'text', text: stringifyReturnValue(result.value) })
  }

  const textBlocks: string[] = []
  const consoleLines: string[] = []
  const imageBlocks: Array<{ type: 'image'; data: string; mimeType: string }> = []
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
  if (result.ok && nestedReturnedImages > 0 && imageBlocks.length === 0) {
    sections.push(
      `Note: nested tool call(s) returned ${nestedReturnedImages} image${nestedReturnedImages === 1 ? '' : 's'} that the script did not emit via image(block). Pass each image block from result.images to image(block) to return them.`
    )
  }
  if (!result.ok) {
    sections.push(`Script error:\n${formatCodemodeError(result)}`)
  }

  const combinedText = sections.join('\n\n')
  const content: CallToolResult['content'] = []
  if (combinedText.length > 0) {
    content.push({ type: 'text', text: truncateTextToBudget(combinedText, maxOutputTokens) })
  } else if (imageBlocks.length === 0) {
    content.push({ type: 'text', text: result.ok ? '(script completed with no output)' : 'Script failed' })
  }
  content.push(...imageBlocks)

  return {
    ...(result.ok ? {} : { isError: true }),
    content
  }
}

/** Merge successful script `store()` writes into a session store while respecting the 1 MiB ceiling. */
export function applyCodemodeStoreWrites(
  current: Readonly<Record<string, unknown>> | undefined,
  writes: CodemodeStoreWrites
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...current }
  for (const key of writes.delete) {
    delete next[key]
  }
  for (const [key, value] of Object.entries(writes.set)) {
    next[key] = value
  }
  const serialized = JSON.stringify(next)
  if (serialized && serialized.length > MAX_STORE_TOTAL_CHARS) {
    logger.warn('Ignoring codemode store writes that exceed total size budget', {
      size: serialized.length,
      limit: MAX_STORE_TOTAL_CHARS
    })
    return { ...current }
  }
  return next
}

function buildDiscoveryGlobals(catalog: DiscoveryCatalog, onActivity: () => void): CodemodeTool[] {
  return DISCOVERY_GLOBALS.map((globalName) => ({
    name: globalName,
    spread: true,
    execute: (rawArgs) => {
      onActivity()
      const args = Array.isArray(rawArgs) ? rawArgs : rawArgs === undefined ? [] : [rawArgs]
      return discover(catalog, globalName, args)
    }
  }))
}

/** Execute a gateway `codemode` script in an isolated QuickJS WASM sandbox with pause-aware timeouts. */
export async function runGatewayCodemode(input: RunGatewayCodemodeInput): Promise<CallToolResult> {
  let parsed: ReturnType<typeof parseCodemodeSource>
  try {
    parsed = parseCodemodeSource(input.code)
  } catch (error) {
    const message = error instanceof CodemodeSourceError ? error.message : String(error)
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
  const globals = buildDiscoveryGlobals(catalog, () => waitTimer.touch())
  let nestedReturnedImages = 0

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
        nestedReturnedImages += extractImageParts(result).length
      }
      return unpackNestedToolResult(entry.wireName, result)
    }
  }))

  // Delegate timeout enforcement to GatewayCallWaitTimer so user approval and elicitation pause the idle clock.
  const sandbox = new CodemodeSandbox({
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
        nestedReturnedImages
      )
    }
    return formatCodemodeCallResult(result, maxOutputTokens, nestedReturnedImages)
  } finally {
    unregister?.()
    waitTimer.dispose()
    await sandbox.close().catch(() => undefined)
  }
}
