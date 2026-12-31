import { createHash } from 'node:crypto'

import type { TerminalBlockRead, TerminalBlockSummary, TerminalSourcePoint } from '@shared/types/terminal'

import type { GhosttyTerminalCore } from '../ghostty/GhosttyTerminalCore'
import type { ShellIntegrationEvent } from './ShellIntegration'

const VERIFICATION_LIMIT = 64 * 1024

interface VerificationSegment {
  anchor: string
  fingerprint: string
  suffixHashes: string[]
  verifiedInHistory?: boolean
}

interface Block {
  summary: TerminalBlockSummary
  startedMonoMs: number
  outputRevision: number
  endInclusive: boolean
  commandFingerprint?: string
  verification?: VerificationSegment[]
}
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
const metadata = (value: string | undefined): string | null =>
  value !== undefined && Buffer.byteLength(value) <= 8192 && size(value) <= 8192 ? value : null
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const samePoint = (first: TerminalSourcePoint | null, second: TerminalSourcePoint | null) =>
  first?.x === second?.x && first?.y === second?.y

function suffixHashes(text: string): string[] {
  const hashes: string[] = []
  for (const line of text.split('\n').reverse()) hashes.push(hash(`${JSON.stringify(line)}:${hashes.at(-1) ?? ''}`))
  return hashes
}

/** Metadata and tracked anchors only; text remains in the authoritative core. */
export class TerminalBlockIndex {
  private readonly blocks: Block[] = []
  private sequence = 0
  private prompt: string | null = null
  private cwd: string | null = null
  private active: Block | null = null
  private pendingCommand: string | undefined
  revision = 0
  private verifiedMutation = -1
  private lastDimensions?: { cols: number; rows: number }

  constructor(
    private readonly core: GhosttyTerminalCore,
    private readonly resourceId: string
  ) {}

  submitted(command: string): void {
    this.pendingCommand = command
  }

  get currentCommand(): string | null {
    return this.active?.summary.command ?? null
  }

  written(): void {
    if (this.active) this.active.summary.contentRevision++
  }

  boundary(event: Exclude<ShellIntegrationEvent, { kind: 'ready' }>): void {
    this.verifiedMutation = -1
    if (event.kind === 'unknown') {
      if (this.active) {
        this.active.summary.status = 'unknown'
        this.active.summary.timing = null
        this.active.summary.reliable = false
        this.active.summary.contentRevision++
        this.active = null
        this.revision++
      }
      this.pendingCommand = undefined
      return
    }
    if (this.core.isAlternateScreen()) return
    if (event.kind === 'prompt') {
      if (this.active) {
        const block = this.active
        this.core.track(`${block.summary.id}:end`)
        block.summary.end = this.core.anchorPoint(`${block.summary.id}:end`)
        block.endInclusive = this.isCursorEndInclusive(block)
        block.summary.status = 'completed'
        block.summary.timing = { kind: 'completed', durationMs: performance.now() - block.startedMonoMs }
        block.summary.exitCode = event.exitCode
        block.summary.contentRevision++
        this.revision++
        const output = this.core.anchorPoint(`${block.summary.id}:output`)
        const end = block.summary.end
        block.summary.outputEmpty = !!(output && end && this.format(output, end, 1, block.endInclusive) === '')
        block.summary.reliable = !!(output && end && (output.y < end.y || (output.y === end.y && output.x <= end.x)))
        if (block.summary.reliable && output && end && (!samePoint(output, end) || block.endInclusive)) {
          const origin = this.core.viewportPointToScreen(0, 0)?.y ?? 0
          const prompt = this.core.anchorPoint(`${block.summary.id}:prompt`) ?? output
          const from = { x: prompt.y >= origin ? prompt.x : 0, y: Math.max(prompt.y, origin) }
          block.verification = this.buildVerification(block, from, end)
          if (!block.verification.length) block.summary.reliable = false
        }
        this.active = null
      } else if (this.prompt) {
        this.cwd = metadata(event.cwd)
        this.core.track(this.prompt)
        this.summaries()
        return
      }
      this.cwd = metadata(event.cwd)
      if (this.prompt) this.core.dropAnchor(this.prompt)
      this.prompt = `${this.resourceId}:prompt`
      this.core.track(this.prompt)
      this.pendingCommand = undefined
      this.summaries()
    } else {
      if (!this.prompt || this.active) return
      const id = `${this.resourceId}:${++this.sequence}`
      const prompt = this.core.anchorPoint(this.prompt)
      if (prompt) this.core.track(`${id}:prompt`, prompt)
      this.core.track(`${id}:output`)
      const output = this.core.anchorPoint(`${id}:output`)
      const commandText = prompt && output ? this.format(prompt, output, 64 * 1024) : null
      const block: Block = {
        startedMonoMs: performance.now(),
        outputRevision: this.core.revision,
        endInclusive: false,
        commandFingerprint: commandText === null ? undefined : hash(commandText),
        summary: {
          outputEmpty: false,
          id,
          contentRevision: 1,
          command: metadata(this.pendingCommand ?? event.command),
          cwd: this.cwd,
          status: 'running',
          timing: { kind: 'running', startedAt: Date.now() },
          exitCode: null,
          reliable: false,
          prompt,
          output,
          end: null
        }
      }
      this.blocks.push(block)
      this.active = block
      this.core.dropAnchor(this.prompt)
      this.prompt = null
      this.pendingCommand = undefined
      this.revision++
      while (this.blocks.length > 256 || size(this.blocks.map((value) => value.summary)) > 256 * 1024) {
        const retired = this.blocks.find((value) => value !== this.active)
        if (!retired) break
        this.remove(retired)
      }
    }
  }

