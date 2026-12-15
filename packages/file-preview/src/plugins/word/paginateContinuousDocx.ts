/**
 * Flow pagination for DOCX previews without explicit page breaks.
 *
 * `docx-preview` only starts a new `<section>` on an explicit `w:br w:type="page"`,
 * `lastRenderedPageBreak` (when not ignored) or a section-property change.
 * Generator-produced documents (python-docx, etc.) contain none of those markers,
 * so `renderAsync({ breakPages: true })` yields a single tall section and the
 * preview shows a misleading `1/1`.
 *
 * This helper splits that single continuous section into page-sized sections by
 * measuring the rendered DOM in the off-screen staging host. It runs after
 * `renderAsync` and before the page count is derived, so the existing toolbar,
 * navigation and selection code works unchanged.
 *
 * v1 splits at block boundaries only: a single block taller than one page is
 * left on its own overflowing page rather than being sliced mid-paragraph.
 */

const PT_TO_PX = 96 / 72
const MAX_FLOW_PAGES = 1000

export function parseCssLengthToPx(value: string | null | undefined): number | null {
  if (value == null) return null
  const trimmed = value.trim().toLowerCase()
  if (trimmed === '' || trimmed === 'auto' || trimmed === 'none') return null
  // Ignore calc()/var() — they cannot be resolved without full layout.
  if (trimmed.includes('calc(') || trimmed.includes('var(')) return null
  const match = trimmed.match(/^(-?\d*\.?\d+)(pt|px|pc|in|cm|mm|q|em|rem|%)?$/)
  if (!match) return null
  const num = Number(match[1])
  if (!Number.isFinite(num)) return null
  const unit = match[2] ?? ''
  switch (unit) {
    case 'px':
    case '':
      return num
    case 'pt':
      return num * PT_TO_PX
    case 'pc':
      // 1pc = 12pt
      return num * 12 * PT_TO_PX
    case 'in':
      return num * 96
    case 'cm':
      return num * (96 / 2.54)
    case 'mm':
      return num * (96 / 25.4)
    case 'q':
      return num * (96 / 25.4 / 4)
    case 'em':
    case 'rem':
      // Best-effort fallback; docx-preview rarely uses these for page geometry.
      return num * 16
    case '%':
      return null
    default:
      return null
  }
}

function readLength(inline: string | null | undefined, computed: string | null | undefined): number | null {
  const fromInline = parseCssLengthToPx(inline)
  if (fromInline != null) return fromInline
  return parseCssLengthToPx(computed)
}

function getComputedStyleSafe(element: HTMLElement): CSSStyleDeclaration | null {
  try {
    const view = element.ownerDocument?.defaultView
    if (!view?.getComputedStyle) return null
    return view.getComputedStyle(element)
  } catch {
    return null
  }
}

/** Outer height of a flow block: layout height plus vertical margins. */
export function getBlockOuterHeight(element: HTMLElement): number {
  let layoutHeight = 0
  try {
    const offsetHeight = (element as { offsetHeight?: number }).offsetHeight
    if (typeof offsetHeight === 'number' && offsetHeight > 0) {
      layoutHeight = offsetHeight
    } else if (typeof element.getBoundingClientRect === 'function') {
      const rectHeight = element.getBoundingClientRect().height
      if (typeof rectHeight === 'number' && Number.isFinite(rectHeight) && rectHeight > 0) {
        layoutHeight = rectHeight
      }
    }
  } catch {
    layoutHeight = 0
  }
  if (layoutHeight <= 0) return 0

  const computed = getComputedStyleSafe(element)
  const marginTop = readLength(undefined, computed?.marginTop ?? null) ?? 0
  const marginBottom = readLength(undefined, computed?.marginBottom ?? null) ?? 0
  return layoutHeight + Math.max(0, marginTop) + Math.max(0, marginBottom)
}

/**
 * Usable content height inside a docx-preview page section:
 * full page height minus vertical padding and header/footer chrome.
 * Returns null when the geometry cannot be determined.
 */
export function getSectionUsableHeight(section: HTMLElement): number | null {
  const computed = getComputedStyleSafe(section)
  const inlineStyle = section.style

  const pageHeight =
    readLength(inlineStyle?.minHeight, computed?.minHeight ?? null) ??
    readLength(inlineStyle?.height, computed?.height ?? null)

  if (pageHeight == null || !(pageHeight > 0)) {
    // Fall back to live layout when no explicit page size is set.
    try {
      const clientHeight = (section as { clientHeight?: number }).clientHeight ?? 0
      if (clientHeight > 0) {
        const paddingTop = readLength(inlineStyle?.paddingTop, computed?.paddingTop ?? null) ?? 0
        const paddingBottom = readLength(inlineStyle?.paddingBottom, computed?.paddingBottom ?? null) ?? 0
        const usable = clientHeight - paddingTop - paddingBottom
        return usable > 0 ? usable : null
      }
    } catch {
      // ignore
    }
    return null
  }

  const paddingTop = readLength(inlineStyle?.paddingTop, computed?.paddingTop ?? null) ?? 0
  const paddingBottom = readLength(inlineStyle?.paddingBottom, computed?.paddingBottom ?? null) ?? 0

  let chromeHeight = 0
  for (const child of Array.from(section.children)) {
    if (!(child instanceof HTMLElement)) continue
    const tag = child.tagName.toUpperCase()
    if (tag === 'HEADER' || tag === 'FOOTER') {
      chromeHeight += getBlockOuterHeight(child)
    }
  }

  const usable = pageHeight - paddingTop - paddingBottom - chromeHeight
  return usable > 0 ? usable : null
}

function isFlowElement(node: Node): node is HTMLElement {
  if (!(node instanceof HTMLElement)) return false
  const tag = node.tagName.toUpperCase()
  return tag !== 'HEADER' && tag !== 'FOOTER'
}

