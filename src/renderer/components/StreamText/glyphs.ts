import { cjk } from '@renderer/utils/streamUnits'

import type { Settings } from './settings'

export function ease(t: number) {
  // Solve x = .6s² + .4s³ for cubic-bezier(0,0,.2,1).
  let s = Math.sqrt(t)
  for (let i = 0; i < 4 && s > 0; i++) s -= (s * s * (0.6 + 0.4 * s) - t) / (1.2 * s * (1 + s))
  return s * s * (3 - 2 * s)
}

function hash(index: number, tick: number) {
  let x = Math.imul(index + 1, 0x45d9f3b) ^ Math.imul(tick + 1, 0x27d4eb2d)
  x = Math.imul(x ^ (x >>> 16), 0x45d9f3b)
  return (x ^ (x >>> 16)) >>> 0
}

export function accent(hue: number, dark: boolean) {
  return `oklch(${dark ? '0.8 0.15' : '0.62 0.21'} ${hue})`
}

export class GlyphLayer {
  private canvas = document.createElement('canvas')
  private context = this.canvas.getContext('2d')!
  private glyph = document.createElement('canvas')
  private mask = this.glyph.getContext('2d', { willReadFrequently: true })!
  private ratio = 1

  constructor() {
    this.canvas.setAttribute('aria-hidden', 'true')
    this.canvas.className = 'pointer-events-none fixed z-10 [image-rendering:pixelated]'
    document.body.append(this.canvas)
  }

  remove() {
    this.canvas.remove()
  }

  clear() {
    this.context.clearRect(0, 0, this.canvas.width, this.canvas.height)
  }

  fit(rects: DOMRect[]) {
    const left = Math.floor(Math.min(...rects.map((r) => r.left))) - 64
    const top = Math.floor(Math.min(...rects.map((r) => r.top))) - 48
    const width = Math.ceil(Math.max(...rects.map((r) => r.right))) - left + 16
    const height = Math.ceil(Math.max(...rects.map((r) => r.bottom))) - top + 16
    const scale = window.devicePixelRatio
    this.ratio = scale
    const w = Math.ceil(width * scale),
      h = Math.ceil(height * scale)
    if (this.canvas.width !== w) this.canvas.width = w
    if (this.canvas.height !== h) this.canvas.height = h
    Object.assign(this.canvas.style, {
      left: left + 'px',
      top: top + 'px',
      width: w / scale + 'px',
      height: h / scale + 'px'
    })
    this.context.setTransform(1, 0, 0, 1, -Math.round(left * scale), -Math.round(top * scale))
  }

  draw(
    rect: DOMRect,
    style: CSSStyleDeclaration,
    letter: string,
    position: number,
    distance: number,
    age: number,
    now: number,
    settings: Settings,
    dark: boolean
  ) {
    const ctx = this.context
    const ratio = this.ratio
    const width = rect.width * ratio
    const height = rect.height * ratio
    if (width < 1 || height < 1) return
    const font = (size: number) => `${style.fontStyle} ${style.fontWeight} ${size}px ${style.fontFamily}`
    const em = parseFloat(style.fontSize) * ratio
    ctx.font = font(em)
    const metrics = ctx.measureText(letter)
    const size = (em * height) / (metrics.fontBoundingBoxAscent + metrics.fontBoundingBoxDescent || height)
    ctx.font = font(size)
    const x = Math.round(rect.left * ratio)
    const y = Math.round(rect.top * ratio + ctx.measureText(letter).fontBoundingBoxAscent)
    ctx.textAlign = 'center'
    if (settings.effect === 'decode') {
      const pool = cjk.test(letter)
        ? '日月山川木水火天地人中大小文字时光风云'
        : /^[ijlftrI1!.,;:'"|()[\]-]$/.test(letter)
          ? 'il1!:;|.'
          : 'acenorsuvxz0235689=+*'
      const char = pool[hash(position, Math.floor(now / settings.flicker)) % pool.length]
      const t = distance / settings.tail
      ctx.fillStyle = accent(300 + 120 * (0.5 - t), dark)
      ctx.globalAlpha = (settings.strength / 100) * (0.55 + 0.45 * t)
      ctx.fillText(char, x + width / 2, y, width * 0.96)
      return
    }
    const p = Math.max(2, Math.round((size * settings.pixel) / 16 / (distance < settings.width ? 1 : 2)))
    const cols = Math.ceil(width / p) + 2,
      rows = Math.ceil(height / p) + 2
    this.glyph.width = cols
    this.glyph.height = rows
    const mask = this.mask
    mask.font = font(size / p)
    mask.textAlign = 'center'
    const ascent = Math.ceil(mask.measureText(letter).fontBoundingBoxAscent)
    mask.fillText(letter, cols / 2, ascent)
    const pixels = mask.getImageData(0, 0, cols, rows).data
    const blocks: number[] = []
    ctx.fillStyle = style.color
    this.canvas.style.opacity = String(settings.tone / 100)
    ctx.globalAlpha = 1
    const left = Math.round(x + (width - cols * p) / 2),
      top = y - ascent * p
    for (let i = 0; i < cols * rows; i++)
      if (pixels[i * 4 + 3] > 105) {
        blocks.push(i)
        ctx.fillRect(left + (i % cols) * p, top + Math.floor(i / cols) * p, p, p)
      }
    if (!blocks.length || age >= 240) return
    const step = ease(age / 240)
    const side = age < 120 ? p : Math.ceil(p / 2)
    for (let n = 0; n < settings.particles; n++) {
      const seed = hash(position, n)
      const block = blocks[seed % blocks.length]
      ctx.fillRect(
        left + (block % cols) * p - Math.round((2 + (seed % 4)) * p * step),
        top + Math.floor(block / cols) * p - Math.round((1 + (seed % 3)) * p * step),
        side,
        side
      )
    }
  }
}
