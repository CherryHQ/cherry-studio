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
 * v1 splits at block boundaries only: a single block taller than a column is
 * left alone in its overflowing column (its own page for single-column
 * documents) rather than being sliced mid-paragraph.
 */

const PT_TO_PX = 96 / 72
const MAX_FLOW_PAGES = 1000

function parseSingleLengthToPx(trimmed: string): number | null {
  const match = trimmed.match(/^([+-]?\d*\.?\d+)(pt|px|pc|in|cm|mm|q|em|rem|%)?$/)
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

export function parseCssLengthToPx(value: string | null | undefined): number | null {
  if (value == null) return null
  const trimmed = value.trim().toLowerCase()
  if (trimmed === '' || trimmed === 'auto' || trimmed === 'none') return null
  if (trimmed.includes('var(')) return null
  if (trimmed.startsWith('calc(') && trimmed.endsWith(')')) {
    // docx-preview expresses header/footer offsets as calc() (e.g.
    // margin-top: calc(36pt - 72pt)); computed style may hand those back
    // unresolved ("calc(-48px)"), so evaluate simple +/- sums of absolute
    // lengths here. Anything unresolvable (%, nested calc) rejects the
    // whole value rather than guessing.
    const inner = trimmed.slice('calc('.length, -1).trim()
    if (inner === '') return null
    const terms: string[] = []
    let depth = 0
    let start = 0
    for (let index = 0; index < inner.length; index += 1) {
      const char = inner[index]
      if (char === '(') depth += 1
      else if (char === ')') depth -= 1
      else if ((char === '+' || char === '-') && depth === 0 && index > start) {
        terms.push(inner.slice(start, index))
        start = index
      }
    }
    terms.push(inner.slice(start))
    let sum = 0
    for (const term of terms) {
      const parsed = parseSingleLengthToPx(term.trim().replace(/\s+/g, ''))
      if (parsed == null) return null
      sum += parsed
    }
    return sum
  }
  if (trimmed.includes('calc(')) return null
  return parseSingleLengthToPx(trimmed)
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

function getLayoutHeight(element: HTMLElement): number {
  try {
    const offsetHeight = (element as { offsetHeight?: number }).offsetHeight
    if (typeof offsetHeight === 'number' && offsetHeight > 0) {
      return offsetHeight
    }
    if (typeof element.getBoundingClientRect === 'function') {
      const rectHeight = element.getBoundingClientRect().height
      if (typeof rectHeight === 'number' && Number.isFinite(rectHeight) && rectHeight > 0) {
        return rectHeight
      }
    }
  } catch {
    // ignore
  }
  return 0
}

function readVerticalMargins(element: HTMLElement): { top: number; bottom: number } {
  const computed = getComputedStyleSafe(element)
  // Inline first: docx-preview sets paragraph and header/footer margins
  // inline (header/footer offsets as calc()), which stays resolvable even
  // where computed style hands calc() back unresolved. Unresolvable inline
  // values (%, var()) fall through to the computed length.
  const inline = element.style
  const top = readLength(inline?.marginTop, computed?.marginTop ?? null) ?? 0
  const bottom = readLength(inline?.marginBottom, computed?.marginBottom ?? null) ?? 0
  return { top, bottom }
}

/** Collapse adjoining margins: max when same sign, sum when mixed. */
function collapseMargins(previous: number, next: number): number {
  if (previous >= 0 && next >= 0) return Math.max(previous, next)
  if (previous <= 0 && next <= 0) return Math.min(previous, next)
  return previous + next
}

function getColumnCount(article: HTMLElement | null | undefined): number {
  if (!article) return 1
  const raw = article.style?.columnCount || getComputedStyleSafe(article)?.columnCount || ''
  const count = Number.parseInt(String(raw), 10)
  return Number.isFinite(count) && count > 1 ? count : 1
}

/** Outer height: layout plus margins, with negative offsets included. */
export function getBlockOuterHeight(element: HTMLElement): number {
  const layoutHeight = getLayoutHeight(element)
  if (layoutHeight <= 0) return 0

  const { top, bottom } = readVerticalMargins(element)
  // Negative margins (headers/footers) offset the height inside padding.
  return Math.max(0, layoutHeight + top + bottom)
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
    // No explicit page size: live clientHeight of a continuous section is
    // the full content height, not a page height, so it cannot ground a
    // per-page capacity. Treat the geometry as unmeasurable.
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

type FlowMetric = { layout: number; top: number; bottom: number }

/**
 * Plan block placement by simulating fragmentation into columns, then pages.
 *
 * Blocks are monolithic in v1, so a block that does not fit in the remaining
 * height of the current column moves to the next column — the leftover space
 * at the column end is wasted. Comparing the aggregate height against
 * `usableHeight * columnCount` misses that waste: 37 indivisible 32px lines
 * total 1184px and fit two 600px columns on paper, yet only 18 lines fit per
 * column (576px), so the 37th line overflows onto a second page. Planning
 * column by column gives the true page count (used both for the
 * fits-on-one-page check and for the actual split) and subsumes the
 * single-column case, where each page holds one column.
 *
 * Adjoining margins collapse within a column; a block starting a column
 * carries its own top and bottom margins, matching the earlier single-column
 * packing. Unmeasurable blocks (layout 0) stay on the current page.
 */
function planFlowPages(metrics: FlowMetric[], usableHeight: number, columnCount: number): number[] {
  const assignments: number[] = []
  let pageIndex = 0
  let columnIndex = 0
  let columnHeight = 0
  let previousBottom: number | null = null
  let hasBlocksInColumn = false

  const advanceColumn = (): void => {
    columnHeight = 0
    previousBottom = null
    hasBlocksInColumn = false
    columnIndex += 1
    if (columnIndex >= columnCount) {
      columnIndex = 0
      pageIndex += 1
    }
  }

  for (const metric of metrics) {
    if (metric.layout <= 0) {
      assignments.push(pageIndex)
      continue
    }
    const ownHeight = Math.max(0, metric.layout + metric.top + metric.bottom)
    if (!hasBlocksInColumn) {
      // First block in a column is placed even when taller than the column:
      // it overflows its column alone instead of looping.
      columnHeight = ownHeight
    } else {
      const nextHeight =
        columnHeight -
        (previousBottom ?? 0) +
        collapseMargins(previousBottom ?? 0, metric.top) +
        metric.layout +
        metric.bottom
      if (nextHeight > usableHeight) {
        advanceColumn()
        columnHeight = ownHeight
      } else {
        columnHeight = nextHeight
      }
    }
    previousBottom = metric.bottom
    hasBlocksInColumn = true
    assignments.push(pageIndex)
  }
  return assignments
}

function cloneEmptySection(section: HTMLElement): HTMLElement {
  const clone = section.cloneNode(false) as HTMLElement
  clone.removeAttribute('id')
  clone.removeAttribute('data-docx-preview-page')
  return clone
}

/** Clone header/footer chrome for a flow page, dropping ids so repeating the chrome does not duplicate them. */
function cloneChrome(source: HTMLElement): HTMLElement {
  const clone = source.cloneNode(true) as HTMLElement
  clone.removeAttribute('id')
  clone.querySelectorAll('[id]').forEach((node) => node.removeAttribute('id'))
  return clone
}

/**
 * Split a single continuous section into page-sized sections.
 * Returns the pages now in the DOM (original section when no split was needed).
 * Never throws: on any unexpected structure it returns the input unchanged.
 */
export function paginateContinuousDocument(body: HTMLElement): HTMLElement[] {
  let restoreFlowNodes: (() => void) | null = null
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
    // A continuous section-property change (e.g. a column-count change) makes
    // docx-preview emit one <article> per section inside a single <section>.
    // Blocks are measured at their original article's width/columns, so
    // flattening articles with different column layouts into the first
    // article's template would rewrap them at stale heights. Leave such
    // sections untouched rather than paginating them incorrectly. Articles
    // contributing no flow nodes (e.g. the empty trailing article after a
    // final section break) do not count.
    const articles = directChildren.filter(
      (child): child is HTMLElement => child instanceof HTMLElement && child.tagName.toUpperCase() === 'ARTICLE'
    )
    const contributingArticles = articles.filter((article) =>
      Array.from(article.childNodes).some(
        (child) => child.nodeType !== Node.TEXT_NODE || (child.textContent ?? '').trim() !== ''
      )
    )
    const columnKey = (article: HTMLElement): string =>
      `${getColumnCount(article)}|${article.style?.columnGap ?? ''}|${article.style?.columnRule ?? ''}`
    if (
      contributingArticles.length > 1 &&
      contributingArticles.some((article) => columnKey(article) !== columnKey(contributingArticles[0]))
    ) {
      return sections
    }
    const templateArticle = contributingArticles[0] ?? firstArticle
    // Multi-column articles fragment across columns; placement is planned
    // per column below rather than by aggregate height.
    const columnCount = getColumnCount(templateArticle)
    const hasArticles = firstArticle != null
    const articleTemplate = hasArticles && templateArticle ? (templateArticle.cloneNode(false) as HTMLElement) : null

    // Snapshot positions so the overflow guard can restore moved nodes.
    // Footnote/endnote lists are included: they move to the last page late in
    // the split, and a failure there must not lose them from the section.
    const placements = [...flowNodes, ...notesSources].map((node) => ({
      node,
      parent: node.parentNode,
      next: node.nextSibling
    }))
    const committedSections: HTMLElement[] = []
    restoreFlowNodes = () => {
      for (let index = committedSections.length - 1; index >= 0; index -= 1) {
        committedSections[index].remove()
      }
      for (let index = placements.length - 1; index >= 0; index -= 1) {
        const { node, parent, next } = placements[index]
        if (!parent || node.parentNode === parent) continue
        try {
          if (next && next.parentNode === parent) parent.insertBefore(node, next)
          else parent.appendChild(node)
        } catch {
          // ignore
        }
      }
    }

    const metrics = flowNodes.map((node) => {
      if (!(node instanceof HTMLElement)) return { layout: 0, top: 0, bottom: 0 }
      const layout = getLayoutHeight(node)
      if (layout <= 0) return { layout: 0, top: 0, bottom: 0 }
      const { top, bottom } = readVerticalMargins(node)
      return { layout, top, bottom }
    })
    // jsdom has no layout: every height is 0. That means "cannot measure",
    // not "fits on one page" — but without mocks there is nothing to split
    // on, so leave the DOM untouched (preserves existing jsdom behaviour).
    if (metrics.every((metric) => metric.layout <= 0)) return sections

    // Plan placement column by column (collapsing adjoining margins within
    // a column). The plan decides whether the content fits on one page and
    // where the split falls, so the two can never disagree. It is computed
    // before any node is moved, so the page-limit guard below can bail out
    // with the DOM untouched instead of losing already-moved blocks.
    const plan = planFlowPages(metrics, usableHeight, columnCount)
    const plannedPages = plan.reduce((max, pageIndex) => Math.max(max, pageIndex), -1) + 1
    if (plannedPages <= 1) return sections
    if (plannedPages > MAX_FLOW_PAGES) return sections

    const sectionTemplate = cloneEmptySection(section)

    type FlowPage = { section: HTMLElement; container: HTMLElement }
    const pages: FlowPage[] = []
    const newPage = (): FlowPage => {
      const pageSection = sectionTemplate.cloneNode(false) as HTMLElement
      if (headerSource) pageSection.appendChild(cloneChrome(headerSource))
      const container = hasArticles && articleTemplate ? (articleTemplate.cloneNode(false) as HTMLElement) : pageSection
      if (hasArticles && articleTemplate) pageSection.appendChild(container)
      const page = { section: pageSection, container }
      pages.push(page)
      return page
    }

    // Execute the plan: create pages on demand and append each node to its
    // planned page. Oversized blocks already occupy a column on their own in
    // the plan, so no empty page is forced before them.
    flowNodes.forEach((node, index) => {
      const pageIndex = plan[index] ?? 0
      while (pages.length <= pageIndex) newPage()
      pages[pageIndex].container.appendChild(node)
    })

    // Footers come after the flow content on every page (notes are inserted
    // before the footer on the last page below). Deferring the append keeps
    // header/content/footer order intact for pages without an <article>.
    for (const page of pages) {
      if (footerSource) page.section.appendChild(cloneChrome(footerSource))
    }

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
      committedSections.push(page.section)
    }
    parent.removeChild(section)
    restoreFlowNodes = null

    return pages.map((page) => page.section)
  } catch {
    // Pagination must never break the preview itself.
    try {
      restoreFlowNodes?.()
    } catch {
      // ignore
    }
    try {
      return Array.from(body.querySelectorAll<HTMLElement>('section'))
    } catch {
      return []
    }
  }
}
