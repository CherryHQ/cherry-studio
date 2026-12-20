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
 * Splitting is at block boundaries, except for ordinary paragraphs: a
 * multi-line paragraph that does not fit in the remaining column height is
 * split between line boxes (with Word's 2-line widow/orphan control),
 * unless it carries `keepLines` / `break-inside: avoid` or contains content
 * (images, tables, …) that cannot move between fragments. Other blocks
 * (tables, lists, …) stay monolithic: a block taller than a column is left
 * alone in its overflowing column (its own page for single-column
 * documents) rather than being sliced.
 *
 * Footnote/endnote lists stay with the last page; when they do not fit
 * under the article on that page they get a page of their own instead of
 * silently stretching it. Header/footer chrome is cloned only onto pages
 * where the variant the renderer selected for the continuous section is
 * the variant Word would show; other variants cannot be reconstructed
 * from the rendered DOM, so those pages omit the chrome rather than
 * repeating the wrong one.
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

type FlowMetric = {
  layout: number
  top: number
  bottom: number
  /** Per-line heights (px) for paragraphs that may split between lines; null = monolithic. */
  lines: number[] | null
}

type FlowSegment = {
  blockIndex: number
  pageIndex: number
  /** First line in this fragment, or null when the whole block is placed. */
  startLine: number | null
  /** Exclusive last line in this fragment, or null when the whole block is placed. */
  endLine: number | null
}

type SplitRecord = {
  original: HTMLElement
  fragments: HTMLElement[]
  marginTop: string
  marginBottom: string
}

type LineGroup = { top: number; bottom: number; height: number }

/** Group a range's client rects into line boxes, in document order. */
function groupRectsByLine(rects: ArrayLike<DOMRect>): LineGroup[] {
  const groups: LineGroup[] = []
  for (let index = 0; index < rects.length; index += 1) {
    const rect = rects[index]
    if (!rect || !(rect.height > 0)) continue
    const last = groups[groups.length - 1]
    // Same line when the tops coincide; a top that jumps back up means a new
    // fragment (next column), which is also a new line group.
    if (last && Math.abs(rect.top - last.top) <= 1) {
      last.bottom = Math.max(last.bottom, rect.bottom)
      last.height = last.bottom - last.top
    } else {
      groups.push({ top: rect.top, bottom: rect.bottom, height: rect.bottom - rect.top })
    }
  }
  return groups
}

function getRangeLineGroups(
  doc: Document,
  startNode: Node,
  startOffset: number,
  endNode: Node,
  endOffset: number
): LineGroup[] {
  try {
    const range = doc.createRange()
    range.setStart(startNode, startOffset)
    range.setEnd(endNode, endOffset)
    if (typeof range.getClientRects !== 'function') return []
    return groupRectsByLine(range.getClientRects())
  } catch {
    return []
  }
}

/**
 * Per-line heights for a paragraph. Rect sums can under-report the layout
 * height (paragraph padding), so scale up to match in that case; never scale
 * down — a paragraph fragmented across columns reports only its first
 * fragment's offsetHeight, while its line rects cover every fragment.
 * Returns null when line boxes cannot be measured (jsdom, exotic content),
 * which makes the paragraph monolithic.
 */
function getParagraphLineHeights(paragraph: HTMLElement): number[] | null {
  const doc = paragraph.ownerDocument
  if (!doc?.createRange) return null
  const layout = getLayoutHeight(paragraph)
  if (layout <= 0) return null
  let groups: LineGroup[]
  try {
    const range = doc.createRange()
    range.selectNodeContents(paragraph)
    if (typeof range.getClientRects !== 'function') return null
    groups = groupRectsByLine(range.getClientRects())
  } catch {
    return null
  }
  if (groups.length < 2) return null
  const sum = groups.reduce((total, group) => total + group.height, 0)
  if (!(sum > 0)) return null
  const scale = sum < layout ? layout / sum : 1
  return groups.map((group) => group.height * scale)
}

/** Line heights when the paragraph may be split between lines; null = monolithic. */
function getSplittableParagraphLines(node: Node): number[] | null {
  if (!(node instanceof HTMLElement) || node.tagName.toUpperCase() !== 'P') return null
  // w:keepLines reaches the DOM as a dataset marker from the repo's
  // docx-preview patch (the renderer otherwise drops the property).
  if (node.dataset?.docxKeepLines === 'true') return null
  const computed = getComputedStyleSafe(node)
  const breakInside = (node.style?.breakInside || computed?.breakInside || '').toLowerCase()
  if (breakInside.includes('avoid')) return null
  // Images, tables, formulas, drawings and friends cannot move between
  // paragraph fragments without breaking their layout; keep those monolithic.
  if (node.querySelector('img, table, svg, video, object, iframe, math, canvas, foreignObject')) return null
  return getParagraphLineHeights(node)
}

/**
 * Caret at the first character of `targetLine` (0-based) inside a paragraph,
 * found by walking text nodes and binary-searching the prefix length that
 * first touches that line. Returns null when line boxes are unmeasurable.
 */
function findLineStartCaret(paragraph: HTMLElement, targetLine: number): { node: Text; offset: number } | null {
  const doc = paragraph.ownerDocument
  if (!doc?.createTreeWalker) return null
  const walker = doc.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT)
  let currentLine = -1
  let previousTop: number | null = null
  for (let textNode = walker.nextNode(); textNode !== null; textNode = walker.nextNode()) {
    const node = textNode as Text
    const length = node.length
    if (length === 0) continue
    const groups = getRangeLineGroups(doc, node, 0, node, length)
    if (groups.length === 0) continue
    let nodeFirstLine: number
    if (previousTop !== null && Math.abs(groups[0].top - previousTop) <= 1) {
      nodeFirstLine = currentLine
    } else {
      currentLine += 1
      nodeFirstLine = currentLine
    }
    if (targetLine >= nodeFirstLine && targetLine < nodeFirstLine + groups.length) {
      const withinNode = targetLine - nodeFirstLine
      if (withinNode === 0) return { node, offset: 0 }
      let lo = 1
      let hi = length
      let answer = length
      while (lo <= hi) {
        const mid = (lo + hi) >> 1
        if (getRangeLineGroups(doc, node, 0, node, mid).length >= withinNode + 1) {
          answer = mid
          hi = mid - 1
        } else {
          lo = mid + 1
        }
      }
      return { node, offset: Math.max(0, answer - 1) }
    }
    currentLine = nodeFirstLine + groups.length - 1
    previousTop = groups[groups.length - 1].top
  }
  return null
}