  summaries(): TerminalBlockSummary[] {
    if (this.core.isAlternateScreen()) return []
    if (this.verifiedMutation === this.core.revision) return this.blocks.map((block) => ({ ...block.summary }))
    this.verifiedMutation = this.core.revision
    try {
      this.core.scrollToBottom()
      const origin = this.core.viewportPointToScreen(0, 0)?.y ?? 0
      const dimensions = this.core.dimensions()
      const resized = dimensions.cols !== this.lastDimensions?.cols || dimensions.rows !== this.lastDimensions?.rows
      this.lastDimensions = dimensions
      for (const block of [...this.blocks]) {
        const value = block.summary
        const prompt = this.core.anchorPoint(`${value.id}:prompt`)
        const output = this.core.anchorPoint(`${value.id}:output`)
        const end = value.status === 'running' ? this.core.cursorPoint() : this.core.anchorPoint(`${value.id}:end`)
        const endInclusive = value.status === 'running' ? this.isCursorEndInclusive(block) : block.endInclusive
        const outputGone = (!output && !end) || (!endInclusive && samePoint(output ?? { x: 0, y: 0 }, end))
        if (
          block !== this.active &&
          ((!prompt && outputGone) ||
            (prompt &&
              output &&
              output.y >= origin &&
              block.commandFingerprint !== undefined &&
              block.commandFingerprint !== hash(this.format(prompt, output, 64 * 1024) ?? '\0')))
        ) {
          this.remove(block)
          continue
        }
        const moved = !samePoint(value.prompt, prompt) || !samePoint(value.output, output)
        const ended = !samePoint(value.end, end) || block.endInclusive !== endInclusive
        if (moved || ended) value.contentRevision++
        // A running end follows every write; frames carry it, so views need not list all blocks again.
        if (moved || (ended && value.status !== 'running')) this.revision++
        value.prompt = prompt
        value.output = output
        value.end = end
        block.endInclusive = endInclusive
        if (value.reliable && block.verification && end) {
          for (const [i, segment] of block.verification.entries()) {
            const start = this.core.anchorPoint(segment.anchor)
            const next = block.verification[i + 1]
            const stop = next ? this.core.anchorPoint(next.anchor) : end
            if (!start && (block.verification.length === 1 || !stop || samePoint(stop, { x: 0, y: 0 }))) continue
            const inHistory =
              !!stop && (stop.y < origin || (stop.y === origin && stop.x === 0 && (!!next || !endInclusive)))
            if (inHistory && segment.verifiedInHistory && !resized) continue
            const text = stop && this.format(start ?? { x: 0, y: 0 }, stop, VERIFICATION_LIMIT, !next && endInclusive)
            const valid =
              text !== null &&
              (start
                ? hash(text) === segment.fingerprint
                : suffixHashes(text).at(-1) === segment.suffixHashes[text.split('\n').length - 1])
            if (valid) {
              segment.verifiedInHistory = inHistory
              continue
            }
            value.reliable = false
            value.contentRevision++
            this.revision++
            break
          }
        }
      }
      return this.blocks.map((block) => ({ ...block.summary }))
    } finally {
      this.core.scrollToBottom()
    }
  }

