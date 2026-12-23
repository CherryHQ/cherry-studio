import { DEFAULT_STREAM_SPEED } from '@renderer/hooks/useSmoothStream'
import { streamFrameService } from '@renderer/services/StreamFrameService'
import { graphemes } from '@renderer/utils/streamUnits'

import { sourceCode, type Settings } from './settings'
import { clearWaitUnderText } from './StreamWait'

interface Letter {
  range: Range
  index: number
  birth: number
  code: boolean
}

// Read only the advancing suffix. DOM text can omit Markdown delimiters, links and fences.
function movingLetters(root: HTMLElement, text: string, births: Map<number, number>, groupByTime: boolean) {
  const letters: Letter[] = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let node = walker.lastChild()
  let end = text.length
  const floor = Math.max(end - 1024, births.keys().next().value ?? end)
  let remaining = 256
  while (node && end > floor && remaining-- > 0) {
    const parent = node.parentElement
    if (parent && !parent.closest('button,svg,style,[aria-hidden=true],.line-number,.katex,script')) {
      const start = Math.max(0, node.textContent!.length - (end - floor))
      const parts = Array.from(graphemes.segment(node.textContent!.slice(start)))
      const code = !!parent.closest('code,pre,.line-content')
      for (let i = parts.length - 1; i >= 0; i--) {
        const { segment, index } = parts[i]
        if (!segment.trim()) continue
        if (end <= floor) break
        const pos = text.slice(Math.max(floor, end - 128), end).lastIndexOf(segment)
        if (pos === -1) continue
        const offset = pos + Math.max(floor, end - 128)
        end = offset
        const birth = births.get(offset)
        if (birth === undefined) continue
        // One range can span a complete word or phrase without affecting browser line breaking.
        const prior = letters.at(-1)
        if (groupByTime && prior?.birth === birth && prior.range.startContainer === node) {
          prior.range.setStart(node, start + index)
          continue
        }
        const range = new Range()
        range.setStart(node, start + index)
        range.setEnd(node, start + index + segment.length)
        letters.push({ range, index: offset, birth, code })
      }
    }
    node = walker.previousNode()
  }
  return letters
}

function ease(t: number) {
  // Solve x = .6s² + .4s³ for cubic-bezier(0,0,.2,1).
  let s = Math.sqrt(t)
  for (let i = 0; i < 4 && s > 0; i++) s -= (s * s * (0.6 + 0.4 * s) - t) / (1.2 * s * (1 + s))
  return s * s * (3 - 2 * s)
}

// Sample the timed effects at 120 Hz. Soft also advances by distance from the leading edge.
const fadeSteps = 18
const blurSteps = 48
const edge = 18
const softLength = 2.4 * edge

function rulesFor(effect: Settings['effect'], color: string, dark: boolean) {
  if (effect === 'fade')
    return Array.from(
      { length: fadeSteps },
      (_, step) => `color:color-mix(in srgb,currentColor ${ease(step / fadeSteps) * 100}%,transparent)`
    )
  if (effect === 'soft')
    return Array.from({ length: Math.ceil(softLength) }, (_, d) => {
      const u = d / softLength
      const tint = `oklch(${dark ? '0.8 0.15' : '0.62 0.21'} ${300 + 140 * (0.5 - u)})`
      const mix = `color-mix(in oklab,${tint} ${85 * (1 - u * u)}%,${color})`
      return `color:color-mix(in oklab,${mix} ${Math.min(100, (d / edge) * 100)}%,transparent)`
    })
  return Array.from({ length: blurSteps }, (_, step) => {
    const t = step / blurSteps
    const ink = `color-mix(in srgb,${color} ${ease(t) * 100}%, transparent)`
    const blur = (1.5 / 16) * (1 - ease(Math.min(t / 0.6, 1)))
    return blur > 0 ? `color: transparent;text-shadow:0 0 ${blur}em ${ink}` : `color:${ink}`
  })
}

export class StreamPaint {
  private births = new Map<number, number>()
  private letters: Letter[] = []
  private style = document.createElement('style')
  private names: string[] = []
  private palettes = new Map<string, string[]>()
  private finished = false
  private observer: MutationObserver
  private dirty = true
  private source = ''
  private prefix = 'reveal-' + crypto.randomUUID()
  private motion = window.matchMedia('(prefers-reduced-motion: reduce)')