/**
 * Split a paragraph into fragments at the given line indexes (each starts a
 * new fragment). The original element becomes the first fragment; clones
 * carry the same anchor attributes (`data-docx-index` / `data-para-id`) so a
 * pick in any fragment resolves to the same source paragraph. On failure the
 * paragraph is left as it was and null is returned.
 */
function splitParagraphIntoFragments(paragraph: HTMLElement, splitLines: number[]): HTMLElement[] | null {
  const doc = paragraph.ownerDocument
  if (!doc?.createRange) return null
  const carets: { node: Text; offset: number }[] = []
  for (const line of splitLines) {
    const caret = findLineStartCaret(paragraph, line)
    if (!caret) return null
    carets.push(caret)
  }
  const fragments: HTMLElement[] = [paragraph]
  try {
    // Apply splits from the last line backwards so earlier carets stay valid.
    for (let index = carets.length - 1; index >= 0; index -= 1) {
      const caret = carets[index]
      const continuation = paragraph.cloneNode(false) as HTMLElement
      continuation.removeAttribute('id')
      continuation.querySelectorAll('[id]').forEach((node) => node.removeAttribute('id'))
      continuation.removeAttribute('data-docx-picked')
      const range = doc.createRange()
      range.setStart(caret.node, caret.offset)
      range.setEnd(paragraph, paragraph.childNodes.length)
      continuation.appendChild(range.extractContents())
      continuation.querySelectorAll('[id]').forEach((node) => node.removeAttribute('id'))
      fragments.splice(index + 1, 0, continuation)
    }
  } catch {
    // Roll back: merge any extracted fragments back into the original.
    for (const fragment of fragments.slice(1)) {
      while (fragment.firstChild) paragraph.appendChild(fragment.firstChild)
    }
    return null
  }
  fragments.forEach((fragment, index) => {
    if (index > 0) fragment.style.marginTop = '0px'
    if (index < fragments.length - 1) fragment.style.marginBottom = '0px'
  })
  return fragments
}

