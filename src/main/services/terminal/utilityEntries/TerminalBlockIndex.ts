import { createHash } from 'node:crypto'

import type { TerminalBlockRead, TerminalBlockSummary, TerminalSourcePoint } from '@shared/types/terminal'

import type { GhosttyTerminalCore } from '../ghostty/GhosttyTerminalCore'
import type { ShellIntegrationEvent } from './ShellIntegration'

interface Block {
  summary: TerminalBlockSummary
  startedMonoMs: number
  outputRevision: number
  endInclusive: boolean
  commandFingerprint?: string
  fingerprint?: string
  verificationStart?: string
}
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
const ascii = (text: string) => text.replace(/[A-Z]/g, (value) => value.toLowerCase())
type Span = { start: number; end: number; from: TerminalSourcePoint; to: TerminalSourcePoint }
/** Coordinates are a payload budget; spend them on the cells a query can actually reach. */
const spender = (budget: number, keep: (span: Span) => boolean) => {
  const kept: Span[] = []
  let bytes = 0
  let full = false
  return {
    kept,
    push(span: Span) {
      if (full || !keep(span)) return
      bytes += size(span)
      if (bytes > budget) full = true
      else kept.push(span)
    }
  }
}
const metadata = (value: string | undefined): string | null =>
  value !== undefined && Buffer.byteLength(value) <= 8192 && size(value) <= 8192 ? value : null
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const samePoint = (first: TerminalSourcePoint | null, second: TerminalSourcePoint | null) =>
  first?.x === second?.x && first?.y === second?.y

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
          const text = this.format(from, end, 64 * 1024, block.endInclusive)
          if (text !== null) {
            block.verificationStart = `${block.summary.id}:verify`
            this.core.track(block.verificationStart, from)
            block.fingerprint = hash(text)
          } else block.summary.reliable = false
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
        if (
          !samePoint(value.prompt, prompt) ||
          !samePoint(value.output, output) ||
          !samePoint(value.end, end) ||
          block.endInclusive !== endInclusive
        ) {
          value.contentRevision++
          this.revision++
        }
        value.prompt = prompt
        value.output = output
        value.end = end
        block.endInclusive = endInclusive
        if (value.reliable && block.verificationStart && end && end.y >= origin) {
          const start = this.core.anchorPoint(block.verificationStart)
          if (start && block.fingerprint !== hash(this.format(start, end, 64 * 1024, endInclusive) ?? '\0')) {
            value.reliable = false
            value.contentRevision++
            this.revision++
          }
        }
      }
      return this.blocks.map((block) => ({ ...block.summary }))
    } finally {
      this.core.scrollToBottom()
    }
  }

  /** `before` is the text that precedes `part` in the caller's snapshot; it only widens the coverage. */
  read(
    blockId: string,
    part: 'command' | 'output' | 'block',
    exact?: number,
    needle?: string,
    before = ''
  ): TerminalBlockRead {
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
    const prefixFor = () =>
      part === 'block'
        ? `${JSON.stringify({ cwd: summary.cwd, status: summary.status, exitCode: summary.exitCode, commandAvailable: summary.command !== null, partial })}\n${summary.command ?? ''}\n`
        : ''
    const output = text
    let mapped = ''
    let prefix = prefixFor()
    // A query only needs the cells its matches touch, so the payload room goes to them.
    const budget = needle ? Math.max(8192, 60 * 1024 - Buffer.byteLength(prefix + output) - 2048) : 8192
    const spend = spender(budget, needle ? this.reachable(before + output, needle, before.length) : () => true)
    try {
      const cols = this.core.dimensions().cols
      const lastCell = this.lastCell(end, endInclusive)
      for (let y = start.y; y <= lastCell.y;) {
        const rows = this.core.sourceRows(y, Math.min(128, lastCell.y - y + 1))
        if (!rows.length) break
        for (const row of rows) {
          if (y > lastCell.y) break
          const first = y === start.y ? start.x : 0
          const last = y === lastCell.y ? lastCell.x + 1 : cols
          const cells = row.cells.slice(first, last)
          let line = ''
          const lineMapping: Span[] = []
          for (let x = 0; x < cells.length; x++) {
            const cell = cells[x]
            if (cell.wide === 2 || cell.wide === 3) continue
            const value = cell.text || ' '
            const span = {
              start: mapped.length + line.length,
              end: mapped.length + line.length + value.length,
              from: { x: first + x, y },
              to: { x: Math.min(cols - 1, first + x + Number(cell.wide === 1 || cells[x + 1]?.wide === 2)), y }
            }
            lineMapping.push(span)
            line += value
          }
          line = line.trimEnd()
          for (const span of lineMapping) {
            if (span.end <= mapped.length + line.length) spend.push(span)
          }
          mapped += line
          if (!row.wrapsToNext && y < lastCell.y) mapped += '\n'
          y++
          if (mapped.length > output.length + cols) break
        }
        if (mapped.length > output.length + cols) break
      }
    } finally {
      this.core.scrollToBottom()
    }
    if (mapped !== output) spend.kept.length = 0
    const mapping = spend.kept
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

  searchSnapshot(blockId: string, needle?: string): TerminalBlockRead {
    // The command text comes first so a query can reach across the command and output boundary.
    const summary = this.summaries().find((block) => block.id === blockId)
    const prompt = summary?.prompt
    const output = summary?.output
    const readable = !!summary?.end && (summary.status === 'running' || summary.reliable)
    const oversized = !!prompt && !!output && (output.y - prompt.y + 1) * this.core.dimensions().cols > 64 * 1024
    const input = readable && prompt && output && !oversized ? this.inputText(prompt, output) : null
    const read = this.read(blockId, 'output', undefined, needle, input?.command ? `${input.command}\n` : '')
    if (read.kind !== 'content') return read
    read.partial = read.partial.filter((reason) => reason !== 'metadata')
    if (oversized) {
      if (!read.partial.includes('size')) read.partial.push('size')
      return read
    }
    if (!input) return read
    if (input.bytes > 8192 && !read.partial.includes('size')) read.partial.push('size')
    if (!input.command) {
      read.partial.push('metadata')
      return read
    }
    const prefix = `${input.command}\n`
    const spend = spender(8192, needle ? this.reachable(prefix + read.text, needle) : () => true)
    for (const span of input.spans) spend.push(span)
    return {
      ...read,
      text: prefix + read.text,
      mapping: [
        ...spend.kept,
        ...read.mapping.map((span) => ({ ...span, start: span.start + prefix.length, end: span.end + prefix.length }))
      ]
    }
  }

  private inputText(
    prompt: TerminalSourcePoint,
    output: TerminalSourcePoint
  ): { command: string; spans: Span[]; bytes: number } {
    const cols = this.core.dimensions().cols
    let command = '',
      bytes = 0
    const spans: Span[] = []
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
            spans.push(span)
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
    return { command, spans, bytes }
  }

  command(id: string, revision: number): string | null {
    const block = this.blocks.find((value) => value.summary.id === id)?.summary
    return block?.contentRevision === revision && block.status === 'completed' ? block.command : null
  }

  /** Spans are offsets into `text` shifted by `offset`; `offset` must be a prefix of `text`. */
  private reachable(text: string, needle: string, offset = 0): (span: Span) => boolean {
    const find = ascii(needle)
    if (!find) return () => true
    const haystack = ascii(text)
    const covered = new Uint32Array(text.length + 1)
    for (let at = haystack.indexOf(find); at !== -1; at = haystack.indexOf(find, at + find.length))
      covered.fill(1, at + 1, at + find.length + 1)
    for (let index = 1; index < covered.length; index++) covered[index] += covered[index - 1]
    return (span) => covered[span.end + offset] - covered[span.start + offset] > 0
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
    for (const suffix of ['prompt', 'output', 'end', 'verify']) this.core.dropAnchor(`${block.summary.id}:${suffix}`)
    this.blocks.splice(this.blocks.indexOf(block), 1)
    this.revision++
  }

  dispose(): void {
    for (const block of [...this.blocks]) this.remove(block)
    if (this.prompt) this.core.dropAnchor(this.prompt)
  }
}
