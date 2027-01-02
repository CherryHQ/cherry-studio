import type { Element as HastElement } from 'hast'
import type * as HtmlToImage from 'html-to-image'
import { Base64 } from 'js-base64'

import { loggerService } from '@logger'
import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import { AbsoluteFilePathSchema, type FileUrlString } from '@shared/types/file'
import { parseDataUrl } from '@shared/utils/dataUrl'
import { createFilePathHandle, fileUrlToPath } from '@shared/utils/file'

const logger = loggerService.withContext('Utils:image')
const TRANSPARENT_IMAGE_PLACEHOLDER = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='
/**
 * Marker applied to the capture root while html-to-image clones it. Capture-only
 * CSS (see markdown.css) keys off this attribute, e.g. to unclip inner scroll
 * containers such as table viewports that would otherwise cut off overflowing
 * content in the rasterized image.
 */
export const IMAGE_CAPTURE_ATTRIBUTE = 'data-image-capturing'

/** Virtualized content registers a preparation promise and its restoration at capture time. */
export class ImageCaptureEvent extends Event {
  static readonly type = 'prepare-image-capture'
  readonly preparations: Promise<() => void | Promise<void>>[] = []

  constructor() {
    super(ImageCaptureEvent.type)
  }
}

async function prepareCaptureContents(root: HTMLElement): Promise<() => Promise<void>> {
  const event = new ImageCaptureEvent()
  for (const element of [root, ...root.querySelectorAll('[data-image-capture-content]')]) {
    element.dispatchEvent(event)
  }
  const results = await Promise.allSettled(event.preparations)
  const restore = async () => {
    for (const result of results.toReversed()) {
      if (result.status === 'fulfilled') await result.value()
    }
  }
  const failed = results.find((result) => result.status === 'rejected')
  if (failed) {
    await restore()
    throw failed.reason
  }
  return restore
}

/** Marks live interactive (webview) HTML artifact subtrees, which cannot be rasterized; both export paths omit them. */
const HTML_ARTIFACT_ATTRIBUTE = 'data-html-artifact'

let htmlToImagePromise: Promise<typeof HtmlToImage> | undefined

const loadHtmlToImage = () => {
  htmlToImagePromise ??= import('html-to-image').catch((error) => {
    htmlToImagePromise = undefined
    throw error
  })
  return htmlToImagePromise
}

export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onloadend = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result)
      } else {
        reject(new Error('Failed to encode image blob'))
      }
    }
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read image blob'))
    reader.readAsDataURL(blob)
  })
}

/** Per-source cap on a remote-image fetch, and the shared budget for the whole inline stage. */
const REMOTE_INLINE_SOURCE_TIMEOUT_MS = 10_000
const REMOTE_INLINE_STAGE_BUDGET_MS = 20_000
/** In-flight remote fetches; kept under Chromium's per-host limit so this pass never bursts harder than the page load did. */
const REMOTE_INLINE_CONCURRENCY = 4
/** Cap on waiting for a swapped-in data URL to settle — data URLs decode locally, so this is generous. */
const INLINE_SWAP_SETTLE_TIMEOUT_MS = 2_000

/**
 * A subtree the capture filter will omit must not cost a remote fetch; mirrors
 * filterHiddenElements on the live subtree (the clone re-derives the same result).
 */
const isVisibleInCapture = (image: HTMLImageElement, root: HTMLElement): boolean => {
  for (let node: Element | null = image; node; node = node.parentElement) {
    if (node === root) return true
    if (node.hasAttribute(HTML_ARTIFACT_ATTRIBUTE)) return false
    if (
      node instanceof HTMLElement &&
      (node.style.display === 'none' || window.getComputedStyle(node).display === 'none')
    ) {
      return false
    }
  }
  return true
}

/**
 * Resolves once the swapped-in src settles (load/error), so the clone rasterizes the
 * new intrinsic size — not the 0×0 of a still-loading swap. Bounded for silent decodes.
 */
const waitForSwapSettle = (image: HTMLImageElement): Promise<void> =>
  new Promise((resolve) => {
    if (image.complete && image.naturalWidth > 0) return resolve()
    const done = () => {
      clearTimeout(timer)
      image.removeEventListener('load', done)
      image.removeEventListener('error', done)
      resolve()
    }
    const timer = setTimeout(done, INLINE_SWAP_SETTLE_TIMEOUT_MS)
    image.addEventListener('load', done, { once: true })
    image.addEventListener('error', done, { once: true })
  })

/**
 * Pre-inline every remote image with verification — the library's own inline pass
 * trusts whatever a URL serves, so a rate-limit HTML answer becomes a data:text/html
 * src that sinks the whole SVG decode. Sources are the browser-selected candidates
 * (`currentSrc`), each fetch is abort-bounded, and anything unverified becomes the
 * transparent placeholder; see the PR description for the failure narrative.
 */
async function inlineVerifiedRemoteImages(root: HTMLElement): Promise<() => void> {
  const images = [
    ...(root instanceof HTMLImageElement ? [root] : []),
    ...root.querySelectorAll<HTMLImageElement>('img')
  ].filter(
    (image) => /^https?:/i.test(image.currentSrc || image.getAttribute('src') || '') && isVisibleInCapture(image, root)
  )

  const originalSources = images.map((image) => ({
    image,
    // currentSrc is the candidate the browser actually picked from srcset/sizes;
    // inlining that candidate (not the src attribute) preserves responsive semantics.
    source: image.currentSrc || image.src,
    src: image.getAttribute('src'),
    srcset: image.getAttribute('srcset')
  }))
  const stageDeadline = Date.now() + REMOTE_INLINE_STAGE_BUDGET_MS
  const dataUrlBySource = new Map<string, string>()
  const queue = [...new Set(originalSources.map(({ source }) => source))]

  const drainQueue = async () => {
    for (let source = queue.shift(); source !== undefined; source = queue.shift()) {
      const budget = Math.min(REMOTE_INLINE_SOURCE_TIMEOUT_MS, stageDeadline - Date.now())
      if (budget <= 0) {
        logger.warn('Remote-image inline budget exhausted, using placeholder', { source })
        continue
      }
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), budget)
      try {
        const blob = await getImageBlobFromSource(source, { signal: controller.signal })
        dataUrlBySource.set(source, await blobToDataUrl(blob))
      } catch (error) {
        logger.warn('Failed to inline remote image for capture, using placeholder', error as Error, { source })
      } finally {
        clearTimeout(timer)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(REMOTE_INLINE_CONCURRENCY, queue.length) }, drainQueue))

  await Promise.all(
    originalSources.map(({ image, source }) => {
      image.removeAttribute('srcset')
      image.src = dataUrlBySource.get(source) ?? TRANSPARENT_IMAGE_PLACEHOLDER
      return waitForSwapSettle(image)
    })
  )

  return () => {
    for (const { image, src, srcset } of originalSources) {
      if (src === null) {
        image.removeAttribute('src')
      } else {
        image.setAttribute('src', src)
      }
      if (srcset === null) {
        image.removeAttribute('srcset')
      } else {
        image.setAttribute('srcset', srcset)
      }
    }
  }
}

async function inlineLocalImageSources(root: HTMLElement): Promise<() => void> {
  const images = [
    ...(root instanceof HTMLImageElement ? [root] : []),
    ...root.querySelectorAll<HTMLImageElement>('img')
  ].filter((image) => image.src.startsWith('file://'))

  const originalSources = images.map((image) => ({
    image,
    src: image.getAttribute('src'),
    srcset: image.getAttribute('srcset')
  }))
  const dataUrlBySource = new Map<string, Promise<string>>()

  await Promise.all(
    originalSources.map(async ({ image }) => {
      const source = image.src
      let dataUrlPromise = dataUrlBySource.get(source)
      if (!dataUrlPromise) {
        dataUrlPromise = getImageBlobFromSource(source).then(blobToDataUrl)
        dataUrlBySource.set(source, dataUrlPromise)
      }

      try {
        image.removeAttribute('srcset')
        image.src = await dataUrlPromise
        await waitForSwapSettle(image)
      } catch (error) {
        logger.warn('Failed to inline local image for capture', error as Error, { source })
      }
    })
  )

  return () => {
    for (const { image, src, srcset } of originalSources) {
      if (src === null) {
        image.removeAttribute('src')
      } else {
        image.setAttribute('src', src)
      }
      if (srcset === null) {
        image.removeAttribute('srcset')
      } else {
        image.setAttribute('srcset', srcset)
      }
    }
  }
}

/**
 * 将文件转换为 Base64 编码的字符串或 ArrayBuffer。
 * @param {File} file 要转换的文件
 * @returns {Promise<string | ArrayBuffer | null>} 转换后的 Base64 编码数据，如果出错则返回 null
 */
export const convertToBase64 = (file: File): Promise<string | ArrayBuffer | null> => {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onloadend = () => resolve(reader.result)
    reader.onerror = reject
    reader.readAsDataURL(file)
  })
}

/** Target square dimension for a normalized entity image (mirrors main-side sharp). */
const ENTITY_IMAGE_DIMENSION = 128
/** Max original entity-image upload accepted in the renderer (avatar / logo). */
export const MAX_ENTITY_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024

/** Localized "too large" message if the file exceeds the cap, else null. */
export function checkEntityImageSize(file: File): string | null {
  return file.size > MAX_ENTITY_IMAGE_UPLOAD_BYTES
    ? i18n.t('message.error.avatar_image_too_large', { limit: '10MB' })
    : null
}

/** A square region of the source image, in its pixels, that the user framed. */
export type ImageCropArea = { x: number; y: number; width: number; height: number }

/**
 * Normalize an entity image (avatar / logo) to a 128×128 cover-cropped WebP in the
 * renderer via the native canvas — the same shape main-side sharp produces (short
 * edge scaled to 128, centered square crop), so the two paths agree. `area` replaces the centered
 * square with the one the user framed. Output is a few
 * KB, so this (not the raw upload) is what crosses IPC. Throws on any decode/encode
 * failure — the caller surfaces it so the user can retry; the raw bytes are never
 * sent to main, which could not decode them either.
 */