/**
 * Plan block placement by simulating fragmentation into columns, then pages.
 *
 * A monolithic block that does not fit in the remaining height of the current
 * column moves to the next column — the leftover space at the column end is
 * wasted. Comparing the aggregate height against `usableHeight * columnCount`
 * misses that waste: 37 indivisible 32px lines total 1184px and fit two 600px
 * columns on paper, yet only 18 lines fit per column (576px), so the 37th line
 * overflows onto a second page. Planning column by column gives the true page
 * count (used both for the fits-on-one-page check and for the actual split)
 * and subsumes the single-column case, where each page holds one column.
 *
 * Ordinary multi-line paragraphs are not monolithic: when one does not fit in
 * the remaining column height it splits between line boxes, keeping at least
 * two lines on each side of the break (Word's default widow/orphan control)
 * whenever that is satisfiable. Three 336px paragraphs on a 600px page then
 * plan two pages (336 + 7 lines, then 2 lines + 336) instead of three.
 *
 * Adjoining margins collapse within a column; a block starting a column
 * carries its own top and bottom margins. Unmeasurable blocks (layout 0) stay
 * on the current page.
 *
 * Returns segments in block order plus, per page, the tallest used column
 * height — the article height the footnote/endnote lists stack under.
 */
function planFlowPages(
  metrics: FlowMetric[],
  usableHeight: number,
  columnCount: number
): { segments: FlowSegment[]; pageArticleHeights: number[] } {
  const EPS = 0.5
  const segments: FlowSegment[] = []
  const pageArticleHeights: number[] = [0]
  let pageColumnHeights: number[] = Array.from({ length: columnCount }, () => 0)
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
      pageArticleHeights[pageIndex] = Math.max(...pageColumnHeights, 0)
      columnIndex = 0
      pageIndex += 1
      pageColumnHeights = Array.from({ length: columnCount }, () => 0)
      pageArticleHeights[pageIndex] = 0
    }
  }

  /** Column height after appending content with the given fragment margins. */
  const appendHeight = (contentHeight: number, top: number, bottom: number): number => {
    if (!hasBlocksInColumn) return Math.max(0, top + contentHeight + bottom)
    return columnHeight - (previousBottom ?? 0) + collapseMargins(previousBottom ?? 0, top) + contentHeight + bottom
  }

  /** Content height (excluding a trailing bottom margin) the column can still take. */
  const remainingForContent = (top: number): number => {
    const base = !hasBlocksInColumn
      ? top
      : columnHeight - (previousBottom ?? 0) + collapseMargins(previousBottom ?? 0, top)
    return usableHeight - base
  }

  const recordPlacement = (height: number, previousBottomValue: number): void => {
    columnHeight = height
    pageColumnHeights[columnIndex] = Math.max(pageColumnHeights[columnIndex], height)
    previousBottom = previousBottomValue
    hasBlocksInColumn = true
  }

  const placeWhole = (blockIndex: number, metric: FlowMetric): void => {
    const ownHeight = Math.max(0, metric.layout + metric.top + metric.bottom)
    if (!hasBlocksInColumn) {
      // First block in a column is placed even when taller than the column:
      // it overflows its column alone instead of looping.
      recordPlacement(ownHeight, metric.bottom)
    } else {
      const nextHeight =
        columnHeight -
        (previousBottom ?? 0) +
        collapseMargins(previousBottom ?? 0, metric.top) +
        metric.layout +
        metric.bottom
      if (nextHeight > usableHeight + EPS) {
        advanceColumn()
        recordPlacement(ownHeight, metric.bottom)
      } else {
        recordPlacement(nextHeight, metric.bottom)
      }
    }
    segments.push({ blockIndex, pageIndex, startLine: null, endLine: null })
  }

  const placeSplittable = (blockIndex: number, metric: FlowMetric, lines: number[]): void => {
    const prefix = [0]
    for (const height of lines) prefix.push(prefix[prefix.length - 1] + height)
    const totalLines = lines.length

    const placeFragment = (start: number, end: number, isFirst: boolean, isLast: boolean): void => {
      const top = isFirst ? metric.top : 0
      const bottom = isLast ? metric.bottom : 0
      recordPlacement(appendHeight(prefix[end] - prefix[start], top, bottom), bottom)
      const whole = start === 0 && end === totalLines
      segments.push({ blockIndex, pageIndex, startLine: whole ? null : start, endLine: whole ? null : end })
    }

    let start = 0
    let isFirst = true
    while (start < totalLines) {
      const top = isFirst ? metric.top : 0
      // Everything left fits in this column, bottom margin included.
      if (appendHeight(prefix[totalLines] - prefix[start], top, metric.bottom) <= usableHeight + EPS) {
        placeFragment(start, totalLines, isFirst, true)
        break
      }
      const capacity = remainingForContent(top)
      let fit = 0
      while (start + fit < totalLines && prefix[start + fit + 1] - prefix[start] <= capacity + EPS) fit += 1
      // Widow control: never strand a single line on the next page.
      if (fit >= 2 && totalLines - (start + fit) === 1) fit -= 1
      if (fit >= 2) {
        placeFragment(start, start + fit, isFirst, false)
        advanceColumn()
        start += fit
        isFirst = false
        continue
      }
      if (hasBlocksInColumn) {
        // Fewer than two lines fit here (orphan control): try a fuller column.
        advanceColumn()
        continue
      }
      // Empty column and still fewer than two lines fit: forced progress with
      // a single (possibly overflowing) line so placement always terminates.
      placeFragment(start, start + 1, isFirst, false)
      advanceColumn()
      start += 1
      isFirst = false
    }
  }

  metrics.forEach((metric, blockIndex) => {
    if (metric.layout <= 0) {
      segments.push({ blockIndex, pageIndex, startLine: null, endLine: null })
      return
    }
    if (metric.lines && metric.lines.length >= 2) {
      placeSplittable(blockIndex, metric, metric.lines)
    } else {
      placeWhole(blockIndex, metric)
    }
  })
  pageArticleHeights[pageIndex] = Math.max(...pageColumnHeights, 0)
  return { segments, pageArticleHeights }
}

