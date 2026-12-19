import { createHash } from 'node:crypto'

import type { TerminalBlockRead, TerminalBlockSummary, TerminalSourcePoint } from '@shared/types/terminal'

import type { GhosttyTerminalCore } from '../ghostty/GhosttyTerminalCore'
import type { ShellIntegrationEvent } from './ShellIntegration'

const VERIFICATION_SEGMENT_LIMIT = 64 * 1024
const MAX_VERIFICATION_SEGMENTS = 32

interface VerificationSegment {
  anchor: string
  fingerprint: string
  suffixHashes: string[]
  verifiedInHistory?: boolean
}

interface Block {
  summary: TerminalBlockSummary
  startedMonoMs: number
  commandFingerprint?: string
  verification?: VerificationSegment[]
}
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
const metadata = (value: string | undefined): string | null =>
  value !== undefined && Buffer.byteLength(value) <= 8192 && size(value) <= 8192 ? value : null
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const samePoint = (first: TerminalSourcePoint | null, second: TerminalSourcePoint | null) =>
  first?.x === second?.x && first?.y === second?.y

function chainLineHash(line: string, next: string): string {
  return hash(`${Buffer.byteLength(line)}:${line}\0${next}`)
}

// Pruning can remove a segment's anchor while leaving any suffix of its logical lines.
function buildSuffixHashes(text: string): string[] {
  const hashes: string[] = []
  for (const line of text.split('\n').reverse()) {
    hashes.push(chainLineHash(line, hashes.at(-1) ?? ''))
  }
  return hashes
}