export async function prepareEntityImageBytes(file: File, area?: ImageCropArea): Promise<Uint8Array<ArrayBuffer>> {
  try {
    // Chromium can preview an SVG in an image element but cannot decode its File with createImageBitmap.
    const bitmap = file.type === 'image/svg+xml' ? new Image() : await createImageBitmap(file)
    try {
      if (bitmap instanceof HTMLImageElement) {
        bitmap.src = URL.createObjectURL(file)
        await bitmap.decode()
      }
      // Cover crop: sample the framed square, or the largest centered one, and scale it to 128×128.
      const side = area?.width ?? Math.min(bitmap.width, bitmap.height)
      const sx = area?.x ?? (bitmap.width - side) / 2
      const sy = area?.y ?? (bitmap.height - side) / 2
      const canvas = document.createElement('canvas')
      canvas.width = ENTITY_IMAGE_DIMENSION
      canvas.height = ENTITY_IMAGE_DIMENSION
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('no 2d context')
      ctx.drawImage(bitmap, sx, sy, side, side, 0, 0, ENTITY_IMAGE_DIMENSION, ENTITY_IMAGE_DIMENSION)
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp'))
      if (!blob) throw new Error('toBlob returned null')
      return new Uint8Array(await blob.arrayBuffer())
    } finally {
      if (bitmap instanceof HTMLImageElement) URL.revokeObjectURL(bitmap.src)
      else bitmap.close()
    }
  } catch (error) {
    logger.error('Failed to process entity image', error as Error)
    throw new Error(i18n.t('message.error.image_process_failed'))
  }
}

/**
 * 捕获指定元素的图像数据。
 * @param elRef 元素的引用
 * @returns Promise<string | undefined> 图像数据 URL，如果失败则返回 undefined
 */
export async function captureElement(elRef: React.RefObject<HTMLElement>) {
  if (elRef.current) {
    let restoreContents: (() => Promise<void>) | undefined
    try {
      const htmlToImage = await loadHtmlToImage()
      restoreContents = await prepareCaptureContents(elRef.current)
      const canvas = await htmlToImage.toCanvas(elRef.current, {
        filter: (node: Node) =>
          !(node instanceof HTMLElement) ||
          (!node.hasAttribute(HTML_ARTIFACT_ATTRIBUTE) && window.getComputedStyle(node).display !== 'none')
      })
      const imageData = canvas.toDataURL('image/png')
      return imageData
    } catch (error) {
      logger.error('Error capturing element:', error as Error)
      return Promise.reject()
    } finally {
      await restoreContents?.()
    }
  }
  return Promise.resolve(undefined)
}

/**
 * 用 html-to-image 克隆管线栅格化可滚动元素，是 {@link captureScrollableImage}
 * 的内部实现：标记 capture-only CSS、内联本地图片与打包字体后克隆栅格化。
 * @param el 目标元素
 * @returns Promise<HTMLCanvasElement | undefined> 捕获的画布对象，如果失败则返回 undefined
 */
async function captureScrollableElement(el: HTMLElement | null, backdropVariable = '--background') {
  if (el) {
    const htmlToImage = await loadHtmlToImage()
    let restoreLocalImageSources: (() => void) | undefined
    let restoreRemoteImages: (() => void) | undefined
    let restoreContents: (() => Promise<void>) | undefined
    const captureMarker = el.getAttribute(IMAGE_CAPTURE_ATTRIBUTE)

    try {
      // Mark the subtree before measuring: capture-only CSS keyed off this
      // attribute (e.g. unclipped table viewports) can change the scroll size,
      // and html-to-image freezes computed styles at clone time.
      el.setAttribute(IMAGE_CAPTURE_ATTRIBUTE, '')
      restoreContents = await prepareCaptureContents(el)

      // Wait for webfonts before cloning. The clone pins every element's
      // computed width/height, so text re-laid-out with fallback font metrics
      // would overflow those frozen boxes and get clipped by overflow
      // containers (table cells are the common victim).
      await Promise.race([
        document.fonts?.ready ?? Promise.resolve(),
        new Promise((resolve) => setTimeout(resolve, 1000))
      ])

      restoreLocalImageSources = await inlineLocalImageSources(el)
      restoreRemoteImages = await inlineVerifiedRemoteImages(el)

      // calculate the size of the element
      const totalWidth = el.scrollWidth
      const totalHeight = el.scrollHeight

      // check if the size of the element is too large
      const MAX_ALLOWED_DIMENSION = 32767 // the maximum allowed pixel size
      if (totalHeight > MAX_ALLOWED_DIMENSION || totalWidth > MAX_ALLOWED_DIMENSION) {
        // utils must not toast (it would import the renderer services layer); reject
        // with the message so the calling component surfaces it.
        return Promise.reject(new Error(i18n.t('message.error.dimension_too_large')))
      }

      const filterHiddenElements = (node: Node) => {
        if (node instanceof HTMLElement) {
          // Live interactive HTML artifacts can't be rasterized and are omitted from image exports.
          if (node.hasAttribute(HTML_ARTIFACT_ATTRIBUTE)) {
            return false
          }
          if (node.style.display === 'none') {
            return false
          }
          if (window.getComputedStyle(node).display === 'none') {
            return false
          }
        }
        return true
      }

      const fontEmbedCSS = await buildFontEmbedCSS()
      const captureOptions = {
        filter: filterHiddenElements,
        backgroundColor: getComputedStyle(el).getPropertyValue(backdropVariable),
        cacheBust: true,
        fontEmbedCSS,
        imagePlaceholder: TRANSPARENT_IMAGE_PLACEHOLDER,
        pixelRatio: window.devicePixelRatio,
        skipAutoScale: true,
        width: totalWidth,
        height: totalHeight,
        canvasWidth: totalWidth,
        canvasHeight: totalHeight,
        style: {
          backgroundColor: getComputedStyle(el).backgroundColor,
          color: getComputedStyle(el).color,
          height: 'auto',
          maxHeight: 'none',
          overflow: 'visible',
          position: 'static',
          scrollbarWidth: 'none'
        }
      }

      // Warm up html-to-image resource caches before taking the final canvas.
      const rasterize = async () => {
        const warmupCanvas = await htmlToImage.toCanvas(el, captureOptions)
        warmupCanvas.width = 0
        warmupCanvas.height = 0
        return htmlToImage.toCanvas(el, captureOptions)
      }
      try {
        return await rasterize()
      } catch (error) {
        // One resource the clone cannot fetch (a blocked external icon in CSS, an unreachable background) rejects
        // the whole capture, so the message is lost for the sake of a decoration. Drop those references and try
        // once more, but only when there is something to drop: a plain rasterization failure has nothing to
        // neutralize, and retrying it would swallow the error the caller needs to see.
        const baseUrl = el.ownerDocument.baseURI
        const css = neutralizeNonLocalCssUrls(el, el.ownerDocument.defaultView ?? window, baseUrl)
        const svg = neutralizeNonLocalSvgResources(el, baseUrl)
        if (!css.neutralized && !svg.neutralized) {
          svg.restore()
          css.restore()
          throw error
        }
        try {
          logger.warn('Retrying image capture without unresolvable resources', error as Error)
          return await rasterize()
        } catch {
          throw error
        } finally {
          svg.restore()
          css.restore()
        }
      }
    } catch (error) {
      logger.error('Error capturing scrollable element:', error as Error)
      throw error
    } finally {
      if (captureMarker === null) {
        el.removeAttribute(IMAGE_CAPTURE_ATTRIBUTE)
      } else {
        el.setAttribute(IMAGE_CAPTURE_ATTRIBUTE, captureMarker)
      }
      restoreLocalImageSources?.()
      restoreRemoteImages?.()
      await restoreContents?.()
    }
  }

  return Promise.resolve(undefined)
}

export const captureScrollable = (elRef: React.RefObject<HTMLElement | null>, backdropVariable?: string) =>
  captureScrollableElement(elRef.current, backdropVariable)

let fontEmbedCSSCache: string | undefined

/**
 * Build a self-contained @font-face stylesheet (every font inlined as a data
 * URL) for the html-to-image clone. The library's own embedder fetches font
 * URLs with renderer fetch, which the CSP's connect-src (`blob: *` — no
 * `file:`) blocks, so bundled fonts (KaTeX math!) all fail and formulas fall
 * back to system fonts. Route the reads through the file IPC instead and
 * cache the result — font files never change within a session.
 */
async function buildFontEmbedCSS(): Promise<string> {
  if (fontEmbedCSSCache !== undefined) return fontEmbedCSSCache

  const blocks: Array<{ cssText: string; base: string }> = []
  for (const sheet of document.styleSheets) {
    let rules: CSSRuleList
    try {
      rules = sheet.cssRules
    } catch {
      continue // cross-origin sheet: its fonts are remote urls, not ours
    }
    const base = sheet.href ?? location.href
    const walk = (list: CSSRuleList) => {
      for (const rule of list) {
        if (rule.cssText?.startsWith('@font-face')) {
          blocks.push({ cssText: rule.cssText, base })
        }
        const nested = (rule as CSSMediaRule).cssRules
        if (nested) walk(nested)
      }
    }
    walk(rules)
  }
  if (blocks.length === 0) {
    fontEmbedCSSCache = ''
    return fontEmbedCSSCache
  }

  const b64ByPath = new Map<string, string>()
  const mimeByPath = new Map<string, string>()

  const readAsDataUrl = async (url: string, base: string): Promise<string | undefined> => {
    try {
      const abs = new URL(url, base).href
      if (!abs.startsWith('file:')) return undefined
      const path = fileUrlToPath(abs as FileUrlString)
      let b64 = b64ByPath.get(path)
      if (b64 === undefined) {
        const { content, mime } = await ipcApi.request('file.read', {
          handle: createFilePathHandle(AbsoluteFilePathSchema.parse(path)),
          options: { mode: 'full', encoding: 'binary' }
        })
        const bytes = content instanceof Uint8Array ? content : new Uint8Array(content)
        let bin = ''
        const chunkSize = 0x8000
        for (let i = 0; i < bytes.length; i += chunkSize) {
          bin += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
        }
        b64 = btoa(bin)
        b64ByPath.set(path, b64)
        mimeByPath.set(path, mime || 'application/octet-stream')
      }
      return `url(data:${mimeByPath.get(path)};base64,${b64})`
    } catch {
      return undefined // unreadable font: keep the original url; that family falls back
    }
  }

  // cssText keeps sheet-relative urls, so each block's urls must resolve
  // against that block's own stylesheet href.
  const inlined = await Promise.all(
    blocks.map(async ({ cssText, base }) => {
      const tokens = parseCssUrlTokens(cssText).filter((token) => !token.url.startsWith('data:'))
      const dataUrlByUrl = new Map<string, string | undefined>()
      await Promise.all(
        [...new Set(tokens.map((token) => token.url))].map(async (u) =>
          dataUrlByUrl.set(u, await readAsDataUrl(u, base))
        )
      )
      let out = ''
      let last = 0
      for (const token of tokens) {
        out += cssText.slice(last, token.start)
        // readAsDataUrl returns a complete `url(data:...)` token, so it replaces the whole source token.
        const dataUrl = dataUrlByUrl.get(token.url)
        out += dataUrl ? dataUrl : cssText.slice(token.start, token.end)
        last = token.end
      }
      return out + cssText.slice(last)
    })
  )

  fontEmbedCSSCache = inlined.join('\n\n')
  return fontEmbedCSSCache
}

