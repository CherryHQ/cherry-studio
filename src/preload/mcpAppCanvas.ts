import { webFrame } from 'electron'

/** What Chromium paints for the `Canvas` system color in a dark page, and so what the shell shows around the app. */
const DARK_CANVAS = [18, 18, 18] as const
const WHITE_CANVAS = [255, 255, 255] as const
/** WCAG AA contrast for body text. */
const READABLE_CONTRAST = 4.5

/** The ways apps mark `html` or `body` as dark. A page with a color-scheme meta tag chooses its canvas itself. */
const markedDark = ['[data-color-mode="dark"]', '[data-theme="dark"]', '.dark']
  .flatMap((mark) => [`:root${mark}`, `:root:has(body${mark})`])
  .map((selector) => `${selector}:not(:has(meta[name="color-scheme" i]))`)
  .join(',')
const darkCanvasRule = `@media (prefers-color-scheme: dark) { ${markedDark} { background-color: rgb(${DARK_CANVAS.join()}) } }`

/** Content whose colors cannot be read from its style. */
const opaqueContent = 'canvas,embed,iframe,image,img,object,picture,video'
const svgShapes = 'circle,ellipse,line,path,polygon,polyline,rect,text,tspan'
const textFields = 'input,select,textarea'

type Rgb = readonly [number, number, number]
type Rgba = readonly [...Rgb, number]

const pixel = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })!
const parsedColors = new Map<string, Rgba>()

/** Reads any computed color, also `oklch()` and `color()`, by painting it. */
function toRgba(color: string): Rgba {
  let parsed = parsedColors.get(color)
  if (!parsed) {
    pixel.clearRect(0, 0, 1, 1)
    // Assigning anything but a color, such as `none`, keeps the previous value.
    pixel.fillStyle = 'transparent'
    pixel.fillStyle = color
    pixel.fillRect(0, 0, 1, 1)
    const [red, green, blue, alpha] = pixel.getImageData(0, 0, 1, 1).data
    parsed = [red, green, blue, alpha / 255]
    parsedColors.set(color, parsed)
  }
  return parsed
}

const blend = ([red, green, blue, alpha]: Rgba, behind: Rgb): Rgb => [
  red * alpha + behind[0] * (1 - alpha),
  green * alpha + behind[1] * (1 - alpha),
  blue * alpha + behind[2] * (1 - alpha)
]