function matchesSuffix(text: string, hashes: string[]): boolean {
  const lines = text.split('\n')
  const expected = hashes[lines.length - 1]
  return expected !== undefined && lines.reduceRight((next, line) => chainLineHash(line, next), '') === expected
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
        block.summary.status = 'completed'
        block.summary.timing = { kind: 'completed', durationMs: performance.now() - block.startedMonoMs }
        block.summary.exitCode = event.exitCode
        block.summary.contentRevision++
        this.revision++
        const output = this.core.anchorPoint(`${block.summary.id}:output`)
        const end = block.summary.end
        block.summary.outputEmpty = !!(output && end && this.format(output, end, 1) === '')
        block.summary.reliable = !!(output && end && (output.y < end.y || (output.y === end.y && output.x <= end.x)))
        if (block.summary.reliable && output && end && (end.y > output.y || end.x > output.x)) {
          const origin = this.core.viewportPointToScreen(0, 0)?.y ?? 0
          const prompt = this.core.anchorPoint(`${block.summary.id}:prompt`) ?? output
          const from = { x: prompt.y >= origin ? prompt.x : 0, y: Math.max(prompt.y, origin) }
          block.verification = this.buildVerification(block.summary.id, from, end)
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
      // Growth or reflow can bring previously immutable rows back onto the writable screen.
      const recheckHistory = dimensions.cols !== this.lastDimensions?.cols || dimensions.rows > this.lastDimensions.rows
      this.lastDimensions = dimensions
      for (const block of [...this.blocks]) {
        const value = block.summary
        const prompt = this.core.anchorPoint(`${value.id}:prompt`)
        const output = this.core.anchorPoint(`${value.id}:output`)
        const end = value.status === 'running' ? this.core.cursorPoint() : this.core.anchorPoint(`${value.id}:end`)
        if (
          block !== this.active &&
          ((!prompt &&
            ((!output && (!end || (end.x === 0 && end.y === 0))) || (output && end && samePoint(output, end)))) ||
            (prompt &&
              output &&
              output.y >= origin &&
              block.commandFingerprint !== undefined &&
              block.commandFingerprint !== hash(this.format(prompt, output, 64 * 1024) ?? '\0')))
        ) {
          this.remove(block)
          continue
        }
        if (!samePoint(value.prompt, prompt) || !samePoint(value.output, output) || !samePoint(value.end, end)) {
          value.contentRevision++
          this.revision++
        }
        value.prompt = prompt
        value.output = output
        value.end = end
        if (value.reliable && block.verification && end) {
          for (const [i, segment] of block.verification.entries()) {
            const start = this.core.anchorPoint(segment.anchor)
            const next = block.verification[i + 1]
            const stop = next ? this.core.anchorPoint(next.anchor) : end
            if (!start && (!stop || (stop.y === 0 && stop.x === 0))) continue

            // A single write can overwrite a row and scroll it into history before we reconcile.
            const inHistory = !!stop && (stop.y < origin || (stop.y === origin && stop.x === 0))
            if (inHistory && segment.verifiedInHistory && !recheckHistory) continue
            const text = stop && this.format(start ?? { x: 0, y: 0 }, stop, VERIFICATION_SEGMENT_LIMIT)
            if (
              text !== null &&
              (start ? hash(text) === segment.fingerprint : matchesSuffix(text, segment.suffixHashes))
            ) {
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
    if (!summary.output) partial.push('history')
    let start = summary.output ?? { x: 0, y: 0 }
    let text = this.format(start, end, 40 * 1024)
    if (text === null) {
      partial.push('size')
      let low = start.y,
        high = end.y
      while (low < high) {
        const middle = Math.floor((low + high) / 2)
        if (this.format({ x: 0, y: middle }, end, 40 * 1024) === null) low = middle + 1
        else high = middle
      }
      start = { x: 0, y: low }
      text = this.format(start, end, 40 * 1024) ?? ''
    }
    if (!summary.prompt && !partial.includes('history')) partial.push('history')
    const mapping: Extract<TerminalBlockRead, { kind: 'content' }>['mapping'] = []
    const output = text
    let mapped = '',
      mappingBytes = 0
    try {
      const cols = this.core.dimensions().cols
      for (let y = start.y; y < end.y || (y === end.y && end.x > 0);) {
        const rows = this.core.sourceRows(y, Math.min(128, end.y - y + 1))
        if (!rows.length) break
        for (const row of rows) {
          if (y > end.y) break
          const first = y === start.y ? start.x : 0
          const last = y === end.y ? end.x : cols
          const cells = row.cells.slice(first, last)
          let line = ''
          const lineMapping: typeof mapping = []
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
            if (mappingBytes + size(span) < 8192) {
              lineMapping.push(span)
              mappingBytes += size(span)
            }
            line += value
          }
          line = line.trimEnd()
          for (const span of lineMapping) {
            if (span.end <= mapped.length + line.length) mapping.push(span)
            else mappingBytes -= size(span)
          }
          mapped += line
          if (!row.wrapsToNext && y < (end.x > 0 ? end.y : end.y - 1)) mapped += '\n'
          y++
          if (mapped.length > output.length + cols) break
        }
        if (mapped.length > output.length + cols) break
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

  private buildVerification(id: string, from: TerminalSourcePoint, end: TerminalSourcePoint): VerificationSegment[] {
    const segments: { start: TerminalSourcePoint; text: string }[] = []
    let start = from
    while (true) {
      const text = this.format(start, end, VERIFICATION_SEGMENT_LIMIT)
      if (text !== null) {
        segments.push({ start, text })
        break
      }

      // Bound native pins even for unusually dense graphemes. Always cover the copyable tail.
      const tailOnly = segments.length === MAX_VERIFICATION_SEGMENTS - 1
      const segment = this.fitVerificationSegment(start, end, tailOnly)
      if (!segment) return []
      if (tailOnly) segments.length = 0
      segments.push(segment)
      if (tailOnly) break
      start = segment.stop
    }

    return segments.map(({ start, text }, i) => {
      const anchor = `${id}:verify:${i}`
      this.core.track(anchor, start)
      return { anchor, fingerprint: hash(text), suffixHashes: buildSuffixHashes(text) }
    })
  }

  private fitVerificationSegment(start: TerminalSourcePoint, end: TerminalSourcePoint, tailOnly: boolean) {
    const largestFit = (points: TerminalSourcePoint[]) => {
      // Try progressively larger ranges from the chosen edge.
      if (tailOnly) points.reverse()
      let low = 0
      let high = points.length - 1
      let best: { start: TerminalSourcePoint; stop: TerminalSourcePoint; text: string } | null = null
      while (low <= high) {
        const middle = Math.floor((low + high) / 2)
        const from = tailOnly ? points[middle] : start
        const stop = tailOnly ? end : points[middle]
        const text = this.format(from, stop, VERIFICATION_SEGMENT_LIMIT)
        if (text === null) high = middle - 1
        else {
          best = { start: from, stop, text }
          low = middle + 1
        }
      }
      return best
    }

    const lastRow = end.x ? end.y : end.y - 1
    const rows = Array.from({ length: lastRow - start.y }, (_, i) => ({ x: 0, y: start.y + i + 1 }))
    const segment = largestFit(rows)
    if (segment) return segment

    // A single physical row may exceed the budget. Split only at leading cells.
    const y = tailOnly ? lastRow : start.y
    const cells = this.core.sourceRows(y, 1)[0]?.cells
    if (!cells) return null
    const first = y === start.y ? start.x + 1 : 1
    const last = y === end.y ? end.x : cells.length
    return largestFit(
      cells.flatMap((cell, x) => (x >= first && x < last && cell.wide !== 2 && cell.wide !== 3 ? [{ x, y }] : []))
    )
  }

  private format(start: TerminalSourcePoint, end: TerminalSourcePoint, limit: number): string | null {
    if (end.y < start.y || (end.y === start.y && end.x <= start.x)) return ''
    const cols = this.core.dimensions().cols
    return this.core.formatRange(start, end.x > 0 ? { x: end.x - 1, y: end.y } : { x: cols - 1, y: end.y - 1 }, limit)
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