/**
 * 捕获可滚动元素的完整内容图像（PNG data URL）。
 * 统一走 html-to-image 克隆管线：栅格化与文档位置无关，对离屏导出副本和
 * 视口内的真实消息一视同仁。此前的 CDP 合成器像素截屏依赖元素处于正常
 * 文档坐标（park 搬移、clip 换算），在带 transform 的消息容器与非整数
 * DPR 下反复产生裁切错位，已整体退役。图片/字体 settle 等待在此统一
 * 执行，覆盖全部调用方。
 * @param elRef 可滚动元素的引用
 * @returns Promise<string | undefined> PNG data URL，失败返回 undefined
 */
export const captureScrollableImage = async (
  elRef: React.RefObject<HTMLElement | null>,
  backdropVariable?: string
): Promise<string | undefined> => {
  const el = elRef.current
  if (!el) return undefined

  await waitForCaptureAssets(el)
  const canvas = await captureScrollableElement(el, backdropVariable)
  return canvas?.toDataURL('image/png')
}

/**
 * 将可滚动元素的图像数据转换为 Data URL 格式。
 * @param elRef 可滚动元素的引用
 * @returns Promise<string | undefined> 图像数据 URL，如果失败则返回 undefined
 */
export const captureScrollableAsDataUrl = async (
  elRef: React.RefObject<HTMLElement | null>,
  backdropVariable?: string
) => {
  return captureScrollableImage(elRef, backdropVariable)
}

/**
 * 把 base64 data URL 解码成 Blob。
 * 不能用 `fetch(dataUrl)`：渲染进程 CSP 的 `connect-src` 不含 `data:`，fetch 会
 * 直接抛 `TypeError: Failed to fetch`。
 * @param dataUrl base64 编码的 data URL
 * @returns 解码后的 Blob，MIME 取自 data URL
 */
export function dataUrlToBlob(dataUrl: string): Blob {
  const parsed = parseDataUrl(dataUrl)
  if (!parsed?.isBase64) {
    throw new Error('dataUrlToBlob expects a base64 data URL')
  }

  const binary = atob(parsed.data)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return new Blob([bytes], { type: parsed.mediaType })
}

/**
 * 将可滚动元素的图像数据转换为 Blob 格式。
 * @param elRef 可滚动元素的引用
 * @param func Blob 回调函数
 * @returns Promise<void> 处理结果
 */
export const captureScrollableAsBlob = async (
  elRef: React.RefObject<HTMLElement | null>,
  func: BlobCallback,
  backdropVariable?: string
) => {
  const dataUrl = await captureScrollableImage(elRef, backdropVariable)
  if (dataUrl) {
    func(dataUrlToBlob(dataUrl))
  }
}

const CAPTURE_SETTLE_RECHECK_MS = 250

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Wait for every image inside a freshly-mounted capture clone to reach its
 * final state (loaded or failed) before rasterizing. The topic-image capture
 * clone re-mounts the whole message tree offscreen and used to snapshot after
 * two animation frames — remote favicons (FallbackFavicon alone can spend up
 * to its 2s source-probe timeout) and markdown images were still in flight,
 * so the export showed broken placeholders and shifted table layouts that the
 * live page never shows.
 *
 * Images stream in in waves — FallbackFavicon only swaps its 16px loading
 * placeholder for an <img> after its source probe resolves — so the pending
 * set is re-collected after each settle round until a recheck finds nothing
 * new; the deadline bounds the whole wait. Lazy images never load offscreen
 * (the clone sits at -left-[10000px]), so they are switched to eager first.
 */
export async function waitForCaptureAssets(root: HTMLElement | null, timeoutMs = 5000): Promise<void> {
  if (!root) return

  const deadline = Date.now() + timeoutMs
  const waited = new Set<HTMLImageElement>()

  const collectPending = (): HTMLImageElement[] => {
    const pending: HTMLImageElement[] = []
    for (const img of root.querySelectorAll('img')) {
      if (img.loading === 'lazy') img.loading = 'eager'
      if (!img.complete && !waited.has(img)) {
        waited.add(img)
        pending.push(img)
      }
    }
    return pending
  }

  const waitForImage = (img: HTMLImageElement) =>
    new Promise<void>((resolve) => {
      img.addEventListener('load', () => resolve(), { once: true })
      img.addEventListener('error', () => resolve(), { once: true })
    })

  let idle = false
  while (Date.now() < deadline) {
    const pending = collectPending()
    if (pending.length === 0) {
      if (idle) return
      // Nothing in flight right now — give late mounters one recheck
      // window before concluding the clone has settled.
      idle = true
      await sleep(CAPTURE_SETTLE_RECHECK_MS)
      continue
    }
    idle = false
    await Promise.race([Promise.all(pending.map(waitForImage)), sleep(Math.max(0, deadline - Date.now()))])
  }
}

/**
 * 捕获 iframe 内部文档的完整内容快照
 */
export interface CaptureScrollableIframeOptions {
  /**
   * Keep the capture inside a restricted preview's resource policy (`data:`, `blob:`, `file:` only): never fetch
   * stylesheets, fonts or images from the parent renderer that the sandboxed document itself could not load.
   */
  restrictToLocalResources?: boolean
  /** Preserve viewport-fixed content when the full raster will be cropped to the current scroll position. */
  preserveViewportFixedElements?: boolean
}

const LOCAL_RESOURCE_PROTOCOLS = new Set(['data:', 'blob:', 'file:'])

function isLocalResourceUrl(url: string, baseUrl: string): boolean {
  try {
    return LOCAL_RESOURCE_PROTOCOLS.has(new URL(url, baseUrl).protocol)
  } catch {
    return false
  }
}

const RESOURCE_ATTRIBUTES = ['src', 'poster', 'data', 'xlink:href'] as const

/**
 * Lists the candidate URLs of a `srcset`. As in the HTML parser, a URL runs to the next whitespace, so commas inside
 * data URLs belong to it. Commas that end a URL are left in place: callers only look at its protocol.
 */
function parseSrcsetUrls(srcset: string): string[] {
  const urls: string[] = []
  let rest = srcset
  while ((rest = rest.replace(/^[\t\n\f\r ,]+/, ''))) {
    const [url] = rest.match(/^[^\t\n\f\r ]+/)!
    urls.push(url)
    rest = rest.slice(url.length)
    // Descriptors run to the next comma outside parentheses, unless a comma already closed the candidate.
    if (!url.endsWith(',')) rest = rest.replace(/^(?:\([^)]*\)?|[^,(]+)*/, '')
  }
  return urls
}

/** True when the element references a resource outside the local-only policy. */
function hasNonLocalResource(el: Element, baseUrl: string): boolean {
  const tag = el.tagName.toLowerCase()
  const attrs: string[] = [...RESOURCE_ATTRIBUTES]
  if (tag === 'link' || tag === 'image' || tag === 'use') attrs.push('href')
  for (const attr of attrs) {
    const value = el.getAttribute(attr)
    if (value && !value.startsWith('#') && !isLocalResourceUrl(value.trim(), baseUrl)) return true
  }
  const srcset = el.getAttribute('srcset')
  return srcset !== null && parseSrcsetUrls(srcset).some((url) => !isLocalResourceUrl(url, baseUrl))
}

/**
 * html-to-image only embeds an image's `src`, so an image with just a `srcset` fails the whole export. Pins the candidate
 * the browser rendered as `src`, at its laid-out size (a 2x pick loses its density); returns a restore function.
 */
async function pinLocalSrcsetImages(doc: Document, win: Window): Promise<() => void> {
  const restores: Array<() => void> = []
  const images = Array.from(doc.querySelectorAll<HTMLImageElement>('img[srcset]')).filter(
    (image) => !hasNonLocalResource(image, doc.baseURI)
  )
  await Promise.all(
    images.map(async (image) => {
      for (const name of ['src', 'srcset', 'style', 'loading']) {
        const value = image.getAttribute(name)
        restores.push(() => (value === null ? image.removeAttribute(name) : image.setAttribute(name, value)))
      }
      image.loading = 'eager'
      if (!image.complete) await waitForSwapSettle(image)
      const { width, height } = win.getComputedStyle(image)
      const source = image.currentSrc || image.getAttribute('src') || TRANSPARENT_IMAGE_PLACEHOLDER
      image.style.width = width
      image.style.height = height
      image.removeAttribute('srcset')
      image.src = source
      await waitForSwapSettle(image)
    })
  )
  return () => restores.forEach((restore) => restore())
}

const CSS_URL_PROPERTIES = [
  'background-image',
  'border-image-source',
  'list-style-image',
  'mask-image',
  '-webkit-mask-image',
  'mask-border-source'
] as const
/** Exported for tests. */
export interface CssUrlToken {
  /** Start index of the whole `url(...)` token in the source text. */
  start: number
  /** End index (exclusive) of the whole token. */
  end: number
  /** Parsed URL value with CSS escapes resolved. */
  url: string
}

const CSS_WHITESPACE = new Set([' ', '\t', '\n', '\r', '\f'])

