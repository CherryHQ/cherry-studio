import { streamFrameService } from '@renderer/services/StreamFrameService'
import { graphemes } from '@renderer/utils/streamUnits'

import { accent, ease, GlyphLayer } from './glyphs'
import { sourceCode, type Settings } from './settings'
import { clearWaitUnderText } from './StreamWait'

interface Letter {
  range: Range
  text: string
  index: number
  birth: number
  count: number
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
        if (groupByTime && !code && prior?.birth === birth && prior.range.startContainer === node) {
          prior.range.setStart(node, start + index)
          prior.count++
          continue
        }
        const range = new Range()
        range.setStart(node, start + index)
        range.setEnd(node, start + index + segment.length)
        letters.push({ range, text: segment, index: offset, birth, code, count: 1 })
      }
    }
    node = walker.previousNode()
  }
  return letters
}

export class StreamPaint {
  private births = new Map<number, number>()
  private letters: Letter[] = []
  private style = document.createElement('style')
  private names: string[] = []
  private layer?: GlyphLayer
  private finished?: number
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
    this.observer.observe(root, { childList: true, subtree: true, characterData: true })
  }

  update(text: string, done: boolean) {
    const now = performance.now()
    if (done && this.finished !== undefined) {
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
    this.finished = done ? (this.finished ?? now) : undefined
    if (!this.births.size) return
    // Apply the first style before paint, including when React replaces an existing text node.
    if (this.observer.takeRecords().length || !this.letters.length) this.draw(now)
    else streamFrameService.request(this.draw)
  }

  private clear() {
    for (const name of this.names) CSS.highlights.delete(name)
    this.names = []
    this.layer?.clear()
  }

  dispose() {
    this.stop()
  }

  private stop() {
    streamFrameService.cancel(this.draw)
    this.clear()
    this.layer?.remove()
    this.layer = undefined
    this.style.remove()
    this.births.clear()
    this.letters = []
    this.observer.disconnect()
    window.removeEventListener('scroll', this.invalidate, true)
    window.removeEventListener('resize', this.invalidate)
    this.motion.removeEventListener('change', this.invalidate)
  }

  private invalidate = () => streamFrameService.request(this.draw)

  willAdvance() {
    streamFrameService.cancel(this.draw)
  }

  private draw = (now: number) => {
    if (this.motion.matches || !this.root.isConnected) return this.stop()
    if (this.dirty) {
      this.letters = movingLetters(
        this.root,
        this.source,
        this.births,
        this.settings.effect === 'blur' || this.settings.effect === 'rise'
      )
      const first = this.letters.at(-1)
      if (first) clearWaitUnderText(first.range)
      this.dirty = false
    }
    const dark = document.documentElement.classList.contains('dark') || !!this.root.closest('.dark')
    const pixels: {
      rect: DOMRect
      style: CSSStyleDeclaration
      text: string
      index: number
      d: number
      age: number
      s: Settings
    }[] = []
    const groups = new Map<string, Range[]>()
    let distance = 0
    const styles = new Map<Element, CSSStyleDeclaration>()
    const active = new Set<number>()
    for (const letter of this.letters) {
      const { range, text, birth, index, code } = letter
      const parent = range.startContainer.parentElement
      if (!parent) continue
      const age = Math.max(0, now - birth)
      const s = code && this.settings.effect !== 'decode' ? sourceCode : this.settings
      const d = distance + (this.finished === undefined ? 0 : ((now - this.finished) * s.speed) / 1000)
      distance += letter.count
      const style = styles.get(parent) ?? getComputedStyle(parent)
      styles.set(parent, style)
      let rule: string
      if (s.effect === 'soft') {
        const u = Math.min(1, d / (2.4 * s.edge))
        if (u >= 1) continue
        const tint = accent(300 + s.colours * (0.5 - u), dark)
        const mix = `color-mix(in oklab,${tint} ${s.tint * (1 - u * u)}%,${style.color})`
        rule = `color:color-mix(in oklab,${mix} ${Math.min(100, (d / s.edge) * 100)}%,transparent)`
      } else if (s.effect === 'decode' || s.effect === 'pixel') {
        if (d >= (s.effect === 'decode' ? s.tail : s.width + Math.ceil(s.width / 2))) continue
        const rect = range.getBoundingClientRect()
        if (!rect.width || !rect.height || rect.bottom < 0 || rect.top > innerHeight) continue
        pixels.push({ rect, style, text, index, d, age, s })
        rule = 'color:transparent'
      } else {
        const t = age / s.duration
        if (t >= 1) continue
        const rise = s.effect === 'rise'
        const progress = ease(t)
        const ink = `color-mix(in srgb,${style.color} ${progress * 100}%, transparent)`
        const blur = rise ? (1 - progress) / 16 : (s.blur / 16) * (1 - ease(Math.min(t / 0.6, 1)))
        rule =
          blur > 0 || rise
            ? `color: transparent;text-shadow:0 ${rise ? (s.distance / 16) * (1 - progress) : 0}em ${blur}em ${ink}`
            : `color:${ink}`
      }
      active.add(index)
      const ranges = groups.get(rule) ?? []
      ranges.push(range)
      groups.set(rule, ranges)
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
    this.motion.addEventListener('change', this.invalidate)
    const rules: string[] = []
    for (const [rule, ranges] of groups) {
      const name = this.prefix + '-' + this.names.length
      this.names.push(name)
      CSS.highlights.set(name, new Highlight(...ranges))
      rules.push(`::highlight(${name}){${rule}}`)
    }
    if (!this.style.isConnected) document.head.append(this.style)
    const css = rules.join('')
    if (css !== this.style.textContent) this.style.textContent = css
    if (pixels.length) {
      if (!this.layer) {
        this.layer = new GlyphLayer()
        window.addEventListener('scroll', this.invalidate, true)
        window.addEventListener('resize', this.invalidate)
      }
      const layer = this.layer
      layer.fit(pixels.map((p) => p.rect))
      for (const p of pixels) layer.draw(p.rect, p.style, p.text, p.index, p.d, p.age, now, p.s, dark)
    }
    if (
      this.finished !== undefined ||
      pixels.some((p) => p.s.effect === 'decode' || p.age < 240) ||
      this.settings.effect === 'blur' ||
      this.settings.effect === 'rise'
    )
      streamFrameService.request(this.draw)
  }
}