  constructor(
    private root: HTMLElement,
    private settings: Settings
  ) {
    this.observer = new MutationObserver(() => {
      if (!this.births.size) return
      this.dirty = true
      this.draw(performance.now())
    })
  }

  update(text: string, done: boolean) {
    const now = performance.now()
    if (done && this.finished) {
      this.source = text
      return
    }
    if (text !== this.source) {
      if (!text.startsWith(this.source)) this.stop()
      else for (let i = Math.max(text.length - 1024, this.source.length); i < text.length; i++) this.births.set(i, now)
      this.source = text
      this.observer.observe(this.root, { childList: true, subtree: true, characterData: true })
      this.dirty = true
    }
    this.finished = done
    if (!this.births.size) return
    // Apply the first style before paint, including when React replaces an existing text node.
    if (this.observer.takeRecords().length || !this.letters.length) this.draw(now)
    else streamFrameService.request(this.draw)
  }

  private clear() {
    for (const name of this.names) CSS.highlights.delete(name)
    this.names = []
  }

  dispose() {
    this.stop()
  }

  private stop() {
    streamFrameService.cancel(this.draw)
    this.clear()
    this.style.remove()
    this.style.replaceChildren()
    this.palettes.clear()
    this.births.clear()
    this.letters = []
    this.observer.disconnect()
  }

  clearWait() {
    const first = this.letters.at(-1)
    if (first) clearWaitUnderText(first.range)
  }

  willAdvance() {
    streamFrameService.cancel(this.draw)
  }

  private palette(effect: Settings['effect'], color: string, dark: boolean) {
    const key = `${effect}:${color}:${dark}`
    const cached = this.palettes.get(key)
    if (cached) return cached

    const prefix = `${this.prefix}-${this.palettes.size}-`
    const rules = rulesFor(effect, color, dark)
    const names = rules.map((_, i) => prefix + i)
    this.style.append(rules.map((rule, i) => `::highlight(${names[i]}){${rule}}`).join(''))
    this.palettes.set(key, names)
    return names
  }

  private draw = (now: number) => {
    if (this.motion.matches || !this.root.isConnected) return this.stop()
    if (this.dirty) {
      this.letters = movingLetters(this.root, this.source, this.births, this.settings.effect !== 'soft')
      this.clearWait()
      this.dirty = false
    }
    const dark =
      this.settings.effect === 'soft' &&
      (document.documentElement.classList.contains('dark') || !!this.root.closest('.dark'))
    const groups = new Map<string, Range[]>()
    const styles = new Map<Element, CSSStyleDeclaration>()
    const color = (parent: Element) => {
      const style = styles.get(parent) ?? getComputedStyle(parent)
      styles.set(parent, style)
      return style.color
    }
    const active = new Set<number>()
    for (const [distance, { range, birth, index, code }] of this.letters.entries()) {
      const parent = range.startContainer.parentElement
      if (!parent) continue
      const age = Math.max(0, now - birth)
      const s = code ? sourceCode : this.settings
      const soft = s.effect === 'soft'
      const progress = soft ? Math.max(distance, (age * DEFAULT_STREAM_SPEED) / 1000) / softLength : age / s.duration
      if (progress >= 1) continue
      const palette = this.palette(s.effect, s.effect === 'fade' ? '' : color(parent), soft && dark)
      const name = palette[Math.floor(progress * (soft ? softLength : palette.length))]
      active.add(index)
      const ranges = groups.get(name) ?? []
      ranges.push(range)
      groups.set(name, ranges)
    }
    this.clear()
    // Streamdown can commit the new block a frame after its source changes.
    for (const letter of this.letters) if (!active.has(letter.index)) this.births.delete(letter.index)
    for (const [index, born] of this.births) {
      if (index < this.source.length - 1024 || (!active.has(index) && now - born > this.settings.duration))
        this.births.delete(index)
    }
    if (!groups.size) {
      if (this.births.size) streamFrameService.request(this.draw)
      else this.stop()
      return
    }
    if (!this.style.isConnected) document.head.append(this.style)
    for (const [name, ranges] of groups) {
      this.names.push(name)
      CSS.highlights.set(name, new Highlight(...ranges))
    }
    streamFrameService.request(this.draw)
  }
}