/** Resolves one CSS escape sequence; `pos` points just after the backslash. Returns the char(s) and next index. */
function readCssEscape(text: string, pos: number): { value: string; next: number } {
  if (pos >= text.length) return { value: '', next: pos }
  if (/[0-9a-fA-F]/.test(text[pos])) {
    let hex = ''
    let i = pos
    while (i < text.length && hex.length < 6 && /[0-9a-fA-F]/.test(text[i])) hex += text[i++]
    if (i < text.length && CSS_WHITESPACE.has(text[i])) i++ // one whitespace after a hex escape is part of it
    const codePoint = parseInt(hex, 16)
    return { value: codePoint === 0 || codePoint > 0x10ffff ? '\uFFFD' : String.fromCodePoint(codePoint), next: i }
  }
  return { value: text[pos], next: pos + 1 }
}

/**
 * Finds every CSS `url()` token in `text`. Unlike a regex this follows the CSS Syntax url-token rules, so it handles
 * quoted values containing `)`, CSS escapes (including escaped `)` in unquoted values), a case-insensitive `url` name
 * and surrounding whitespace, and it never mistakes url-like text inside strings or comments for a real token.
 * Malformed (bad-url) tokens are skipped: the CSS parser drops those declarations, so they never cause a fetch.
 */
export function parseCssUrlTokens(text: string): CssUrlToken[] {
  const tokens: CssUrlToken[] = []
  const n = text.length
  let i = 0
  while (i < n) {
    const c = text[i]
    if (c === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2)
      i = close === -1 ? n : close + 2
      continue
    }
    if (c === '"' || c === "'") {
      i++
      while (i < n && text[i] !== c) i += text[i] === '\\' ? 2 : 1
      i++ // closing quote (or past the end of an unterminated string)
      continue
    }
    if (/[A-Za-z_-]/.test(c)) {
      const start = i
      let ident = ''
      while (i < n && /[\w-]/.test(text[i])) ident += text[i++]
      if (ident.toLowerCase() === 'url') {
        let j = i
        while (j < n && CSS_WHITESPACE.has(text[j])) j++
        if (text[j] === '(') {
          j++
          while (j < n && CSS_WHITESPACE.has(text[j])) j++
          let url = ''
          let valid = true
          const quote = text[j]
          if (quote === '"' || quote === "'") {
            j++
            while (j < n && text[j] !== quote) {
              if (text[j] === '\\') {
                const escape = readCssEscape(text, j + 1)
                url += escape.value
                j = escape.next
              } else {
                url += text[j++]
              }
            }
            if (j >= n) valid = false
            else j++ // closing quote
            while (j < n && CSS_WHITESPACE.has(text[j])) j++
            if (text[j] !== ')') valid = false
          } else {
            while (j < n && text[j] !== ')') {
              const ch = text[j]
              if (ch === '\\') {
                const escape = readCssEscape(text, j + 1)
                url += escape.value
                j = escape.next
              } else if (CSS_WHITESPACE.has(ch)) {
                let k = j
                while (k < n && CSS_WHITESPACE.has(text[k])) k++
                if (text[k] === ')') {
                  j = k
                  break
                }
                valid = false // whitespace in the middle of an unquoted url: bad-url token
                j = k
              } else if (ch === '"' || ch === "'" || ch === '(') {
                valid = false // bad-url token per the CSS Syntax spec
                j++
              } else {
                url += ch
                j++
              }
            }
          }
          if (j < n && text[j] === ')') j++
          else valid = false
          if (valid) tokens.push({ start, end: j, url })
          i = j
          continue
        }
      }
      continue
    }
    i++
  }
  return tokens
}

/** True when a parsed CSS url() value references a resource outside the local-only policy. */
function isNonLocalCssUrl(url: string, baseUrl: string): boolean {
  const trimmed = url.trim()
  return trimmed !== '' && !trimmed.startsWith('#') && !isLocalResourceUrl(trimmed, baseUrl)
}

/**
 * What a neutralizer changed and how to put it back. `neutralized` is false when nothing in the subtree pointed
 * outside the local-only policy, which means a capture failure there was not a blocked resource.
 */
interface Neutralization {
  restore: () => void
  neutralized: boolean
}

/** Neutralizes computed CSS `url()` values that point outside the local-only policy; returns what it changed. */
function neutralizeNonLocalCssUrls(root: ParentNode, win: Window, baseUrl: string): Neutralization {
  const restores: Array<() => void> = []
  root.querySelectorAll<HTMLElement>('*').forEach((el) => {
    const computed = win.getComputedStyle(el)
    for (const property of CSS_URL_PROPERTIES) {
      const value = computed.getPropertyValue(property)
      if (!value || !value.toLowerCase().includes('url(')) continue
      const hasRemote = parseCssUrlTokens(value).some((token) => isNonLocalCssUrl(token.url, baseUrl))
      if (!hasRemote) continue
      const previousValue = el.style.getPropertyValue(property)
      const previousPriority = el.style.getPropertyPriority(property)
      el.style.setProperty(property, 'none', 'important')
      restores.push(() => {
        if (previousValue) el.style.setProperty(property, previousValue, previousPriority)
        else el.style.removeProperty(property)
      })
    }
  })
  return { restore: () => restores.forEach((restore) => restore()), neutralized: restores.length > 0 }
}

const XLINK_NS = 'http://www.w3.org/1999/xlink'
const SVG_RESOURCE_ATTRIBUTES = ['href', 'src', 'poster', 'data'] as const
const LOCAL_CSS_URL_PLACEHOLDER = 'url("data:,")'

/** Rewrites every `url()` token that points outside the local-only policy to a blank local placeholder. Exported for tests. */
export function neutralizeCssText(text: string, baseUrl: string): string {
  const tokens = parseCssUrlTokens(text)
  if (tokens.length === 0) return text
  let out = ''
  let last = 0
  for (const token of tokens) {
    out += text.slice(last, token.start)
    out += isNonLocalCssUrl(token.url, baseUrl) ? LOCAL_CSS_URL_PLACEHOLDER : text.slice(token.start, token.end)
    last = token.end
  }
  return out + text.slice(last)
}

/**
 * html-to-image deep-clones `<svg>` subtrees without applying its `filter` and then fetches every `<image>` URL it
 * finds there. Strip non-local resource references (`href`/`xlink:href` on image, use, feImage, pattern, etc., inline
 * styles and `<style>` text) from every SVG subtree before cloning; returns a function that restores them.
 */
function neutralizeNonLocalSvgResources(root: ParentNode, baseUrl: string): Neutralization {
  const restores: Array<() => void> = []
  root.querySelectorAll('svg').forEach((svg) => {
    const nodes: Element[] = [svg, ...Array.from(svg.querySelectorAll('*'))]
    for (const el of nodes) {
      for (const attr of SVG_RESOURCE_ATTRIBUTES) {
        const value = el.getAttribute(attr)
        if (value && !value.trim().startsWith('#') && !isLocalResourceUrl(value.trim(), baseUrl)) {
          if (el.localName === 'image' && attr === 'href') el.setAttribute(attr, TRANSPARENT_IMAGE_PLACEHOLDER)
          else el.removeAttribute(attr)
          restores.push(() => el.setAttribute(attr, value))
        }
      }
      const xlink = el.getAttributeNS(XLINK_NS, 'href')
      if (xlink && !xlink.trim().startsWith('#') && !isLocalResourceUrl(xlink.trim(), baseUrl)) {
        if (el.localName === 'image') el.setAttributeNS(XLINK_NS, 'xlink:href', TRANSPARENT_IMAGE_PLACEHOLDER)
        else el.removeAttributeNS(XLINK_NS, 'href')
        restores.push(() => el.setAttributeNS(XLINK_NS, 'xlink:href', xlink))
      }
      const srcset = el.getAttribute('srcset')
      if (srcset) {
        el.removeAttribute('srcset')
        restores.push(() => el.setAttribute('srcset', srcset))
      }
      const style = el.getAttribute('style')
      if (style && style.toLowerCase().includes('url(')) {
        const next = neutralizeCssText(style, baseUrl)
        if (next !== style) {
          el.setAttribute('style', next)
          restores.push(() => el.setAttribute('style', style))
        }
      }
      for (const attr of [
        'fill',
        'stroke',
        'filter',
        'mask',
        'clip-path',
        'marker-start',
        'marker-mid',
        'marker-end'
      ]) {
        const value = el.getAttribute(attr)
        if (value && value.toLowerCase().includes('url(')) {
          const next = neutralizeCssText(value, baseUrl)
          if (next !== value) {
            el.setAttribute(attr, next)
            restores.push(() => el.setAttribute(attr, value))
          }
        }
      }
      if (el.tagName.toLowerCase() === 'style' && el.textContent?.toLowerCase().includes('url(')) {
        const text = el.textContent
        const next = neutralizeCssText(text.replace(/@import[^;]*;?/gi, ''), baseUrl)
        if (next !== text) {
          el.textContent = next
          restores.push(() => {
            el.textContent = text
          })
        }
      }
    }
  })
  return { restore: () => restores.reverse().forEach((restore) => restore()), neutralized: restores.length > 0 }
}

/** Overrides blocked pseudo-element URLs during cloning, preserving the remaining computed styles. */
function neutralizeNonLocalPseudoResources(doc: Document, win: Window): () => void {
  const changes: Array<{ el: Element; pseudo: string; properties: Array<[string, string]> }> = []
  for (const el of doc.querySelectorAll('*')) {
    for (const pseudo of ['::before', '::after']) {
      const computed = win.getComputedStyle(el, pseudo)
      const properties: Array<[string, string]> = []
      for (const property of Array.from(computed)) {
        const value = computed.getPropertyValue(property)
        const next = neutralizeCssText(value, doc.baseURI)
        if (next !== value) properties.push([property, next])
      }
      if (properties.length) changes.push({ el, pseudo, properties })
    }
  }
  if (changes.length === 0) return () => {}

  const marker = 'data-cs-capture-pseudo'
  const attributes = new Map<Element, string | null>()
  const style = doc.createElement('style')
  const restore = () => {
    style.remove()
    for (const [el, value] of attributes) {
      if (value === null) el.removeAttribute(marker)
      else el.setAttribute(marker, value)
    }
  }
  try {
    // Important declarations in the first anonymous layer outrank existing author rules, regardless of specificity.
    doc.head.prepend(style)
    const sheet = style.sheet!
    const layer = sheet.cssRules[sheet.insertRule('@layer {}')] as CSSGroupingRule
    for (const { el, pseudo, properties } of changes) {
      if (!attributes.has(el)) {
        attributes.set(el, el.getAttribute(marker))
        el.setAttribute(marker, String(attributes.size))
      }
      const index = layer.insertRule(`[${marker}="${el.getAttribute(marker)}"]${pseudo} {}`)
      const rule = layer.cssRules[index] as CSSStyleRule
      for (const [property, value] of properties) rule.style.setProperty(property, value, 'important')
    }
    return restore
  } catch (error) {
    restore()
    throw error
  }
}

