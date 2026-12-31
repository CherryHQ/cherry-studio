import { open, readFile, stat } from 'node:fs/promises'

import type { ToolExecutionApi, ToolRegistration } from '@earendil-works/pi-durable'
import type {
  createBashTool,
  createEditTool,
  createPowerShellTool,
  createReadTool,
  createWriteTool,
  EditToolDetails
} from '@earendil-works/pi-durable/tools'

const DEFAULT_SHELL_MAX_BYTES = 50 * 1024
const DEFAULT_SHELL_MAX_LINES = 2000
const MAX_CAPTURE_OVERHEAD_BYTES = 64 * 1024
const MAX_FULL_SPILL_READ_BYTES = 4 * 1024 * 1024
const LARGE_SPILL_HEAD_SLICE_BYTES = 256 * 1024
const LARGE_SPILL_TAIL_SLICE_BYTES = 512 * 1024
const EDIT_DIFF_SNIPPET_CHARS = 3_000

const ESCAPE_SEQUENCE_RE =
  // oxlint-disable-next-line no-control-regex -- intentionally strips ANSI CSI/OSC/ESC sequences
  /\x1b[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\x1b[\x20-\x2f]*[\x30-\x7e]/g
// Matches @earendil-works/chord sanitizeOutput control chars while leaving \t and \n intact (\r is collapsed first).
// oxlint-disable-next-line no-control-regex -- intentionally strips non-printable control bytes
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\ufff9-\ufffb]/g

const PATH_ALIASES: Record<string, string> = {
  file_path: 'path',
  filePath: 'path',
  filename: 'path',
  file: 'path',
  absolute_path: 'path'
}

const READ_ALIASES: Record<string, string> = {
  ...PATH_ALIASES,
  start_line: 'offset',
  startLine: 'offset',
  line: 'offset',
  lines: 'limit',
  max_lines: 'limit',
  maxLines: 'limit'
}

const WRITE_ALIASES: Record<string, string> = {
  ...PATH_ALIASES,
  contents: 'content',
  text: 'content',
  data: 'content'
}

const EDIT_ENTRY_ALIASES: Record<string, string> = {
  old_string: 'oldText',
  new_string: 'newText',
  old_str: 'oldText',
  new_str: 'newText',
  old: 'oldText',
  new: 'newText'
}

const SHELL_BASE_ALIASES: Record<string, string> = {
  cmd: 'command',
  script: 'command',
  timeout_seconds: 'timeout',
  timeoutSeconds: 'timeout',
  timeout_sec: 'timeout'
}

const SHELL_BACKGROUND_ALIASES: Record<string, string> = {
  runInBackground: 'run_in_background',
  background: 'run_in_background'
}

const NUMERIC_STRING_RE = /^-?\d+(?:\.\d+)?$/
const POSITIVE_NUMERIC_STRING_RE = /^\d+(?:\.\d+)?$/

type ReadTool = ReturnType<typeof createReadTool>
type WriteTool = ReturnType<typeof createWriteTool>
type EditTool = ReturnType<typeof createEditTool>
type ShellTool = ReturnType<typeof createBashTool> | ReturnType<typeof createPowerShellTool>

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function aliasArgs(args: unknown, map: Record<string, string>): unknown {
  if (!isPlainRecord(args)) return args
  const out: Record<string, unknown> = { ...args }
  for (const [from, to] of Object.entries(map)) {
    if (!(from in out)) continue
    if (!(to in out) || out[to] === undefined) out[to] = out[from]
    delete out[from]
  }
  return out
}

function coerceNumericString(record: Record<string, unknown>, key: string, pattern: RegExp): void {
  const value = record[key]
  if (typeof value === 'string' && pattern.test(value)) {
    record[key] = Number(value)
  }
}

function requireArgs(
  tool: string,
  args: unknown,
  params: Record<string, string>,
  required: readonly string[]
): unknown {
  if (!isPlainRecord(args)) return args
  const missing = required.filter((name) => args[name] === undefined)
  if (missing.length === 0) return args
  const unknown = Object.keys(args).filter((key) => !(key in params))
  const expected = Object.entries(params)
    .map(([name, desc]) => `${name} (${desc}${required.includes(name) ? ', required' : ', optional'})`)
    .join(', ')
  throw new Error(
    `${tool}: missing required argument ${missing.map((m) => `"${m}"`).join(', ')}.` +
      (unknown.length ? ` Unknown argument ${unknown.map((u) => `"${u}"`).join(', ')}.` : '') +
      ` ${tool} takes: ${expected}.`
  )
}