/**
 * Whether the rendered header/footer variant may be cloned onto a flow page.
 * The renderer selects one variant for the continuous section's first page
 * (first-page variant under titlePg, otherwise the default, preferring the
 * even variant on even pages); the clone is only correct where Word would
 * pick that same variant. Without variant markers, clone everywhere.
 */
function shouldCloneChrome(source: HTMLElement, pageIndex: number): boolean {
  if (pageIndex === 0) return true
  const variant = source.dataset?.docxHfVariant
  if (!variant) return true
  const variants = (source.dataset?.docxHfVariants ?? variant)
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  const desired = pageIndex % 2 === 1 && variants.includes('even') ? 'even' : 'default'
  return variant === desired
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
    if (flowNodes.length === 0) return sections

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
    const splitRecords: SplitRecord[] = []
    restoreFlowNodes = () => {
      // Merge split paragraph fragments back before nodes move home, so a
      // failed split cannot strand the tail of a paragraph in a clone.
      for (let index = splitRecords.length - 1; index >= 0; index -= 1) {
        const record = splitRecords[index]
        for (const fragment of record.fragments.slice(1)) {
          while (fragment.firstChild) record.original.appendChild(fragment.firstChild)
        }
        record.original.style.marginTop = record.marginTop
        record.original.style.marginBottom = record.marginBottom
      }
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

    const metrics: FlowMetric[] = flowNodes.map((node) => {
      if (!(node instanceof HTMLElement)) return { layout: 0, top: 0, bottom: 0, lines: null }
      const layout = getLayoutHeight(node)
      if (layout <= 0) return { layout: 0, top: 0, bottom: 0, lines: null }
      const { top, bottom } = readVerticalMargins(node)
      return { layout, top, bottom, lines: getSplittableParagraphLines(node) }
    })
    // jsdom has no layout: every height is 0. That means "cannot measure",
    // not "fits on one page" — but without mocks there is nothing to split
    // on, so leave the DOM untouched (preserves existing jsdom behaviour).
    if (metrics.every((metric) => metric.layout <= 0)) return sections

    // Plan placement column by column (collapsing adjoining margins within
    // a column, splitting ordinary paragraphs between lines). The plan
    // decides whether the content fits on one page and where the split
    // falls, so the two can never disagree. It is computed before any node
    // is moved, so the page-limit guard below can bail out with the DOM
    // untouched instead of losing already-moved blocks.
    const { segments, pageArticleHeights } = planFlowPages(metrics, usableHeight, columnCount)
    const bodyPages = segments.reduce((max, segment) => Math.max(max, segment.pageIndex), -1) + 1
    // Footnote/endnote lists stack under the article on the last page. When
    // they do not fit there, they need a page of their own — planning the
    // body as if they occupied no height would stretch the last sheet
    // (sections use min-height) and undercount the pages by one.
    const notesHeight = notesSources.reduce((sum, notes) => sum + getBlockOuterHeight(notes), 0)
    const lastArticleHeight = pageArticleHeights[Math.max(0, bodyPages - 1)] ?? 0
    const notesNeedsOwnPage = notesHeight > 0 && bodyPages > 0 && lastArticleHeight + notesHeight > usableHeight + 0.5
    const plannedPages = bodyPages + (notesNeedsOwnPage ? 1 : 0)
    if (plannedPages <= 1) return sections
    if (plannedPages > MAX_FLOW_PAGES) return sections

    // Split paragraphs the plan cuts between lines, before any node moves.
    // A failed split throws into the catch, which merges fragments back and
    // restores the original section untouched.
    const segmentNodes: Node[] = []
    {
      const segmentsByBlock = new Map<number, FlowSegment[]>()
      for (const segment of segments) {
        const group = segmentsByBlock.get(segment.blockIndex) ?? []
        group.push(segment)
        segmentsByBlock.set(segment.blockIndex, group)
      }
      const fragmentsByBlock = new Map<number, HTMLElement[]>()
      for (const [blockIndex, blockSegments] of segmentsByBlock) {
        const splitLines = blockSegments
          .map((segment) => segment.startLine)
          .filter((line): line is number => line != null && line > 0)
        if (splitLines.length === 0) continue
        const node = flowNodes[blockIndex]
        if (!(node instanceof HTMLElement)) throw new Error('flow pagination split target is not an element')
        splitRecords.push({
          original: node,
          fragments: [],
          marginTop: node.style.marginTop,
          marginBottom: node.style.marginBottom
        })
        const fragments = splitParagraphIntoFragments(node, splitLines)
        if (!fragments) throw new Error('flow pagination paragraph split failed')
        splitRecords[splitRecords.length - 1].fragments = fragments
        fragmentsByBlock.set(blockIndex, fragments)
      }
      const cursorByBlock = new Map<number, number>()
      for (const segment of segments) {
        const fragments = fragmentsByBlock.get(segment.blockIndex)
        if (fragments) {
          const cursor = cursorByBlock.get(segment.blockIndex) ?? 0
          cursorByBlock.set(segment.blockIndex, cursor + 1)
          segmentNodes.push(fragments[cursor] ?? fragments[fragments.length - 1])
        } else {
          segmentNodes.push(flowNodes[segment.blockIndex])
        }
      }
    }

    const sectionTemplate = cloneEmptySection(section)

    type FlowPage = { section: HTMLElement; container: HTMLElement }
    const pages: FlowPage[] = []
    const newPage = (pageIndex: number): FlowPage => {
      const pageSection = sectionTemplate.cloneNode(false) as HTMLElement
      if (headerSource && shouldCloneChrome(headerSource, pageIndex)) pageSection.appendChild(cloneChrome(headerSource))
      const container = hasArticles && articleTemplate ? (articleTemplate.cloneNode(false) as HTMLElement) : pageSection
      if (hasArticles && articleTemplate) pageSection.appendChild(container)
      const page = { section: pageSection, container }
      pages.push(page)
      return page
    }

    // Execute the plan: create pages on demand and append each segment's
    // node or paragraph fragment to its planned page. Oversized monolithic
    // blocks already occupy a column on their own in the plan, so no empty
    // page is forced before them.
    segments.forEach((segment, index) => {
      while (pages.length <= segment.pageIndex) newPage(pages.length)
      pages[segment.pageIndex].container.appendChild(segmentNodes[index])
    })
    // A notes-only overflow page has no body segments; create it on demand.
    while (pages.length < plannedPages) newPage(pages.length)

    // Footers come after the flow content on every page (notes are inserted
    // before the footer on the last page below). Deferring the append keeps
    // header/content/footer order intact for pages without an <article>.
    pages.forEach((page, pageIndex) => {
      if (footerSource && shouldCloneChrome(footerSource, pageIndex))
        page.section.appendChild(cloneChrome(footerSource))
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