/** Reject surfaces the local-only clone cannot safely traverse. Never retry these without restrictions. */
function assertRestrictedCaptureIsSafe(doc: Document, win: Window): void {
  for (const el of doc.querySelectorAll('*')) {
    // html-to-image enters nested documents and open shadow roots, including SVG descendants
    // where its filter is bypassed. Until those trees have a policy-aware cloner, fail closed.
    if (el.localName === 'iframe' || el.shadowRoot) {
      throw new Error('Restricted image capture does not support nested frames or shadow roots')
    }
    // The library serializes pseudo-element computed styles separately from the element.
    for (const pseudo of ['::before', '::after']) {
      const style = win.getComputedStyle(el, pseudo)
      for (const property of Array.from(style)) {
        const value = style.getPropertyValue(property)
        if (value.toLowerCase().includes('url(') && neutralizeCssText(value, doc.baseURI) !== value) {
          throw new Error('Restricted image capture cannot export remote pseudo-element resources')
        }
      }
    }
  }
}

const EXCLUDED_SCROLL_CONTAINER_TAGS = new Set([
  'textarea',
  'input',
  'select',
  'iframe',
  'canvas',
  'video',
  'img',
  'svg'
])
const TABLE_STRUCTURAL_TAGS = new Set(['table', 'thead', 'tbody', 'tfoot', 'tr', 'colgroup'])
const OVERFLOW_SCROLL_VALUES = new Set(['auto', 'scroll', 'hidden', 'overlay'])
const STICKY_OFFSET_EPSILON = 0.01

type StyledElement = HTMLElement | SVGElement

function isStyledElement(node: Node, iframeWin: Window & typeof globalThis): node is StyledElement {
  // Nodes inside the iframe belong to the iframe's realm, not the parent window's constructors.
  return node instanceof iframeWin.HTMLElement || node instanceof iframeWin.SVGElement
}

function restoreElementScroll(el: Element, left: number, top: number): void {
  if (typeof el.scrollTo === 'function') {
    try {
      el.scrollTo({ left, top, behavior: 'instant' })
      return
    } catch {
      // Fallback for environments (e.g. jsdom) that lack scrollTo or reject ScrollToOptions.
    }
  }
  el.scrollLeft = left
  el.scrollTop = top
}

function findNearestScrollContainer(el: Element, doc: Document, win: Window): Element | null {
  for (let parent = el.parentElement; parent; parent = parent.parentElement) {
    if (parent === doc.documentElement || parent === doc.scrollingElement) return parent
    const style = win.getComputedStyle(parent)
    if (OVERFLOW_SCROLL_VALUES.has(style.overflowX) || OVERFLOW_SCROLL_VALUES.has(style.overflowY)) return parent
  }
  return null
}

/**
 * html-to-image serializes cloned DOM via SVG `<foreignObject>`, which drops runtime `scrollTop`/`scrollLeft`.
 * Temporarily translates inner scrolled contents and neutralizes sticky descendants before cloning, then restores both.
 */
function applyInnerScrollOffsets(doc: Document, win: Window): () => void {
  const iframeWin = win as Window & typeof globalThis
  const scrolledContainers: Array<{ el: Element; left: number; top: number }> = []

  for (const el of doc.querySelectorAll('*')) {
    if (el === doc.documentElement || el === doc.scrollingElement) continue
    if (EXCLUDED_SCROLL_CONTAINER_TAGS.has(el.localName)) continue
    if (el.scrollTop !== 0 || el.scrollLeft !== 0) {
      scrolledContainers.push({ el, left: el.scrollLeft, top: el.scrollTop })
    }
  }
  if (scrolledContainers.length === 0) return () => {}

  // Step 1: Read-only collection of sticky displacement before mutating any container child transform.
  const stickyOffsets: Array<{ el: StyledElement; dx: number; dy: number }> = []
  for (const { el: container } of scrolledContainers) {
    for (const node of container.querySelectorAll('*')) {
      if (!isStyledElement(node, iframeWin)) continue
      if (win.getComputedStyle(node).position !== 'sticky') continue
      if (findNearestScrollContainer(node, doc, win) !== container) continue

      const liveRect = node.getBoundingClientRect()
      const prevStyle = node.getAttribute('style')
      let staticRect: DOMRect
      try {
        node.style.setProperty('position', 'static', 'important')
        staticRect = node.getBoundingClientRect()
      } finally {
        if (prevStyle === null) node.removeAttribute('style')
        else node.setAttribute('style', prevStyle)
      }
      const dx = liveRect.left - staticRect.left
      const dy = liveRect.top - staticRect.top
      if (Math.abs(dx) > STICKY_OFFSET_EPSILON || Math.abs(dy) > STICKY_OFFSET_EPSILON) {
        stickyOffsets.push({ el: node, dx, dy })
      }
    }
  }

  // Step 2: Merge container scroll translations and sticky counter-offsets into one inline style pass.
  const offsets = new Map<StyledElement, { dx: number; dy: number; neutralizeSticky: boolean }>()
  const textWrappers: Array<{ container: Element; wrapper: HTMLDivElement }> = []
  const styleRestores: Array<() => void> = []
  const addOffset = (el: StyledElement, dx: number, dy: number, neutralizeSticky = false) => {
    const entry = offsets.get(el)
    if (entry) {
      entry.dx += dx
      entry.dy += dy
      entry.neutralizeSticky ||= neutralizeSticky
    } else {
      offsets.set(el, { dx, dy, neutralizeSticky })
    }
  }

  for (const { el: container, left, top } of scrolledContainers) {
    if (!TABLE_STRUCTURAL_TAGS.has(container.localName)) {
      let inlineNodes: Node[] = []
      const wrapInlineText = () => {
        if (inlineNodes.some((node) => node.nodeType === 3 && (node.textContent?.trim().length ?? 0) > 0)) {
          const styles = inlineNodes.flatMap((node) => {
            if (!isStyledElement(node, iframeWin)) return []
            return [node, ...node.querySelectorAll('*')]
              .filter((el) => isStyledElement(el, iframeWin))
              .map((el) => {
                const original = el.getAttribute('style')
                const computed = win.getComputedStyle(el)
                const properties = Array.from(computed).map((name) => [name, computed.getPropertyValue(name)])
                return { el, original, properties }
              })
          })
          for (const { el, original, properties } of styles) {
            for (const [name, value] of properties) el.style.setProperty(name, value)
            styleRestores.push(() => {
              if (original === null) el.removeAttribute('style')
              else el.setAttribute('style', original)
            })
          }
          const wrapper = doc.createElement('div')
          container.insertBefore(wrapper, inlineNodes[0])
          for (const node of inlineNodes) wrapper.appendChild(node)
          textWrappers.push({ container, wrapper })
        }
        inlineNodes = []
      }
      for (const node of Array.from(container.childNodes)) {
        if (isStyledElement(node, iframeWin)) {
          const style = win.getComputedStyle(node)
          if (
            (style.display && !style.display.startsWith('inline') && style.display !== 'contents') ||
            style.position === 'fixed' ||
            style.position === 'absolute'
          ) {
            wrapInlineText()
            continue
          }
        }
        inlineNodes.push(node)
      }
      wrapInlineText()
    }
    for (const child of Array.from(container.children)) {
      if (!isStyledElement(child, iframeWin)) continue
      const childStyle = win.getComputedStyle(child)
      if (childStyle.position === 'fixed') continue
      if (
        childStyle.position === 'absolute' &&
        child instanceof iframeWin.HTMLElement &&
        child.offsetParent &&
        !container.contains(child.offsetParent)
      ) {
        continue
      }
      addOffset(child, -left, -top)
    }
  }

  for (const { el, dx, dy } of stickyOffsets) {
    addOffset(el, dx, dy, true)
  }

  for (const [el, { dx, dy, neutralizeSticky }] of offsets) {
    const prevStyle = el.getAttribute('style')
    const existingTransform = win.getComputedStyle(el).transform
    if (neutralizeSticky) {
      el.style.setProperty('position', 'relative', 'important')
      el.style.setProperty('top', 'auto', 'important')
      el.style.setProperty('right', 'auto', 'important')
      el.style.setProperty('bottom', 'auto', 'important')
      el.style.setProperty('left', 'auto', 'important')
    }
    if (Math.abs(dx) > STICKY_OFFSET_EPSILON || Math.abs(dy) > STICKY_OFFSET_EPSILON) {
      const translate = `translate(${dx}px, ${dy}px)`
      const nextTransform =
        existingTransform && existingTransform !== 'none' ? `${translate} ${existingTransform}` : translate
      el.style.setProperty('transform', nextTransform, 'important')
    }
    styleRestores.push(() => {
      if (prevStyle === null) el.removeAttribute('style')
      else el.setAttribute('style', prevStyle)
    })
  }

  // Step 3: LIFO restore of inline styles, temporary text wrappers, and live scroll positions (if clamped).
  return () => {
    for (let i = styleRestores.length - 1; i >= 0; i--) {
      styleRestores[i]()
    }
    for (let i = textWrappers.length - 1; i >= 0; i--) {
      const { container, wrapper } = textWrappers[i]
      while (wrapper.firstChild) container.insertBefore(wrapper.firstChild, wrapper)
      wrapper.remove()
    }
    for (const { el, left, top } of scrolledContainers) {
      restoreElementScroll(el, left, top)
    }
  }
}