export function countLines(text: string): number {
  if (text === '') return 0
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`
}

function formatByteLimit(bytes: number): string {
  return bytes % 1024 === 0 && bytes >= 1024 ? `${bytes / 1024}KB` : formatByteSize(bytes)
}

/**
 * Strip ANSI escape sequences and collapse terminal carriage-return progress bars (`\r`), keeping
 * the final overwritten frame of each line while preserving CRLF line breaks.
 */
export function collapseCarriageReturns(text: string): string {
  const noAnsi = text.includes('\x1b') ? text.replace(ESCAPE_SEQUENCE_RE, '') : text
  const normalized = noAnsi.includes('\r')
    ? noAnsi
        .replace(/\r\n/g, '\n')
        .split('\n')
        .map((line) => {
          if (!line.includes('\r')) return line
          const parts = line.split('\r')
          for (let i = parts.length - 1; i >= 0; i--) {
            if (parts[i] !== '') return parts[i]
          }
          return ''
        })
        .join('\n')
    : noAnsi
  return normalized.replace(CONTROL_CHARS_RE, '')
}

/** Slice the longest prefix of `text` whose UTF-8 byte length is at most `maxBytes` without splitting code points. */
function sliceUtf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text === '') return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const buf = Buffer.from(text, 'utf8')
  let end = Math.min(maxBytes, buf.length)
  // Step back over any incomplete trailing UTF-8 sequence.
  if (end < buf.length && (buf[end] & 0xc0) === 0x80) {
    while (end > 0 && (buf[end - 1] & 0xc0) === 0x80) end--
    if (end > 0) end--
  }
  return buf.subarray(0, end).toString('utf8')
}

/** Slice the longest suffix of `text` whose UTF-8 byte length is at most `maxBytes` without splitting code points. */
function sliceUtf8Suffix(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text === '') return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const buf = Buffer.from(text, 'utf8')
  let start = Math.max(0, buf.length - maxBytes)
  // Advance past UTF-8 continuation bytes so decoding starts on a full code point.
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++
  return buf.subarray(start).toString('utf8')
}

function collectHeadLines(
  lines: readonly string[],
  maxBytes: number,
  maxLines: number
): { text: string; count: number; cutInsideLine: boolean } {
  if (lines.length === 0 || maxBytes <= 0 || maxLines <= 0) return { text: '', count: 0, cutInsideLine: false }
  const picked: string[] = []
  let bytes = 0
  for (let i = 0; i < lines.length && picked.length < maxLines; i++) {
    const line = lines[i]
    const cost = Buffer.byteLength(line, 'utf8') + (picked.length > 0 ? 1 : 0)
    if (bytes + cost > maxBytes) break
    picked.push(line)
    bytes += cost
  }
  if (picked.length > 0) return { text: picked.join('\n'), count: picked.length, cutInsideLine: false }
  const sliced = sliceUtf8Prefix(lines[0], maxBytes)
  return { text: sliced, count: sliced === '' ? 0 : 1, cutInsideLine: sliced !== '' }
}

function collectTailLines(
  lines: readonly string[],
  minIndex: number,
  maxBytes: number,
  maxLines: number
): { text: string; count: number; cutInsideLine: boolean } {
  if (lines.length <= minIndex || maxBytes <= 0 || maxLines <= 0) return { text: '', count: 0, cutInsideLine: false }
  const picked: string[] = []
  let bytes = 0
  for (let i = lines.length - 1; i >= minIndex && picked.length < maxLines; i--) {
    const line = lines[i]
    const cost = Buffer.byteLength(line, 'utf8') + (picked.length > 0 ? 1 : 0)
    if (bytes + cost > maxBytes) break
    picked.push(line)
    bytes += cost
  }
  if (picked.length > 0) {
    picked.reverse()
    return { text: picked.join('\n'), count: picked.length, cutInsideLine: false }
  }
  const sliced = sliceUtf8Suffix(lines[lines.length - 1], maxBytes)
  return { text: sliced, count: sliced === '' ? 0 : 1, cutInsideLine: sliced !== '' }
}

function buildOmissionMarker(
  omittedChars: number,
  firstOmitted: number,
  lastOmitted: number,
  totalLines: number,
  fullPath?: string
): string {
  const where = fullPath
    ? ` Full output (${totalLines} lines): ${fullPath}. Use read with offset/limit, or search with grep -n PATTERN ${fullPath}.`
    : ''
  return `[... ${omittedChars} chars omitted (lines ${firstOmitted}-${Math.max(firstOmitted, lastOmitted)} of ${totalLines}).${where} ...]`
}

function buildLargeSpillMarker(omittedBytes: number, totalBytes: number, fullPath: string): string {
  return `[... ~${formatByteSize(omittedBytes)} omitted of ${formatByteSize(totalBytes)} total. Full output: ${fullPath}. Use read with offset/limit, or search with grep -n PATTERN ${fullPath}. ...]`
}

/**
 * Truncate long output keeping 1/3 head and 2/3 tail on line boundaries, strictly within both
 * `maxBytes` (UTF-8 bytes) and `maxLines` so downstream harness bounds never re-truncate it.
 */
export function truncateMiddleOutput(
  text: string,
  options: { maxBytes: number; maxLines: number; fullPath?: string }
): { text: string; truncated: boolean } {
  const { maxBytes, maxLines, fullPath } = options
  const totalBytes = Buffer.byteLength(text, 'utf8')
  const totalLines = countLines(text)
  if (totalBytes <= maxBytes && totalLines <= maxLines) {
    return { text, truncated: false }
  }

  const hadTrailingNewline = text.endsWith('\n')
  const lines = text === '' ? [] : (hadTrailingNewline ? text.slice(0, -1) : text).split('\n')

  const worstMarker = buildOmissionMarker(text.length, totalLines, totalLines, totalLines, fullPath)
  const markerReserveBytes = Buffer.byteLength(worstMarker, 'utf8') + 3 // surrounding newlines + optional trailing \n
  if (markerReserveBytes >= maxBytes || maxLines <= 2) {
    return { text: sliceUtf8Prefix(worstMarker, maxBytes), truncated: true }
  }

  const contentMaxBytes = maxBytes - markerReserveBytes
  const contentMaxLines = maxLines - 1
  const headMaxBytes = Math.floor(contentMaxBytes / 3)
  const tailMaxBytes = contentMaxBytes - headMaxBytes
  const headMaxLines = Math.max(1, Math.floor(contentMaxLines / 3))
  const tailMaxLines = Math.max(1, contentMaxLines - headMaxLines)

  const head = collectHeadLines(lines, headMaxBytes, headMaxLines)
  const tailMinIndex = head.cutInsideLine && lines.length === 1 ? 0 : head.count
  const tail = collectTailLines(lines, tailMinIndex, tailMaxBytes, tailMaxLines)

  const omittedChars = Math.max(0, text.length - head.text.length - tail.text.length)
  const firstOmitted = head.cutInsideLine ? 1 : Math.min(totalLines, head.count + 1)
  const lastOmitted = tail.cutInsideLine ? totalLines : Math.max(firstOmitted, totalLines - tail.count)
  const marker = buildOmissionMarker(omittedChars, firstOmitted, lastOmitted, totalLines, fullPath)

  let joined = [head.text, marker, tail.text].filter((part) => part !== '').join('\n')
  if (hadTrailingNewline && Buffer.byteLength(joined, 'utf8') + 1 <= maxBytes) {
    joined += '\n'
  }
  return { text: joined, truncated: true }
}

/** Decode a raw file prefix cleanly without a broken trailing multi-byte UTF-8 sequence. */
function decodeUtf8Prefix(buf: Buffer): string {
  let end = buf.length
  if (end > 0) {
    let trailingContinuations = 0
    while (end - 1 - trailingContinuations >= 0 && (buf[end - 1 - trailingContinuations] & 0xc0) === 0x80) {
      trailingContinuations++
    }
    const leadIndex = end - 1 - trailingContinuations
    if (leadIndex >= 0) {
      const lead = buf[leadIndex]
      const expectedLength = lead < 0x80 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : 4
      if (trailingContinuations + 1 < expectedLength) end = leadIndex
    }
  }
  return buf.subarray(0, end).toString('utf8')
}

/** Decode a raw file suffix cleanly without leading UTF-8 continuation bytes. */
function decodeUtf8Suffix(buf: Buffer): string {
  let start = 0
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++
  return buf.subarray(start).toString('utf8')
}

async function readShapedSpillFile(
  spillPath: string,
  limits: { maxBytes: number; maxLines: number }
): Promise<{ text: string; truncated: boolean } | undefined> {
  try {
    const info = await stat(spillPath)
    if (info.size <= MAX_FULL_SPILL_READ_BYTES) {
      const raw = await readFile(spillPath, 'utf8')
      const cleaned = collapseCarriageReturns(raw)
      return truncateMiddleOutput(cleaned, { ...limits, fullPath: spillPath })
    }

    const headRead = Math.min(LARGE_SPILL_HEAD_SLICE_BYTES, Math.floor(info.size / 3))
    const tailRead = Math.min(LARGE_SPILL_TAIL_SLICE_BYTES, info.size - headRead)
    const headBuf = Buffer.allocUnsafe(headRead)
    const tailBuf = Buffer.allocUnsafe(tailRead)
    const handle = await open(spillPath, 'r')
    try {
      const first = await handle.read(headBuf, 0, headRead, 0)
      const last = await handle.read(tailBuf, 0, tailRead, info.size - tailRead)
      const headRaw = collapseCarriageReturns(decodeUtf8Prefix(headBuf.subarray(0, first.bytesRead)))
      const tailRaw = collapseCarriageReturns(decodeUtf8Suffix(tailBuf.subarray(0, last.bytesRead)))

      const worstMarker = buildLargeSpillMarker(info.size, info.size, spillPath)
      const markerReserveBytes = Buffer.byteLength(worstMarker, 'utf8') + 3
      if (markerReserveBytes >= limits.maxBytes || limits.maxLines <= 2) {
        return { text: sliceUtf8Prefix(worstMarker, limits.maxBytes), truncated: true }
      }

      const contentMaxBytes = limits.maxBytes - markerReserveBytes
      const contentMaxLines = limits.maxLines - 1
      const headMaxBytes = Math.floor(contentMaxBytes / 3)
      const tailMaxBytes = contentMaxBytes - headMaxBytes
      const headMaxLines = Math.max(1, Math.floor(contentMaxLines / 3))
      const tailMaxLines = Math.max(1, contentMaxLines - headMaxLines)

      const headLines = headRaw === '' ? [] : (headRaw.endsWith('\n') ? headRaw.slice(0, -1) : headRaw).split('\n')
      if (headLines.length > 1 && !headRaw.endsWith('\n')) headLines.pop()
      const tailLines = tailRaw === '' ? [] : (tailRaw.endsWith('\n') ? tailRaw.slice(0, -1) : tailRaw).split('\n')
      if (tailLines.length > 1 && info.size > tailRead) tailLines.shift()

      const head = collectHeadLines(headLines, headMaxBytes, headMaxLines)
      const tail = collectTailLines(tailLines, 0, tailMaxBytes, tailMaxLines)
      const omittedBytes = Math.max(
        0,
        info.size - Buffer.byteLength(head.text, 'utf8') - Buffer.byteLength(tail.text, 'utf8')
      )
      const marker = buildLargeSpillMarker(omittedBytes, info.size, spillPath)
      const joined = [head.text, marker, tail.text].filter((part) => part !== '').join('\n')
      return { text: joined, truncated: true }
    } finally {
      await handle.close()
    }
  } catch {
    return undefined
  }
}

function extractPatchHunks(patch: string): string {
  const match = /^@@ /m.exec(patch)
  const hunks = match ? patch.slice(match.index) : patch
  return hunks.replace(/\n+$/, '')
}

function truncateDiffSnippet(diff: string, filePath: string, limit = EDIT_DIFF_SNIPPET_CHARS): string {
  if (diff.length <= limit) return diff
  let cut = diff.lastIndexOf('\n', limit)
  if (cut <= Math.floor(limit / 2)) {
    cut = limit
    // Keep UTF-16 surrogate pairs whole when cutting inside a long line.
    const prev = diff.charCodeAt(cut - 1)
    if (prev >= 0xd800 && prev <= 0xdbff) cut--
  }
  return `${diff.slice(0, cut)}\n[... diff truncated; read ${filePath} to see the rest]`
}

export function formatEditDiffOutput(
  filePath: string,
  editCount: number,
  details: EditToolDetails | undefined
): string | undefined {
  const header = `Edited ${filePath} (${editCount} replacement${editCount === 1 ? '' : 's'}).`
  if (details?.diffTruncated && details.diffSummary) {
    return `${header} ${details.diffSummary}`
  }
  const raw =
    typeof details?.patch === 'string' && details.patch.length > 0
      ? extractPatchHunks(details.patch)
      : typeof details?.diff === 'string' && details.diff.length > 0
        ? details.diff.replace(/\n+$/, '')
        : undefined
  if (!raw) return undefined
  return `${header} Changed lines (- old, + new):\n${truncateDiffSnippet(raw, filePath)}`
}

export function wrapPiReadTool<T extends ReadTool>(tool: T): T {
  const basePrepare = tool.prepareArguments
  return {
    ...tool,
    prepareArguments(args) {
      const aliased = aliasArgs(args, READ_ALIASES)
      if (isPlainRecord(aliased)) {
        coerceNumericString(aliased, 'offset', NUMERIC_STRING_RE)
        coerceNumericString(aliased, 'limit', NUMERIC_STRING_RE)
      }
      const prepared = basePrepare ? basePrepare(aliased) : aliased
      return requireArgs(
        tool.name,
        prepared,
        { path: 'string', offset: 'first line, 1-based', limit: 'number of lines' },
        ['path']
      )
    }
  }
}

export function wrapPiWriteTool<T extends WriteTool>(tool: T): T {
  const basePrepare = tool.prepareArguments
  return {
    ...tool,
    prepareArguments(args) {
      const aliased = aliasArgs(args, WRITE_ALIASES)
      const prepared = basePrepare ? basePrepare(aliased) : aliased
      return requireArgs(tool.name, prepared, { path: 'string', content: 'string' }, ['path', 'content'])
    },
    async execute(args, api, context) {
      const result = await tool.execute(args, api, context)
      if ('kind' in result || result.isError) return result
      const content = typeof args.content === 'string' ? args.content : ''
      const lines = countLines(content)
      const bytes = Buffer.byteLength(content, 'utf8')
      return {
        ...result,
        output: [
          {
            type: 'text' as const,
            text: `Wrote ${args.path} (${lines} line${lines === 1 ? '' : 's'}, ${bytes} byte${bytes === 1 ? '' : 's'}).`
          }
        ]
      }
    }
  }
}

export function wrapPiEditTool<T extends EditTool>(tool: T): T {
  const basePrepare = tool.prepareArguments
  const description = tool.description.includes('changed lines')
    ? tool.description
    : `${tool.description} The result shows the changed lines.`
  return {
    ...tool,
    description,
    prepareArguments(args) {
      if (!isPlainRecord(args)) return basePrepare ? basePrepare(args) : args
      const out = aliasArgs(args, { ...PATH_ALIASES, ...EDIT_ENTRY_ALIASES }) as Record<string, unknown>
      if (typeof out.edits === 'string') {
        try {
          const parsed = JSON.parse(out.edits)
          if (Array.isArray(parsed) || isPlainRecord(parsed)) out.edits = parsed
        } catch {
          // Leave malformed JSON for base/schema validation to report.
        }
      }
      if (Array.isArray(out.edits)) {
        out.edits = out.edits.map((entry) => aliasArgs(entry, EDIT_ENTRY_ALIASES))
      } else if (isPlainRecord(out.edits)) {
        out.edits = aliasArgs(out.edits, EDIT_ENTRY_ALIASES)
      }
      const prepared = basePrepare ? basePrepare(out) : out
      return requireArgs(tool.name, prepared, { path: 'string', edits: 'list of {oldText, newText}' }, [
        'path',
        'edits'
      ])
    },
    async execute(args, api, context) {
      const result = await tool.execute(args, api, context)
      if ('kind' in result || result.isError) return result
      const editCount = Array.isArray(args.edits) ? args.edits.length : 1
      const formatted = formatEditDiffOutput(args.path, editCount, result.details)
      if (!formatted) return result
      return {
        ...result,
        output: [{ type: 'text' as const, text: formatted }]
      }
    }
  }
}

function extractSpillPathFromDiagnostic(code: string | undefined, message: string): string | undefined {
  if (code === 'full_output' && message.startsWith('Full output: ')) {
    return message.slice('Full output: '.length)
  }
  if (code === 'output_snapshot' && message.startsWith('Output before backgrounding: ')) {
    return message.slice('Output before backgrounding: '.length)
  }
  return undefined
}

function updateShellDescription(description: string, maxLines: number, maxBytes: number): string {
  return description.replace(
    /The output you see is truncated to last \d+ lines or [^\s)]+ \(whichever is hit first\)\./,
    `The output you see is truncated to keep the start (1/3) and end (2/3) within ${maxLines} lines or ${formatByteLimit(maxBytes)} (whichever is hit first).`
  )
}

export function wrapPiShellTool<T extends ShellTool>(tool: T): T {
  const basePrepare = tool.prepareArguments
  const maxBytes = tool.outputLimits?.maxBytes ?? DEFAULT_SHELL_MAX_BYTES
  const maxLines = tool.outputLimits?.maxLines ?? DEFAULT_SHELL_MAX_LINES
  const properties = isPlainRecord(tool.parameters.properties) ? tool.parameters.properties : {}
  const hasBackground = 'run_in_background' in properties
  const hasSandboxOverride = 'dangerouslyDisableSandbox' in properties
  const aliases = hasBackground ? { ...SHELL_BASE_ALIASES, ...SHELL_BACKGROUND_ALIASES } : SHELL_BASE_ALIASES
  const expectedParams: Record<string, string> = {
    command: 'string',
    timeout: 'seconds',
    ...(hasBackground ? { run_in_background: 'boolean' } : {}),
    ...(hasSandboxOverride ? { dangerouslyDisableSandbox: 'boolean' } : {})
  }

  return {
    ...tool,
    description: updateShellDescription(tool.description, maxLines, maxBytes),
    prepareArguments(args) {
      const aliased = aliasArgs(args, aliases)
      if (isPlainRecord(aliased)) {
        coerceNumericString(aliased, 'timeout', POSITIVE_NUMERIC_STRING_RE)
      }
      const prepared = basePrepare ? basePrepare(aliased) : aliased
      return requireArgs(tool.name, prepared, expectedParams, ['command'])
    },
    async execute(args, api, context) {
      const captureLimit = maxBytes + MAX_CAPTURE_OVERHEAD_BYTES
      let captured = ''
      let capturedBytes = 0
      let capturedComplete = true
      let sawOutput = false
      let diagnosticSpillPath: string | undefined

      const wrappedApi = new Proxy(api, {
        get(target, property) {
          if (property === 'output') {
            return (chunk: string | Uint8Array, skipped?: Parameters<ToolExecutionApi['output']>[1]) => {
              sawOutput = true
              if (skipped !== undefined) {
                capturedComplete = false
                return target.output(chunk, skipped)
              }
              if (typeof chunk === 'string') {
                if (capturedComplete) {
                  const bytes = Buffer.byteLength(chunk, 'utf8')
                  if (capturedBytes + bytes <= captureLimit) {
                    captured += chunk
                    capturedBytes += bytes
                  } else {
                    capturedComplete = false
                    captured = ''
                  }
                }
                // Collapse intra-chunk carriage returns so live output and timeout partials stay clean.
                const forwarded = chunk.includes('\r') ? collapseCarriageReturns(chunk) : chunk
                return target.output(forwarded)
              }
              capturedComplete = false
              return target.output(chunk)
            }
          }
          if (property === 'diagnostic') {
            return (diagnostic: Parameters<ToolExecutionApi['diagnostic']>[0]) => {
              const maybePath = extractSpillPathFromDiagnostic(diagnostic.code, diagnostic.message)
              if (maybePath) diagnosticSpillPath = maybePath
              return target.diagnostic(diagnostic)
            }
          }
          const value = Reflect.get(target, property, target)
          return typeof value === 'function' ? value.bind(target) : value
        }
      })

      const result = await tool.execute(args, wrappedApi, context)
      if ('kind' in result || result.output !== undefined) return result

      const structured = isPlainRecord(result.structuredOutput) ? result.structuredOutput : undefined
      const spillPath =
        (typeof structured?.fullOutputPath === 'string' ? structured.fullOutputPath : undefined) ??
        (typeof structured?.outputSnapshotPath === 'string' ? structured.outputSnapshotPath : undefined) ??
        diagnosticSpillPath

      let shaped = spillPath ? await readShapedSpillFile(spillPath, { maxBytes, maxLines }) : undefined
      if (!shaped) {
        const rawText = sawOutput && capturedComplete ? captured : api.retainedOutput().text
        shaped = truncateMiddleOutput(collapseCarriageReturns(rawText), { maxBytes, maxLines, fullPath: spillPath })
      }

      return {
        ...result,
        output: shaped.text === '' ? [] : [{ type: 'text' as const, text: shaped.text }]
      }
    }
  }
}

export function wrapPiCodingTools(tools: readonly ToolRegistration[]): ToolRegistration[] {
  return tools.map((tool) => {
    switch (tool.name) {
      case 'read':
        return wrapPiReadTool(tool as ReadTool)
      case 'write':
        return wrapPiWriteTool(tool as WriteTool)
      case 'edit':
        return wrapPiEditTool(tool as EditTool)
      case 'bash':
      case 'powershell':
        return wrapPiShellTool(tool as ShellTool)
      default:
        return tool
    }
  })
}