  read(blockId: string, part: 'command' | 'output' | 'block', exact?: number): TerminalBlockRead {
    const summary = this.summaries().find((block) => block.id === blockId)
    if (!summary) return { kind: 'unavailable' }
    if (exact !== undefined && exact !== summary.contentRevision) return { kind: 'stale' }
    const partial: Extract<TerminalBlockRead, { kind: 'content' }>['partial'] = []
    if (summary.command === null || summary.cwd === null) partial.push('metadata')
    if (part === 'command')
      return summary.command === null
        ? { kind: 'unavailable' }
        : { kind: 'content', block: summary, text: summary.command, partial, mapping: [] }
    if (!summary.end || (summary.status !== 'running' && !summary.reliable)) return { kind: 'unavailable' }
    const end = summary.end
    const { endInclusive } = this.blocks.find((block) => block.summary.id === blockId)!
    if (!summary.output) partial.push('history')
    let start = summary.output ?? { x: 0, y: 0 }
    let text = this.format(start, end, 40 * 1024, endInclusive)
    if (text === null) {
      partial.push('size')
      let low = start.y,
        high = end.y
      while (low < high) {
        const middle = Math.floor((low + high) / 2)
        if (this.format({ x: 0, y: middle }, end, 40 * 1024, endInclusive) === null) low = middle + 1
        else high = middle
      }
      start = { x: 0, y: low }
      text = this.format(start, end, 40 * 1024, endInclusive) ?? ''
    }
    if (!summary.prompt && !partial.includes('history')) partial.push('history')
    const mapping: Extract<TerminalBlockRead, { kind: 'content' }>['mapping'] = []
    const output = text
    let mapped = '',
      mappingBytes = 0,
      pendingSpaces = 0
    try {
      const cols = this.core.dimensions().cols
      const lastCell = this.lastCell(end, endInclusive)
      scan: for (let y = start.y; y <= lastCell.y;) {
        const rows = this.core.sourceRows(y, Math.min(128, lastCell.y - y + 1))
        if (!rows.length) break
        for (const row of rows) {
          if (y > lastCell.y) break
          const first = y === start.y ? start.x : 0
          const last = y === lastCell.y ? lastCell.x + 1 : cols
          const cells = row.cells.slice(first, last)
          for (let x = 0; x < cells.length; x++) {
            const cell = cells[x]
            if (cell.wide === 2 || cell.wide === 3) continue
            const value = cell.text || ' '
            const offset = mapped.length + pendingSpaces
            const spanEnd = offset + value.length
            // Ghostty emits deferred blanks only when more content follows on the logical line.
            if (value === ' ') pendingSpaces++
            else {
              if (spanEnd > output.length) {
                mapping.length = 0
                break scan
              }
              mapped += ' '.repeat(pendingSpaces) + value
              pendingSpaces = 0
            }
            if (spanEnd > output.length) continue
            const span = {
              start: offset,
              end: spanEnd,
              from: { x: first + x, y },
              to: { x: Math.min(cols - 1, first + x + Number(cell.wide === 1 || cells[x + 1]?.wide === 2)), y }
            }
            const spanBytes = size(span)
            if (mappingBytes + spanBytes < 8192) {
              mapping.push(span)
              mappingBytes += spanBytes
            }
          }
          if (!row.wrapsToNext || y === lastCell.y) {
            while (mapping.length && mapping[mapping.length - 1].end > mapped.length) {
              mappingBytes -= size(mapping.pop())
            }
            pendingSpaces = 0
            if (y < lastCell.y) mapped += '\n'
          }
          y++
          if (mapped.length > output.length) break scan
        }
      }
    } finally {
      this.core.scrollToBottom()
    }
    if (mapped !== output) mapping.length = 0
    const prefixFor = () =>
      part === 'block'
        ? `${JSON.stringify({ cwd: summary.cwd, status: summary.status, exitCode: summary.exitCode, commandAvailable: summary.command !== null, partial })}\n${summary.command ?? ''}\n`
        : ''
    let prefix = prefixFor()
    for (const span of mapping) {
      span.start += prefix.length
      span.end += prefix.length
    }
    const result: Extract<TerminalBlockRead, { kind: 'content' }> = {
      kind: 'content',
      block: summary,
      text: prefix + output,
      partial,
      mapping
    }
    while (size(result) > 60 * 1024 && result.mapping.length) result.mapping.pop()
    if (size(result) > 60 * 1024) {
      if (!result.partial.includes('size')) result.partial.push('size')
      prefix = prefixFor()
      result.mapping = []
      let segments = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(output)].map(
        (value) => value.segment
      )
      let tail = output
      while (size({ ...result, text: prefix + tail }) > 60 * 1024 && segments.length) {
        segments = segments.slice(Math.max(1, Math.floor(segments.length / 8)))
        tail = segments.join('')
      }
      result.text = prefix + tail
    }
    return result
  }

  searchSnapshot(blockId: string): TerminalBlockRead {
    const read = this.read(blockId, 'output')
    if (read.kind !== 'content') return read
    read.partial = read.partial.filter((reason) => reason !== 'metadata')
    const { prompt, output } = read.block
    if (!prompt || !output) return read
    const cols = this.core.dimensions().cols
    if ((output.y - prompt.y + 1) * cols > 64 * 1024) {
      if (!read.partial.includes('size')) read.partial.push('size')
      return read
    }
    let command = '',
      bytes = 0,
      mappingBytes = 0
    const mapping: typeof read.mapping = []
    try {
      for (let y = prompt.y; y <= output.y;) {
        const rows = this.core.sourceInputRows(y, Math.min(128, output.y - y + 1))
        if (!rows.length) break
        for (const row of rows) {
          const first = y === prompt.y ? prompt.x : 0,
            last = y === output.y ? output.x : cols
          for (let x = first; x < last; x++) {
            const cell = row.cells[x]
            if (!row.input[x] || cell.wide === 2 || cell.wide === 3) continue
            const value = cell.text || ' '
            bytes += Buffer.byteLength(value)
            if (bytes > 8192) break
            const span = {
              start: command.length,
              end: command.length + value.length,
              from: { x, y },
              to: { x: Math.min(cols - 1, x + Number(cell.wide === 1 || row.cells[x + 1]?.wide === 2)), y }
            }
            if (mappingBytes + size(span) < 8192) {
              mapping.push(span)
              mappingBytes += size(span)
            }
            command += value
          }
          if (bytes > 8192) break
          if (command && !row.wrapsToNext && (y + 1 < output.y || (y < output.y && output.x > 0))) {
            command += '\n'
            bytes++
          }
          y++
        }
        if (bytes > 8192) break
      }
    } finally {
      this.core.scrollToBottom()
    }
    if (bytes > 8192 && !read.partial.includes('size')) read.partial.push('size')
    if (!command) read.partial.push('metadata')
    if (!command) return read
    const prefix = `${command}\n`
    return {
      ...read,
      text: prefix + read.text,
      mapping: [
        ...mapping,
        ...read.mapping.map((span) => ({ ...span, start: span.start + prefix.length, end: span.end + prefix.length }))
      ]
    }
  }

  command(id: string, revision: number): string | null {
    const block = this.blocks.find((value) => value.summary.id === id)?.summary
    return block?.contentRevision === revision && block.status === 'completed' ? block.command : null
  }

  private buildVerification(block: Block, from: TerminalSourcePoint, end: TerminalSourcePoint): VerificationSegment[] {
    const ranges: { start: TerminalSourcePoint; text: string }[] = []
    const split = (start: TerminalSourcePoint, stop: TerminalSourcePoint, inclusive: boolean): boolean => {
      const text = this.format(start, stop, VERIFICATION_LIMIT, inclusive)
      if (text !== null) {
        ranges.push({ start, text })
        return true
      }
      const last = this.lastCell(stop, inclusive)
      if (last.y <= start.y) return false
      const middle = { x: 0, y: Math.floor((start.y + last.y + 1) / 2) }
      return split(start, middle, false) && split(middle, stop, inclusive)
    }
    if (!split(from, end, block.endInclusive)) return []
    return ranges.map(({ start, text }, i) => {
      const anchor = `${block.summary.id}:verify:${i}`
      this.core.track(anchor, start)
      return { anchor, fingerprint: hash(text), suffixHashes: ranges.length > 1 ? suffixHashes(text) : [] }
    })
  }

  private isCursorEndInclusive(block: Block): boolean {
    // A pending wrap inherited from the command does not belong to an empty output.
    return this.core.revision !== block.outputRevision && this.core.cursorPendingWrap()
  }

  private lastCell(end: TerminalSourcePoint, endInclusive: boolean): TerminalSourcePoint {
    if (endInclusive) return end
    return end.x > 0 ? { x: end.x - 1, y: end.y } : { x: this.core.dimensions().cols - 1, y: end.y - 1 }
  }

  private format(
    start: TerminalSourcePoint,
    end: TerminalSourcePoint,
    limit: number,
    endInclusive = false
  ): string | null {
    const last = this.lastCell(end, endInclusive)
    if (last.y < start.y || (last.y === start.y && last.x < start.x)) return ''
    return this.core.formatRange(start, last, limit)
  }

  private remove(block: Block): void {
    for (const suffix of ['prompt', 'output', 'end']) this.core.dropAnchor(`${block.summary.id}:${suffix}`)
    for (const segment of block.verification ?? []) this.core.dropAnchor(segment.anchor)
    this.blocks.splice(this.blocks.indexOf(block), 1)
    this.revision++
  }

  dispose(): void {
    for (const block of [...this.blocks]) this.remove(block)
    if (this.prompt) this.core.dropAnchor(this.prompt)
  }
}