function preserveViewportFixedElements(doc: Document, win: Window): () => void {
  const iframeWin = win as Window & typeof globalThis
  const fixed = Array.from(doc.querySelectorAll<HTMLElement>('*')).flatMap((el) => {
    if (!(el instanceof iframeWin.HTMLElement) || el.offsetParent !== null) return []
    const style = win.getComputedStyle(el)
    if (style.position !== 'fixed') return []
    return [
      {
        el,
        original: el.getAttribute('style'),
        left:
          (Number.parseFloat(style.left) || el.offsetLeft - (Number.parseFloat(style.marginLeft) || 0)) + win.scrollX,
        top: (Number.parseFloat(style.top) || el.offsetTop - (Number.parseFloat(style.marginTop) || 0)) + win.scrollY,
        width: style.width,
        height: style.height,
        margin: style.margin
      }
    ]
  })
  for (const { el, left, top, width, height, margin } of fixed) {
    el.style.setProperty('left', `${left}px`, 'important')
    el.style.setProperty('top', `${top}px`, 'important')
    el.style.setProperty('right', 'auto', 'important')
    el.style.setProperty('bottom', 'auto', 'important')
    el.style.setProperty('width', width, 'important')
    el.style.setProperty('height', height, 'important')
    el.style.setProperty('margin', margin, 'important')
  }
  return () => {
    for (const { el, original } of fixed) {
      if (original === null) el.removeAttribute('style')
      else el.setAttribute('style', original)
    }
  }
}

export async function captureScrollableIframe(
  iframeRef: React.RefObject<HTMLIFrameElement | null>,
  options: CaptureScrollableIframeOptions = {}
): Promise<HTMLCanvasElement | undefined> {
  const restrictToLocalResources = options.restrictToLocalResources === true
  const iframe = iframeRef.current
  if (!iframe?.contentDocument?.defaultView) return undefined

  const doc = iframe.contentDocument
  const win = iframe.contentWindow!

  // 禁用动画以确保捕获静态状态
  const disableAnimations = () => {
    const style = doc.createElement('style')
    style.textContent = `*, *::before, *::after {
      animation: none !important;
      transition: none !important;
      // transform: none !important;
    }`
    doc.head.appendChild(style)
    return style
  }

  // 内联字体以避免跨域问题
  const inlineFonts = async () => {
    const fontFaceRegex = /@font-face[\s\S]*?\}/g
    const fontExtRegex = /\.(woff2?|ttf|otf)(\?|#|$)/i

    const fetchAsDataUrl = async (url: string): Promise<string> => {
      if (restrictToLocalResources && !isLocalResourceUrl(url, doc.baseURI)) return url
      try {
        const res = await fetch(url, { mode: 'cors', credentials: 'omit' })
        if (!res.ok) return url
        const blob = await res.blob()
        return new Promise((resolve) => {
          const reader = new FileReader()
          reader.onloadend = () => resolve(reader.result as string)
          reader.onerror = () => resolve(url)
          reader.readAsDataURL(blob)
        })
      } catch {
        return url
      }
    }

    const processCss = async (cssText: string, baseUrl: string): Promise<string[]> => {
      const fontBlocks: string[] = []
      let match: RegExpExecArray | null

      while ((match = fontFaceRegex.exec(cssText)) !== null) {
        let block = match[0]
        const fontUrls: Array<[string, string]> = []

        for (const token of parseCssUrlTokens(block)) {
          const url = token.url
          if (!url.startsWith('data:') && fontExtRegex.test(url)) {
            try {
              const absoluteUrl = new URL(url, baseUrl).href
              fontUrls.push([block.slice(token.start, token.end), absoluteUrl])
            } catch {
              // ignore
            }
          }
        }

        // 并行处理所有字体URL
        const dataUrls = await Promise.all(
          fontUrls.map(async ([original, url]) => {
            const dataUrl = await fetchAsDataUrl(url)
            return [original, `url(${dataUrl})`] as const
          })
        )

        dataUrls.forEach(([original, replacement]) => {
          block = block.replace(original, replacement)
        })

        fontBlocks.push(block)
      }

      return fontBlocks
    }

    const allFontBlocks: string[] = []

    // 处理外部样式表
    const externalSheets = doc.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')
    await Promise.all(
      Array.from(externalSheets).map(async (link) => {
        if (!link.href) return
        if (restrictToLocalResources && !isLocalResourceUrl(link.href, doc.baseURI)) return
        try {
          const res = await fetch(link.href, { mode: 'cors', credentials: 'omit' })
          if (res.ok) {
            const cssText = await res.text()
            const blocks = await processCss(cssText, link.href)
            allFontBlocks.push(...blocks)
          }
        } catch {
          // ignore
        }
      })
    )

    // 处理内联样式
    const inlineStyles = doc.querySelectorAll('style')
    await Promise.all(
      Array.from(inlineStyles).map(async (style) => {
        const cssText = style.textContent || ''
        const blocks = await processCss(cssText, doc.baseURI)
        allFontBlocks.push(...blocks)
      })
    )

    return allFontBlocks.join('\n')
  }

  const animationStyle = disableAnimations()
  let injectedFontStyle: HTMLStyleElement | null = null
  let restorePseudoResources: (() => void) | undefined
  let restoreSrcsetImages: (() => void) | undefined
  let restoreCssUrls: (() => void) | undefined
  let restoreSvgResources: (() => void) | undefined
  let restoreInnerScrollOffsets: (() => void) | undefined
  let restoreFixedElements: (() => void) | undefined

  const createFontStyle = (css: string): HTMLStyleElement => {
    const style = doc.createElement('style')
    style.setAttribute('data-cs-inline-fonts', 'true')
    style.textContent = css
    doc.head.appendChild(style)
    return style
  }

  try {
    // 等待渲染稳定
    await new Promise((r) => win.requestAnimationFrame(() => win.requestAnimationFrame(() => r(null))))

    if (restrictToLocalResources) {
      restorePseudoResources = neutralizeNonLocalPseudoResources(doc, win)
      assertRestrictedCaptureIsSafe(doc, win)
      restoreSrcsetImages = await pinLocalSrcsetImages(doc, win)
      restoreCssUrls = neutralizeNonLocalCssUrls(doc, win, doc.baseURI).restore
      restoreSvgResources = neutralizeNonLocalSvgResources(doc, doc.baseURI).restore
    }

    // 强制加载懒加载图片
    doc.querySelectorAll('img[loading="lazy"]').forEach((img) => img.setAttribute('loading', 'eager'))

    // 获取字体CSS
    const fontEmbedCSS = await inlineFonts()

    // 将字体 CSS 注入到 iframe 文档中，确保注册到 FontFaceSet
    if (fontEmbedCSS && fontEmbedCSS.trim().length > 0) {
      injectedFontStyle = createFontStyle(fontEmbedCSS)
      // 访问一次以避免被标记为未使用
      if (injectedFontStyle.parentNode == null) {
        doc.head.appendChild(injectedFontStyle)
      }
    }

    // 等待字体就绪，避免序列化时回退到系统字体
    await Promise.race([
      (doc as any).fonts?.ready ?? Promise.resolve(),
      new Promise((resolve) => setTimeout(resolve, 1000))
    ])

    // 计算尺寸
    const { documentElement: de, body: b } = doc
    const totalWidth = Math.max(b.scrollWidth, de.scrollWidth, b.clientWidth, de.clientWidth)
    const totalHeight = Math.max(b.scrollHeight, de.scrollHeight, b.clientHeight, de.clientHeight)

    logger.verbose('Capturing iframe:', { totalWidth, totalHeight })

    // 限制最大尺寸，按比例缩放
    const MAX_SIZE = 32767
    const scale = Math.min(1, MAX_SIZE / Math.max(totalWidth, totalHeight))
    const pixelRatio = (win.devicePixelRatio || 1) * scale

    const styles = win.getComputedStyle(b)
    const backgroundColor = styles.backgroundColor || '#ffffff'
    const color = styles.color || '#000000'

    const htmlToImage = await loadHtmlToImage()
    if (options.preserveViewportFixedElements) restoreFixedElements = preserveViewportFixedElements(doc, win)
    restoreInnerScrollOffsets = applyInnerScrollOffsets(doc, win)

    return await htmlToImage.toCanvas(de, {
      fontEmbedCSS,
      backgroundColor,
      cacheBust: true,
      pixelRatio,
      skipAutoScale: true,
      ...(restrictToLocalResources && {
        filter: (node: Node) =>
          !(node instanceof (win as Window & typeof globalThis).Element) || !hasNonLocalResource(node, doc.baseURI)
      }),
      width: Math.floor(totalWidth),
      height: Math.floor(totalHeight),
      style: {
        backgroundColor,
        color,
        width: `${totalWidth}px`,
        height: `${totalHeight}px`,
        overflow: 'visible',
        display: 'block'
      }
    })
  } catch (error) {
    logger.error('Error capturing iframe:', error as Error)
    return undefined
  } finally {
    restoreInnerScrollOffsets?.()
    restoreFixedElements?.()
    restoreSvgResources?.()
    restoreCssUrls?.()
    restoreSrcsetImages?.()
    restorePseudoResources?.()
    injectedFontStyle?.remove()
    // 恢复动画
    animationStyle.remove()
  }
}

export const captureScrollableIframeAsDataUrl = async (
  iframeRef: React.RefObject<HTMLIFrameElement | null>,
  options?: CaptureScrollableIframeOptions
) => {
  return captureScrollableIframe(iframeRef, options).then((canvas) => {
    if (canvas) {
      return canvas.toDataURL('image/png')
    }
    return Promise.resolve(undefined)
  })
}

export const captureScrollableIframeAsBlob = async (
  iframeRef: React.RefObject<HTMLIFrameElement | null>,
  func: BlobCallback,
  options?: CaptureScrollableIframeOptions
) => {
  await captureScrollableIframe(iframeRef, options).then((canvas) => {
    canvas?.toBlob(func, 'image/png')
  })
}

/**
 * 将 SVG 元素转换为 Canvas 元素。
 * @param svgElement 要转换的 SVG 元素
 * @param scale 缩放比例
 * @returns {Promise<HTMLCanvasElement>} 转换后的 Canvas 元素
 */