function collectFlowNodes(section: HTMLElement): Node[] {
  const articles = Array.from(section.children).filter(
    (child): child is HTMLElement => child instanceof HTMLElement && child.tagName.toUpperCase() === 'ARTICLE'
  )
  if (articles.length > 0) {
    const nodes: Node[] = []
    for (const article of articles) {
      for (const child of Array.from(article.childNodes)) {
        // Skip pure-whitespace text nodes between blocks.
        if (child.nodeType === Node.TEXT_NODE && (child.textContent ?? '').trim() === '') continue
        nodes.push(child)
      }
    }
    return nodes
  }
  // No <article> wrapper (unexpected from docx-preview, but handle it): treat
  // direct flow children as paginatable content.
  return Array.from(section.childNodes).filter((child) => {
    if (child.nodeType === Node.TEXT_NODE) return (child.textContent ?? '').trim() !== ''
    if (child instanceof HTMLElement) return isFlowElement(child) && child.tagName.toUpperCase() !== 'OL'
    return false
  })
}

function cloneEmptySection(section: HTMLElement): HTMLElement {
  const clone = section.cloneNode(false) as HTMLElement
  clone.removeAttribute('id')
  clone.removeAttribute('data-docx-preview-page')
  return clone
}

/**
 * Split a single continuous section into page-sized sections.
 * Returns the pages now in the DOM (original section when no split was needed).
 * Never throws: on any unexpected structure it returns the input unchanged.
 */
export function paginateContinuousDocument(body: HTMLElement): HTMLElement[] {
  try {
    const sections = Array.from(body.querySelectorAll<HTMLElement>('section'))
    if (sections.length !== 1) return sections
    const section = sections[0]
    if (!section.parentElement) return sections

    const flowNodes = collectFlowNodes(section)
    // A single block cannot be split at block boundaries in v1; leave it on
    // one page (the toolbar hides the misleading count there).
    if (flowNodes.length <= 1) return sections

    const usableHeight = getSectionUsableHeight(section)
    if (usableHeight == null) return sections

    const heights = flowNodes.map((node) => (node instanceof HTMLElement ? getBlockOuterHeight(node) : 0))
    // jsdom has no layout: every height is 0. That means "cannot measure",
    // not "fits on one page" — but without mocks there is nothing to split
    // on, so leave the DOM untouched (preserves existing jsdom behaviour).
    if (heights.every((height) => height <= 0)) return sections

    const totalHeight = heights.reduce((sum, height) => sum + height, 0)
    if (totalHeight <= usableHeight) return sections

    const directChildren = Array.from(section.children)
    const headerSource = directChildren.find(
      (child): child is HTMLElement => child instanceof HTMLElement && child.tagName.toUpperCase() === 'HEADER'
    )
    const footerSource = directChildren.find(
      (child): child is HTMLElement => child instanceof HTMLElement && child.tagName.toUpperCase() === 'FOOTER'
    )
    const notesSources = directChildren.filter(
      (child): child is HTMLElement => child instanceof HTMLElement && child.tagName.toUpperCase() === 'OL'
    )
    const firstArticle = directChildren.find(
      (child): child is HTMLElement => child instanceof HTMLElement && child.tagName.toUpperCase() === 'ARTICLE'
    )
    const hasArticles = firstArticle != null
    const articleTemplate = hasArticles ? (firstArticle.cloneNode(false) as HTMLElement) : null

    const sectionTemplate = cloneEmptySection(section)

    type FlowPage = { section: HTMLElement; container: HTMLElement }
    const pages: FlowPage[] = []
    const newPage = (): FlowPage => {
      const pageSection = sectionTemplate.cloneNode(false) as HTMLElement
      if (headerSource) pageSection.appendChild(headerSource.cloneNode(true))
      const container = hasArticles && articleTemplate ? (articleTemplate.cloneNode(false) as HTMLElement) : pageSection
      if (hasArticles && articleTemplate) pageSection.appendChild(container)
      if (footerSource) {
        // Footer is appended after content; notes are inserted before it on
        // the last page below.
        pageSection.appendChild(footerSource.cloneNode(true))
      }
      const page = { section: pageSection, container }
      pages.push(page)
      if (pages.length > MAX_FLOW_PAGES) throw new Error('flow pagination overflow guard')
      return page
    }

    let current = newPage()
    let currentHeight = 0

    flowNodes.forEach((node, index) => {
      const nodeHeight = heights[index] ?? 0
      const isFirstOnPage = current.container.childNodes.length === 0
      // Oversized single blocks get their own page instead of forcing an
      // empty page before them.
      if (!isFirstOnPage && currentHeight + nodeHeight > usableHeight) {
        current = newPage()
        currentHeight = 0
      }
      current.container.appendChild(node)
      currentHeight += nodeHeight
    })

    // Keep footnotes/endnotes with the last page, before its footer.
    if (notesSources.length > 0 && pages.length > 0) {
      const lastSection = pages[pages.length - 1].section
      const lastFooter = Array.from(lastSection.children).find(
        (child) => child instanceof HTMLElement && child.tagName.toUpperCase() === 'FOOTER'
      )
      for (const notes of notesSources) {
        if (lastFooter) lastSection.insertBefore(notes, lastFooter)
        else lastSection.appendChild(notes)
      }
    }

    // Replace the original tall section with the paginated ones.
    const parent = section.parentElement
    for (const page of pages) {
      parent.insertBefore(page.section, section)
    }
    parent.removeChild(section)

    return pages.map((page) => page.section)
  } catch {
    // Pagination must never break the preview itself.
    try {
      return Array.from(body.querySelectorAll<HTMLElement>('section'))
    } catch {
      return []
    }
  }
}