function luminance(color: Rgb): number {
  const [red, green, blue] = color.map((channel) => {
    const value = channel / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

function contrast(color: Rgba, behind: Rgb): number {
  const [low, high] = [luminance(blend(color, behind)), luminance(behind)].sort((a, b) => a - b)
  return (high + 0.05) / (low + 0.05)
}

/** What is behind an element with the white canvas and with the dark one. */
type Backdrop = { onWhite: Rgb; onDark: Rgb; box?: DOMRect; behind?: Backdrop }

const canvasBackdrop: Backdrop = { onWhite: WHITE_CANVAS, onDark: DARK_CANVAS }

const contains = (outer: DOMRect, inner: DOMRect) =>
  inner.left >= outer.left - 1 &&
  inner.top >= outer.top - 1 &&
  inner.right <= outer.right + 1 &&
  inner.bottom <= outer.bottom + 1

const isMasked = (style: CSSStyleDeclaration) => style.maskImage !== 'none'

/** The colors of a background that is an icon or an image. Undefined stands for colors that are unknown. */
function backgroundColors(style: CSSStyleDeclaration): (string | undefined)[] {
  if (isMasked(style)) return [style.backgroundColor]
  return style.backgroundImage !== 'none' && toRgba(style.backgroundColor)[3] < 1 ? [undefined] : []
}

/** The colors an element draws with itself. Undefined stands for colors that are unknown. */
function drawnColors(element: Element, style: CSSStyleDeclaration): (string | undefined)[] {
  if (element.matches(opaqueContent)) return [undefined]
  if (element.matches(svgShapes)) return [style.fill, style.stroke]

  const colors = backgroundColors(style)
  const hasText = [...element.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.nodeValue?.trim())
  if (hasText || element.matches(textFields)) colors.push(style.color)
  if (element.matches('[placeholder]')) colors.push(getComputedStyle(element, '::placeholder').color)
  if (style.display === 'list-item' && style.listStyleType !== 'none') {
    colors.push(getComputedStyle(element, '::marker').color)
  }
  for (const name of ['::before', '::after']) {
    const generated = getComputedStyle(element, name)
    if (generated.content === 'none' || generated.content === 'normal') continue
    colors.push(...backgroundColors(generated))
    if (generated.content.includes('url(')) colors.push(undefined)
    else if (generated.content !== '""') colors.push(generated.color)
  }
  return colors
}

/** Whether text, an icon or an image on the canvas would, or might, become hard to read on a dark one. */
function needsWhiteCanvas(element: Element, backdrop = canvasBackdrop): boolean {
  const style = getComputedStyle(element)
  if (style.display === 'none' || style.opacity === '0') return false
  const box = element.getBoundingClientRect()
  // Text for screen readers only is clipped to a pixel.
  if ((style.overflow === 'hidden' || style.overflow === 'clip') && (box.width <= 1 || box.height <= 1)) return false

  // An element that reaches out of a card is also drawn on what is behind the card.
  while (backdrop.behind && backdrop.box && box.width > 0 && box.height > 0 && !contains(backdrop.box, box)) {
    backdrop = backdrop.behind
  }
  const background = toRgba(style.backgroundColor)
  if (background[3] > 0 && !isMasked(style)) {
    const { onWhite, onDark } = backdrop
    backdrop = { onWhite: blend(background, onWhite), onDark: blend(background, onDark), box, behind: backdrop }
  }

  const { onWhite, onDark } = backdrop
  const canvasShows = onWhite.some((channel, index) => channel !== onDark[index])
  if (canvasShows && style.visibility === 'visible') {
    for (const color of drawnColors(element, style)) {
      if (color === undefined) return true
      const after = contrast(toRgba(color), onDark)
      if (after < READABLE_CONTRAST && after < contrast(toRgba(color), onWhite)) return true
    }
  }
  return [...element.children, ...(element.shadowRoot?.children ?? [])].some((child) =>
    needsWhiteCanvas(child, backdrop)
  )
}

/**
 * Chromium paints an opaque white canvas behind a framed page that declares no color scheme when the page around it is
 * dark, so a dark app sits in a white frame. This paints the canvas dark for an app that marks itself dark, as long as
 * the text, icons and images on the canvas stay readable. Only the canvas changes: no text color, no color scheme and
 * nothing in the app's document or style sheets.
 */
export function installDarkCanvas(): void {
  let ruleKey: string | undefined
  let scheduled = false
  let nextUpdate = 0

  const update = () => {
    const { body, documentElement: root } = document
    if (!body || !hostIsDark.matches || !root.matches(markedDark)) return
    // Colors are between two themes now. The transitionend event brings us back.
    if (document.getAnimations().some((animation) => animation instanceof CSSTransition)) return

    const bodyStyle = getComputedStyle(body)
    const hasOwnCanvas =
      getComputedStyle(root).colorScheme !== 'normal' ||
      bodyStyle.backgroundImage !== 'none' ||
      toRgba(bodyStyle.backgroundColor)[3] > 0
    const wanted = !hasOwnCanvas && !needsWhiteCanvas(body)
    if (wanted && ruleKey === undefined) {
      // A user style sheet ranks below the app's own styles.
      ruleKey = webFrame.insertCSS(darkCanvasRule, { cssOrigin: 'user' })
    } else if (!wanted && ruleKey !== undefined) {
      webFrame.removeInsertedCSS(ruleKey)
      ruleKey = undefined
    }
  }
  const run = () => {
    scheduled = false
    const start = performance.now()
    update()
    // A large app that changes all the time spends at most a tenth of its time here.
    nextUpdate = performance.now() + 9 * (performance.now() - start)
  }
  const schedule = () => {
    if (scheduled) return
    scheduled = true
    const wait = nextUpdate - performance.now()
    if (wait > 0) setTimeout(() => requestAnimationFrame(run), wait)
    else requestAnimationFrame(run)
  }

  const hostIsDark = matchMedia('(prefers-color-scheme: dark)')
  hostIsDark.addEventListener('change', schedule)
  new MutationObserver(schedule).observe(document, {
    attributes: true,
    characterData: true,
    childList: true,
    subtree: true
  })
  for (const event of ['load', 'resize', 'transitionend', 'transitioncancel', 'animationend']) {
    window.addEventListener(event, schedule, true)
  }
  schedule()
}