export const svgToCanvas = async (svgElement: SVGElement, scale = 3): Promise<HTMLCanvasElement> => {
  // 获取 SVG 尺寸信息
  // 优先使用 viewBox；ECharts 等 SVG 渲染器可能直接设置 width/height 属性且没有 viewBox
  const viewBox = svgElement instanceof SVGSVGElement ? svgElement.viewBox.baseVal : null
  const attrWidth = parseFloat(svgElement.getAttribute('width') || '')
  const attrHeight = parseFloat(svgElement.getAttribute('height') || '')
  const rect = svgElement.getBoundingClientRect()
  const width = viewBox?.width || svgElement.clientWidth || rect.width || attrWidth
  const height = viewBox?.height || svgElement.clientHeight || rect.height || attrHeight

  // 序列化 SVG 内容
  const svgData = new XMLSerializer().serializeToString(svgElement)

  // 创建 Canvas
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')

  if (!ctx) {
    return Promise.reject(new Error('Failed to get canvas context'))
  }

  canvas.width = width * scale
  canvas.height = height * scale

  // Blob URLs containing foreignObject taint Chromium canvases; data URLs preserve HTML labels.
  const svgUrl = await blobToDataUrl(new Blob([svgData], { type: 'image/svg+xml;charset=utf-8' }))

  return new Promise<HTMLCanvasElement>((resolve, reject) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'

    img.onload = () => {
      try {
        ctx.scale(scale, scale)
        ctx.drawImage(img, 0, 0, width, height)
        resolve(canvas)
      } catch (error) {
        reject(new Error(`Failed to draw image on canvas: ${error}`))
      }
    }

    img.onerror = () => {
      reject(new Error('Failed to load SVG image'))
    }

    img.src = svgUrl
  })
}

/**
 * 将 SVG 元素转换为 PNG 格式的 Blob。
 * @param svgElement 要转换的 SVG 元素
 * @param scale 缩放比例
 * @returns {Promise<Blob>} 转换后的 PNG Blob
 */
export const svgToPngBlob = (svgElement: SVGElement, scale = 3): Promise<Blob> => {
  return new Promise((resolve, reject) => {
    svgToCanvas(svgElement, scale)
      .then((canvas) => {
        canvas.toBlob((blob) => {
          if (blob) {
            resolve(blob)
          } else {
            reject(new Error('Failed to create blob from canvas'))
          }
        }, 'image/png')
      })
      .catch(reject)
  })
}

/**
 * 将 SVG 元素转换为 SVG 格式的 Blob。
 * @param svgElement 要转换的 SVG 元素
 * @returns {Blob} 转换后的 SVG Blob
 */
export const svgToSvgBlob = (svgElement: SVGElement): Blob => {
  const svgData = new XMLSerializer().serializeToString(svgElement)
  return new Blob([svgData], { type: 'image/svg+xml' })
}

const INTRINSIC_SVG_LENGTH = /^\s*\+?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?(?:px|pt|pc|mm|cm|in|q|em|ex)?\s*$/i
const COMMA_ALPHA_COLOR = /^(?:rgba|hsla)\([^)]*,\s*([\d.]+)(%?)\s*\)$/i
const SLASH_ALPHA_COLOR = /^[a-z]+\([^)]*\/\s*([\d.]+)(%?)\s*\)$/i
const HEX_ALPHA_COLOR = /^#(?:[0-9a-f]{3}([0-9a-f])|[0-9a-f]{6}([0-9a-f]{2}))$/i

type ColorProbeContext = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D

let colorProbe: ColorProbeContext | null | undefined

const getColorProbe = (): ColorProbeContext | null => {
  if (colorProbe !== undefined) return colorProbe
  const ctx =
    typeof OffscreenCanvas === 'function'
      ? new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })
      : null
  colorProbe =
    ctx &&
    typeof ctx.clearRect === 'function' &&
    typeof ctx.fillRect === 'function' &&
    typeof ctx.getImageData === 'function'
      ? ctx
      : null
  return colorProbe
}

const parseFallbackAlpha = (color: string): number => {
  if (!color || color.toLowerCase() === 'transparent') return 0
  const alphaMatch = COMMA_ALPHA_COLOR.exec(color) ?? SLASH_ALPHA_COLOR.exec(color)
  if (alphaMatch) {
    const value = Number.parseFloat(alphaMatch[1])
    if (!Number.isFinite(value)) return 0
    return Math.min(1, Math.max(0, alphaMatch[2] ? value / 100 : value))
  }
  const hexMatch = HEX_ALPHA_COLOR.exec(color)
  if (hexMatch) {
    const channel = hexMatch[1] ? `${hexMatch[1]}${hexMatch[1]}` : hexMatch[2]
    return Number.parseInt(channel, 16) / 255
  }
  return 1
}

const readColorAlpha = (color: string): number => {
  const trimmed = color.trim()
  if (!trimmed || trimmed.toLowerCase() === 'transparent') return 0
  const probe = getColorProbe()
  if (!probe) return parseFallbackAlpha(trimmed)
  probe.clearRect(0, 0, 1, 1)
  probe.fillStyle = 'rgba(0, 0, 0, 0)'
  probe.fillStyle = trimmed
  probe.fillRect(0, 0, 1, 1)
  return probe.getImageData(0, 0, 1, 1).data[3] / 255
}

const paintOpaqueColor = (layers: string[]): string => {
  const probe = getColorProbe()
  if (!probe) {
    for (let index = layers.length - 1; index >= 0; index -= 1) {
      const layer = layers[index].trim()
      if (parseFallbackAlpha(layer) > 0) return layer
    }
    return '#ffffff'
  }
  probe.clearRect(0, 0, 1, 1)
  for (const layer of layers) {
    probe.fillStyle = 'rgba(0, 0, 0, 0)'
    probe.fillStyle = layer
    probe.fillRect(0, 0, 1, 1)
  }
  const [r, g, b] = probe.getImageData(0, 0, 1, 1).data
  return `#${[r, g, b].map((channel) => channel.toString(16).padStart(2, '0')).join('')}`
}

const getParentAcrossShadow = (element: Element): Element | null => {
  if (element.parentElement) return element.parentElement
  const root = element.getRootNode()
  return root instanceof ShadowRoot ? root.host : null
}

/**
 * Resolves the opaque background colour painted behind `element`, crossing Shadow DOM
 * boundaries and falling back to the document `--background` token.
 */
export const resolveElementSurfaceBackground = (element: Element): string => {
  const layers: string[] = []
  for (let node: Element | null = element; node; node = getParentAcrossShadow(node)) {
    const color = getComputedStyle(node).backgroundColor
    const alpha = readColorAlpha(color)
    if (alpha === 0) continue
    layers.push(color)
    if (alpha >= 1) break
  }
  const page = getComputedStyle(document.documentElement).getPropertyValue('--background').trim() || '#ffffff'
  return paintOpaqueColor(['#ffffff', page, ...layers.reverse()])
}

const hasPositiveIntrinsicSvgLength = (value: string | null): boolean => {
  if (value === null || !INTRINSIC_SVG_LENGTH.test(value)) return false
  const length = Number.parseFloat(value)
  return Number.isFinite(length) && length > 0
}

/**
 * An SVG embedded in the conversation is responsive (`width="100%"`, usually no
 * height), but the same node becomes a replaced image in the full-screen preview.
 * Percentage/missing dimensions give that standalone image the browser's small
 * default intrinsic size, so the viewer's fit and zoom geometry starts from the
 * wrong box. Give only the preview clone an intrinsic vector size.
 *
 * The inline diagram is typically stretched to the chat width (e.g. a `200x80`
 * viewBox shown at `~600px`), while the preview viewer never enlarges past the
 * natural size (`fitScale <= 1`) and zooms via a rasterized CSS transform. A `1x`
 * viewBox restore therefore looks shrunken and blurs on zoom/retina. Scale the
 * restored size up (matching the `3x` PNG export) with a long-edge target so
 * small diagrams fill the fullscreen dialog, capped for memory safety.
 */
const PREVIEW_UPSCALE = 3
const PREVIEW_TARGET_LONG_EDGE = 2400
const PREVIEW_MAX_LONG_EDGE = 4096

const roundPreviewDimension = (value: number): number => Math.max(1, Math.round(value))

const createStandaloneSvgPreview = (svgElement: SVGElement, options: ImagePreviewOptions = {}): SVGElement => {
  const clone = svgElement.cloneNode(true) as SVGElement
  // Responsive inline styles would constrain the standalone `<img>`; the
  // width/height attributes below govern the preview instead.
  clone.style.removeProperty('max-width')
  clone.style.removeProperty('max-height')
  clone.style.removeProperty('width')
  clone.style.removeProperty('height')

  // Inline diagrams render transparently onto their host surface; bake an opaque
  // backdrop into the standalone preview so the dark lightbox scrim cannot bleed through.
  if (readColorAlpha(clone.style.backgroundColor) < 1) {
    const backgroundColor = options.backgroundColor?.trim() || resolveElementSurfaceBackground(svgElement)
    if (readColorAlpha(backgroundColor) > 0) {
      clone.style.setProperty('background-color', backgroundColor)
    }
  }

  if (
    hasPositiveIntrinsicSvgLength(clone.getAttribute('width')) ||
    hasPositiveIntrinsicSvgLength(clone.getAttribute('height'))
  ) {
    return clone
  }

  const viewBox = clone
    .getAttribute('viewBox')
    ?.trim()
    .split(/[\s,]+/)
    .map(Number)
  if (viewBox?.length === 4 && viewBox.every(Number.isFinite) && viewBox[2] > 0 && viewBox[3] > 0) {
    const viewWidth = viewBox[2]
    const viewHeight = viewBox[3]
    const scale = Math.max(PREVIEW_UPSCALE, PREVIEW_TARGET_LONG_EDGE / Math.max(viewWidth, viewHeight))
    let width = roundPreviewDimension(viewWidth * scale)
    let height = roundPreviewDimension(viewHeight * scale)
    const longest = Math.max(width, height)
    if (longest > PREVIEW_MAX_LONG_EDGE) {
      const downscale = PREVIEW_MAX_LONG_EDGE / longest
      width = roundPreviewDimension(width * downscale)
      height = roundPreviewDimension(height * downscale)
    }
    clone.setAttribute('width', String(width))
    clone.setAttribute('height', String(height))
  }

  return clone
}

export type ImageInput = SVGElement | HTMLImageElement | string | Blob

export interface ImagePreviewOptions {
  format?: 'svg' | 'png' | 'jpeg'
  scale?: number
  quality?: number
  backgroundColor?: string
}

/**
 * Resolve any supported image input to a previewable URL. SVG elements and blobs
 * produce an object URL the caller must revoke (test with `url.startsWith('blob:')`).
 */
export const imageInputToPreviewUrl = async (input: ImageInput, options: ImagePreviewOptions = {}): Promise<string> => {
  if (input instanceof SVGElement) {
    const blob =
      options.format === 'svg'
        ? svgToSvgBlob(createStandaloneSvgPreview(input, options))
        : await svgToPngBlob(input, options.scale || 3)
    return URL.createObjectURL(blob)
  }

  if (input instanceof HTMLImageElement) {
    return input.src
  }

  if (typeof input === 'string') {
    return input
  }

  if (input instanceof Blob) {
    return URL.createObjectURL(input)
  }

  throw new Error('Unsupported input type')
}

/**
 * 使用离屏容器测量 DOM 元素的渲染尺寸
 * @param element 要测量的元素
 * @returns 渲染元素的宽度和高度（以像素为单位）
 */
function measureElementSize(element: Element): { width: number; height: number } {
  const clone = element.cloneNode(true) as Element

  // 检查元素类型并重置样式
  if (clone instanceof HTMLElement || clone instanceof SVGElement) {
    clone.style.width = ''
    clone.style.height = ''
    clone.style.position = ''
    clone.style.visibility = ''
  }

  // 创建一个离屏容器
  const container = document.createElement('div')
  container.style.position = 'absolute'
  container.style.top = '-9999px'
  container.style.left = '-9999px'
  container.style.visibility = 'hidden'

  container.appendChild(clone)
  document.body.appendChild(container)

  // 测量并清理
  const rect = clone.getBoundingClientRect()
  document.body.removeChild(container)

  return { width: rect.width, height: rect.height }
}

/**
 * 让 SVG 元素在容器内可缩放，用于“预览”功能。
 * - 补充缺失的 viewBox
 * - 补充缺失的 max-width style
 * - 把 width 改为 100%
 * - 移除 height
 */
export const makeSvgSizeAdaptive = (element: Element): Element => {
  // type guard
  if (!(element instanceof SVGElement)) {
    return element
  }

  const hasViewBox = element.hasAttribute('viewBox')
  const widthStr = element.getAttribute('width')

  let measuredWidth: number | undefined

  // 如果缺少 viewBox 属性，测量元素尺寸来创建
  if (!hasViewBox) {
    const renderedSize = measureElementSize(element)
    if (renderedSize.width > 0 && renderedSize.height > 0) {
      measuredWidth = renderedSize.width
      element.setAttribute('viewBox', `0 0 ${renderedSize.width} ${renderedSize.height}`)
    }
  }

  // 如果没有则设置 max-width
  // 优先使用测量得到的宽度值，否则回退到 width 属性值
  if (!element.style.getPropertyValue('max-width')) {
    if (measuredWidth !== undefined) {
      element.style.setProperty('max-width', `${measuredWidth}px`)
    } else if (widthStr) {
      element.style.setProperty('max-width', widthStr)
    }
  }

  // 调整 width 和 height
  element.setAttribute('width', '100%')
  element.removeAttribute('height')

  // FIXME: 移除 preserveAspectRatio 来避免某些图无法正常预览
  element.removeAttribute('preserveAspectRatio')

  return element
}

/**
 * Whether an SVG node is a KaTeX stretchy glyph (square roots, extensible
 * arrows). KaTeX emits these with a `400em` width, a `0 0 400000 <h>`
 * viewBox, and a `* slice` preserveAspectRatio. They must render exactly
 * where KaTeX placed them: wrapping them in extra boxes (e.g. a
 * `display: contents` context-menu trigger) stops Chromium from painting
 * the SVG, dropping the root sign from formulas.
 */
export function isKatexGeneratedSvg(node: HastElement | undefined): boolean {
  if (!node || node.tagName !== 'svg') return false
  const properties = node.properties ?? {}
  if (properties.id !== undefined || properties.className !== undefined) return false
  if (properties.width !== '400em') return false
  const preserveAspectRatio = properties.preserveAspectRatio
  if (typeof preserveAspectRatio !== 'string' || !preserveAspectRatio.endsWith(' slice')) return false
  const viewBox = properties.viewBox
  if (typeof viewBox !== 'string' || !/^\s*0\s+0\s+400000\s+\d+\s*$/.test(viewBox)) return false
  return !node.children.some(
    (child) => child.type === 'element' && (child.tagName === 'text' || child.tagName === 'tspan')
  )
}

/**
 * 将图片 Blob 转换为 PNG 格式的 Blob
 * @param blob 原始图片 Blob
 * @returns Promise<Blob> 转换后的 PNG Blob
 */
export const convertImageToPng = async (blob: Blob): Promise<Blob> => {
  if (blob.type === 'image/png') {
    return blob
  }

  return new Promise((resolve, reject) => {
    const img = new Image()
    const url = URL.createObjectURL(blob)

    img.onload = () => {
      try {
        const canvas = document.createElement('canvas')
        canvas.width = img.width
        canvas.height = img.height
        const ctx = canvas.getContext('2d')

        if (!ctx) {
          URL.revokeObjectURL(url)
          reject(new Error('Failed to get canvas context'))
          return
        }

        ctx.drawImage(img, 0, 0)
        canvas.toBlob((pngBlob) => {
          URL.revokeObjectURL(url)
          if (pngBlob) {
            resolve(pngBlob)
          } else {
            reject(new Error('Failed to convert image to png'))
          }
        }, 'image/png')
      } catch (error) {
        URL.revokeObjectURL(url)
        reject(error)
      }
    }

    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('Failed to load image for conversion'))
    }

    img.src = url
  })
}

export const transformImageToPng = async (
  blob: Blob,
  transform: { flipX: boolean; flipY: boolean; rotation: number }
): Promise<Blob> => {
  const bitmap = await createImageBitmap(blob)

  try {
    const rotation = ((transform.rotation % 360) + 360) % 360
    const radians = (rotation * Math.PI) / 180
    const canvas = document.createElement('canvas')
    if (rotation % 90 === 0) {
      const swapsDimensions = rotation === 90 || rotation === 270
      canvas.width = swapsDimensions ? bitmap.height : bitmap.width
      canvas.height = swapsDimensions ? bitmap.width : bitmap.height
    } else {
      const sine = Math.abs(Math.sin(radians))
      const cosine = Math.abs(Math.cos(radians))
      canvas.width = Math.ceil(bitmap.width * cosine + bitmap.height * sine)
      canvas.height = Math.ceil(bitmap.width * sine + bitmap.height * cosine)
    }
    const ctx = canvas.getContext('2d')

    if (!ctx) {
      throw new Error('Failed to get canvas context')
    }

    ctx.translate(canvas.width / 2, canvas.height / 2)
    ctx.rotate(radians)
    ctx.scale(transform.flipX ? -1 : 1, transform.flipY ? -1 : 1)
    ctx.drawImage(bitmap, -bitmap.width / 2, -bitmap.height / 2)

    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((pngBlob) => {
        if (pngBlob) {
          resolve(pngBlob)
        } else {
          reject(new Error('Failed to transform image to png'))
        }
      }, 'image/png')
    })
  } finally {
    bitmap.close()
  }
}

/**
 * Decode the percent-encoded body of a non-base64 `data:` URL into raw bytes,
 * expanding each `%XX` escape and UTF-8 encoding any literal characters.
 */
function decodeDataUrlBytes(data: string): Uint8Array {
  const encoder = new TextEncoder()
  const bytes: number[] = []

  for (let index = 0; index < data.length;) {
    const hexByte = data[index] === '%' ? data.slice(index + 1, index + 3) : ''
    if (/^[\da-fA-F]{2}$/.test(hexByte)) {
      bytes.push(Number.parseInt(hexByte, 16))
      index += 3
      continue
    }

    const codePoint = data.codePointAt(index)
    if (codePoint == null) {
      break
    }
    const char = String.fromCodePoint(codePoint)
    bytes.push(...encoder.encode(char))
    index += char.length
  }

  return new Uint8Array(bytes)
}

/**
 * Resolve an image source (`data:` URL, `file://` path, or remote URL) to a Blob.
 * Kept here as a pure image util so both the `ImageViewer` component and the
 * paintings skeleton reveal pipeline can consume it without importing across the
 * renderer's downward-only layering.
 */
export async function getImageBlobFromSource(src: string, options?: { signal?: AbortSignal }): Promise<Blob> {
  if (src.startsWith('data:')) {
    const parseResult = parseDataUrl(src)
    if (!parseResult || !parseResult.mediaType) {
      throw new Error('Invalid image data URL')
    }
    const byteArray = parseResult.isBase64
      ? Base64.toUint8Array(parseResult.data)
      : decodeDataUrlBytes(parseResult.data)
    return assertImageBlob(new Blob([byteArray.slice()], { type: parseResult.mediaType }), src)
  }

  if (src.startsWith('file://')) {
    const path = AbsoluteFilePathSchema.parse(fileUrlToPath(src as FileUrlString))
    const { content, mime } = await ipcApi.request('file.read', {
      handle: createFilePathHandle(path),
      options: { mode: 'full', encoding: 'binary' }
    })
    return assertImageBlob(new Blob([content.slice()], { type: mime }), src)
  }

  const response = await fetch(src, { signal: options?.signal })
  // An error page (404/500 HTML) is not an image — fail so callers can skip/report it.
  if (!response.ok) {
    throw new Error(`Failed to fetch image: ${response.status} ${src}`)
  }
  const blob = await response.blob()
  return assertImageBlob(blob, src)
}

/** Reject explicit non-image responses such as proxy/login pages. */
function assertImageBlob(blob: Blob, src: string): Blob {
  const type = blob.type.trim()
  // Missing or generic MIME leaves image recognition to the browser decoder.
  if (type && type !== 'application/octet-stream' && !type.startsWith('image/')) {
    throw new Error(`Source is not an image (content type ${type}): ${src}`)
  }
  return blob
}

export async function copyImageToClipboard(src: string): Promise<void> {
  // Start the write while the document still has focus from the copy action.
  const png = getImageBlobFromSource(src).then(convertImageToPng)
  const item = new ClipboardItem({ 'image/png': png })
  await Promise.all([png, navigator.clipboard.write([item])])
}
