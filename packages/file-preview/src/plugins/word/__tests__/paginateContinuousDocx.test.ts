import { describe, expect, it } from 'vitest'

import {
  getBlockOuterHeight,
  getSectionUsableHeight,
  paginateContinuousDocument,
  parseCssLengthToPx
} from '../paginateContinuousDocx'

function setBlockHeight(element: HTMLElement, height: number): void {
  Object.defineProperty(element, 'offsetHeight', { value: height, configurable: true })
}

type MockLineSpec = { paragraph: HTMLElement; charsPerLine: number; lineHeight: number; lineCount: number }

/**
 * jsdom has no layout, so Range.getClientRects returns nothing. This stub
 * reports synthetic line boxes for single-text-node paragraphs: characters
 * [line * charsPerLine, (line + 1) * charsPerLine) sit on that line.
 */
function installMockLineRects(specs: MockLineSpec[]): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
  Object.defineProperty(Range.prototype, 'getClientRects', {
    configurable: true,
    value(this: Range) {
      for (const spec of specs) {
        const textNode = spec.paragraph.firstChild
        if (!textNode || textNode.nodeType !== Node.TEXT_NODE) continue
        const fullLength = textNode.textContent?.length ?? 0
        let startOffset: number
        let endOffset: number
        if (this.startContainer === textNode) startOffset = this.startOffset
        else if (this.startContainer === spec.paragraph) startOffset = 0
        else continue
        if (this.endContainer === textNode) endOffset = this.endOffset
        else if (this.endContainer === spec.paragraph) endOffset = fullLength
        else continue
        if (endOffset <= startOffset) return []
        const startLine = Math.min(spec.lineCount - 1, Math.floor(startOffset / spec.charsPerLine))
        const endLine = Math.min(spec.lineCount - 1, Math.floor((endOffset - 1) / spec.charsPerLine))
        const rects: DOMRect[] = []
        for (let line = startLine; line <= endLine; line += 1) {
          rects.push(DOMRect.fromRect({ x: 0, y: line * spec.lineHeight, width: 100, height: spec.lineHeight }))
        }
        return rects
      }
      return []
    }
  })
  return () => {
    if (descriptor) Object.defineProperty(Range.prototype, 'getClientRects', descriptor)
    else Reflect.deleteProperty(Range.prototype, 'getClientRects')
  }
}

function countChar(text: string, char: string): number {
  return (text.match(new RegExp(char, 'g')) ?? []).length
}

function makeSection(opts: {
  pageHeightPt?: number
  paddingPt?: number
  blocks?: number[]
  columnCount?: number
  blockMarginPx?: number
}): {
  body: HTMLElement
  section: HTMLElement
} {
  const body = document.createElement('div')
  const section = document.createElement('section')
  const pageHeightPt = opts.pageHeightPt ?? 800
  const paddingPt = opts.paddingPt ?? 50
  section.style.minHeight = `${pageHeightPt}pt`
  section.style.paddingTop = `${paddingPt}pt`
  section.style.paddingBottom = `${paddingPt}pt`
  const article = document.createElement('article')
  if (opts.columnCount != null) article.style.columnCount = String(opts.columnCount)
  for (const [index, height] of (opts.blocks ?? []).entries()) {
    const p = document.createElement('p')
    p.textContent = `Paragraph ${index + 1}`
    p.setAttribute('data-docx-part', 'body')
    p.setAttribute('data-docx-index', String(index))
    if (opts.blockMarginPx != null) {
      p.style.marginTop = `${opts.blockMarginPx}px`
      p.style.marginBottom = `${opts.blockMarginPx}px`
    }
    setBlockHeight(p, height)
    article.appendChild(p)
  }
  section.appendChild(article)
  body.appendChild(section)
  document.body.appendChild(body)
  return { body, section }
}

describe('parseCssLengthToPx', () => {
  it('converts absolute units to pixels', () => {
    expect(parseCssLengthToPx('96px')).toBe(96)
    expect(parseCssLengthToPx('72pt')).toBeCloseTo(96, 5)
    expect(parseCssLengthToPx('1in')).toBe(96)
    expect(parseCssLengthToPx('2.54cm')).toBeCloseTo(96, 5)
    expect(parseCssLengthToPx('25.4mm')).toBeCloseTo(96, 5)
  })

  it('rejects unresolvable values', () => {
    expect(parseCssLengthToPx('')).toBeNull()
    expect(parseCssLengthToPx('auto')).toBeNull()
    expect(parseCssLengthToPx('50%')).toBeNull()
    expect(parseCssLengthToPx('calc(100% - 10px)')).toBeNull()
    expect(parseCssLengthToPx(null)).toBeNull()
  })

  it('evaluates simple calc() sums of absolute lengths', () => {
    // docx-preview header/footer offsets are calc() expressions, and
    // computed style may return them unresolved (e.g. "calc(-48px)").
    expect(parseCssLengthToPx('calc(36pt - 72pt)')).toBeCloseTo(-48, 5)
    expect(parseCssLengthToPx('calc(-48px)')).toBe(-48)
    expect(parseCssLengthToPx('calc(72pt - 36pt)')).toBeCloseTo(48, 5)
    expect(parseCssLengthToPx('calc(1in + 96px)')).toBe(192)
    expect(parseCssLengthToPx('calc(calc(10px) + 5px)')).toBeNull()
  })
})

describe('paginateContinuousDocument', () => {
  it('leaves already-paginated documents untouched', () => {
    const body = document.createElement('div')
    body.innerHTML =
      '<section><article><p>Page 1</p></article></section><section><article><p>Page 2</p></article></section>'
    document.body.appendChild(body)
    try {
      const pages = paginateContinuousDocument(body)
      expect(pages).toHaveLength(2)
      expect(body.querySelectorAll('section')).toHaveLength(2)
    } finally {
      body.remove()
    }
  })

  it('keeps a single fitting section on one page', () => {
    const { body } = makeSection({ blocks: [100, 100] })
    try {
      const usable = getSectionUsableHeight(body.querySelector('section')!)
      expect(usable).toBeGreaterThan(200)
      const pages = paginateContinuousDocument(body)
      expect(pages).toHaveLength(1)
      expect(body.querySelectorAll('section')).toHaveLength(1)
      expect(body.textContent).toContain('Paragraph 2')
    } finally {
      body.remove()
    }
  })

  it('splits an overflowing continuous section at block boundaries', () => {
    // Usable ≈ 700pt ≈ 933px; three 400px blocks need two pages.
    const { body } = makeSection({ pageHeightPt: 800, paddingPt: 50, blocks: [400, 400, 400] })
    try {
      const pages = paginateContinuousDocument(body)
      expect(pages).toHaveLength(2)
      const sections = body.querySelectorAll('section')
      expect(sections).toHaveLength(2)
      // Order is preserved across the split.
      expect(sections[0].textContent).toContain('Paragraph 1')
      expect(sections[0].textContent).toContain('Paragraph 2')
      expect(sections[0].textContent).not.toContain('Paragraph 3')
      expect(sections[1].textContent).toContain('Paragraph 3')
      // Selection anchors survive the move.
      expect(sections[1].querySelector('p')?.getAttribute('data-docx-index')).toBe('2')
    } finally {
      body.remove()
    }
  })

  it('repeats header and footer on every flow page and keeps notes on the last', () => {
    const body = document.createElement('div')
    body.innerHTML =
      '<section style="min-height:800pt;padding-top:50pt;padding-bottom:50pt">' +
      '<header><p>Header</p></header>' +
      '<article><p>One</p><p>Two</p><p>Three</p></article>' +
      '<ol><li>Note</li></ol>' +
      '<footer><p>Footer</p></footer>' +
      '</section>'
    document.body.appendChild(body)
    try {
      const paragraphs = body.querySelectorAll('article > p')
      for (const p of paragraphs) setBlockHeight(p as HTMLElement, 400)
      const pages = paginateContinuousDocument(body)
      expect(pages.length).toBeGreaterThan(1)
      for (const page of body.querySelectorAll('section')) {
        expect(page.querySelector('header')?.textContent).toContain('Header')
        expect(page.querySelector('footer')?.textContent).toContain('Footer')
      }
      const sections = body.querySelectorAll('section')
      expect(sections[0].querySelector('ol')).toBeNull()
      expect(sections[sections.length - 1].querySelector('ol')?.textContent).toContain('Note')
    } finally {
      body.remove()
    }
  })

  it('keeps a single oversized block on its own page instead of looping', () => {
    const { body } = makeSection({ blocks: [5000] })
    // Single block: v1 does not slice mid-paragraph, so it stays single-page.
    try {
      const pages = paginateContinuousDocument(body)
      expect(pages).toHaveLength(1)
    } finally {
      body.remove()
    }
  })

  it('does nothing when heights cannot be measured (jsdom without mocks)', () => {
    const body = document.createElement('div')
    body.innerHTML =
      '<section style="min-height:800pt"><article>' + '<p>One</p><p>Two</p><p>Three</p></article></section>'
    document.body.appendChild(body)
    try {
      for (const p of body.querySelectorAll('p')) {
        expect(getBlockOuterHeight(p as HTMLElement)).toBe(0)
      }
      const pages = paginateContinuousDocument(body)
      expect(pages).toHaveLength(1)
      expect(body.querySelectorAll('section')).toHaveLength(1)
    } finally {
      body.remove()
    }
  })

  // Usable column height below: (550pt - 2 * 50pt) * 96/72 = 600px.
  it('keeps a two-column section that fits column by column on one page', () => {
    // 36 indivisible 32px lines: 18 per 600px column, exactly filling both.
    const { body } = makeSection({ pageHeightPt: 550, paddingPt: 50, columnCount: 2, blocks: Array(36).fill(32) })
    try {
      const pages = paginateContinuousDocument(body)
      expect(pages).toHaveLength(1)
      expect(body.querySelectorAll('section')).toHaveLength(1)
      expect(body.querySelectorAll('article > p')).toHaveLength(36)
    } finally {
      body.remove()
    }
  })

  it('splits a two-column section when indivisible blocks overflow the columns', () => {
    // 37 x 32px = 1184px fits two 600px columns in aggregate (1200px), but only
    // 18 lines fit per column (576px), so the 37th line needs a second page.
    const { body } = makeSection({ pageHeightPt: 550, paddingPt: 50, columnCount: 2, blocks: Array(37).fill(32) })
    try {
      const pages = paginateContinuousDocument(body)
      expect(pages).toHaveLength(2)
      const sections = body.querySelectorAll('section')
      expect(sections).toHaveLength(2)
      expect(sections[0].querySelectorAll('article > p')).toHaveLength(36)
      expect(sections[1].querySelectorAll('article > p')).toHaveLength(1)
      expect(sections[1].querySelector('p')?.getAttribute('data-docx-index')).toBe('36')
    } finally {
      body.remove()
    }
  })

  it('packs uneven two-column blocks per column instead of by page total', () => {
    // Three 400px blocks total 1200px, but a 600px column holds only one, so
    // the third block starts a second page instead of joining the second column.
    const { body } = makeSection({ pageHeightPt: 550, paddingPt: 50, columnCount: 2, blocks: [400, 400, 400] })
    try {
      const pages = paginateContinuousDocument(body)
      expect(pages).toHaveLength(2)
      const sections = body.querySelectorAll('section')
      expect(sections[0].querySelectorAll('article > p')).toHaveLength(2)
      expect(sections[1].querySelectorAll('article > p')).toHaveLength(1)
    } finally {
      body.remove()
    }
  })

  it('collapses adjoining paragraph margins instead of summing both sides', () => {
    // Usable ≈ 933px. Three 290px blocks with 15px top/bottom margins occupy
    // 15 + 290 + 15 + 290 + 15 + 290 + 15 = 930px with collapsed margins, but
    // 960px when both sides of every block are summed.
    const { body } = makeSection({ blocks: [290, 290, 290], blockMarginPx: 15 })
    try {
      const pages = paginateContinuousDocument(body)
      expect(pages).toHaveLength(1)
      expect(body.querySelectorAll('section')).toHaveLength(1)
    } finally {
      body.remove()
    }
  })

  it('puts an oversized block between neighbours on its own pages', () => {
    const { body } = makeSection({ blocks: [100, 5000, 100] })
    try {
      const pages = paginateContinuousDocument(body)
      expect(pages).toHaveLength(3)
      const sections = body.querySelectorAll('section')
      expect(sections[0].textContent).toContain('Paragraph 1')
      expect(sections[1].textContent).toContain('Paragraph 2')
      expect(sections[2].textContent).toContain('Paragraph 3')
    } finally {
      body.remove()
    }
  })

  it('returns the complete original section when the plan exceeds the page limit', () => {
    // Each 1000px block needs its own ~933px page, so 1002 blocks plan 1002
    // pages — over MAX_FLOW_PAGES. The guard must bail before moving any
    // node, not truncate the beginning of the document.
    const { body } = makeSection({ blocks: Array(1002).fill(1000) })
    try {
      const pages = paginateContinuousDocument(body)
      expect(pages).toHaveLength(1)
      expect(body.querySelectorAll('section')).toHaveLength(1)
      expect(body.querySelectorAll('article > p')).toHaveLength(1002)
      expect(body.textContent).toContain('Paragraph 1')
      expect(body.textContent).toContain('Paragraph 1002')
    } finally {
      body.remove()
    }
  })

  it('leaves multi-article sections with different column layouts untouched', () => {
    // A continuous section-property change makes docx-preview emit one
    // article per section in a single section element. Flattening articles
    // with different column counts would rewrap blocks at stale heights.
    const body = document.createElement('div')
    body.innerHTML =
      '<section style="min-height:550pt;padding-top:50pt;padding-bottom:50pt">' +
      '<article style="column-count:1"><p>A1</p><p>A2</p><p>A3</p></article>' +
      '<article style="column-count:2"><p>B1</p><p>B2</p><p>B3</p></article>' +
      '</section>'
    document.body.appendChild(body)
    try {
      for (const p of body.querySelectorAll('p')) setBlockHeight(p, 400)
      const pages = paginateContinuousDocument(body)
      expect(pages).toHaveLength(1)
      expect(body.querySelectorAll('section')).toHaveLength(1)
      const articles = body.querySelectorAll('article')
      expect(articles).toHaveLength(2)
      expect(articles[0].style.columnCount).toBe('1')
      expect(articles[1].style.columnCount).toBe('2')
      expect(body.querySelectorAll('article > p')).toHaveLength(6)
    } finally {
      body.remove()
    }
  })

  it('combines header/footer intrusion, collapsed margins and two-column packing', () => {
    const body = document.createElement('div')
    const paragraphs = Array.from(
      { length: 25 },
      (_, index) => `<p style="margin-top:8px;margin-bottom:8px" data-docx-index="${index}">Para ${index + 1}</p>`
    ).join('')
    body.innerHTML =
      '<section style="min-height:550pt;padding-top:50pt;padding-bottom:50pt">' +
      '<header style="margin-top:-20px"><p id="hdr-p">Header</p></header>' +
      `<article style="column-count:2">${paragraphs}</article>` +
      '<footer style="margin-bottom:-20px"><p id="ftr-p">Footer</p></footer>' +
      '</section>'
    document.body.appendChild(body)
    try {
      // Usable per column: (550pt - 100pt) = 600px, minus header intrusion
      // (68 - 20 = 48px) and footer intrusion (48px) = 504px. A column holds
      // 12 blocks (8 + 12*32 + 11*8 + 8 = 488px); a 13th needs 528px. So 25
      // blocks fill two columns per page and spill one block to page 2.
      setBlockHeight(body.querySelector<HTMLElement>('header')!, 68)
      setBlockHeight(body.querySelector<HTMLElement>('footer')!, 68)
      for (const p of body.querySelectorAll('article > p')) setBlockHeight(p as HTMLElement, 32)
      const pages = paginateContinuousDocument(body)
      expect(pages).toHaveLength(2)
      const sections = body.querySelectorAll('section')
      expect(sections[0].querySelectorAll('article > p')).toHaveLength(24)
      expect(sections[1].querySelectorAll('article > p')).toHaveLength(1)
      expect(sections[1].querySelector('article > p')?.getAttribute('data-docx-index')).toBe('24')
      for (const page of sections) {
        expect(page.querySelector('header')?.textContent).toContain('Header')
        expect(page.querySelector('footer')?.textContent).toContain('Footer')
      }
      // Repeated chrome must not duplicate ids across flow pages.
      expect(body.querySelectorAll('[id="hdr-p"], [id="ftr-p"]')).toHaveLength(0)
    } finally {
      body.remove()
    }
  })

  it('keeps header/content/footer order when splitting a section without an article wrapper', () => {
    const body = document.createElement('div')
    body.innerHTML =
      '<section style="min-height:800pt;padding-top:50pt;padding-bottom:50pt">' +
      '<header><p>Header</p></header><p>One</p><p>Two</p><p>Three</p><footer><p>Footer</p></footer>' +
      '</section>'
    document.body.appendChild(body)
    try {
      for (const p of body.querySelectorAll('section > p')) setBlockHeight(p as HTMLElement, 400)
      const pages = paginateContinuousDocument(body)
      expect(pages).toHaveLength(2)
      const sections = body.querySelectorAll('section')
      expect(Array.from(sections[0].children).map((child) => child.tagName)).toEqual(['HEADER', 'P', 'P', 'FOOTER'])
      expect(Array.from(sections[1].children).map((child) => child.tagName)).toEqual(['HEADER', 'P', 'FOOTER'])
    } finally {
      body.remove()
    }
  })

  // Usable height below: (550pt - 2 * 50pt) * 96/72 = 600px.
  function makeThreeLongParagraphs(keepLinesIndex?: number): HTMLElement {
    const body = document.createElement('div')
    const paragraph = (char: string, index: number) =>
      `<p data-docx-part="body" data-docx-index="${index}"${keepLinesIndex === index ? ' data-docx-keep-lines="true"' : ''}>${char.repeat(90)}</p>`
    body.innerHTML =
      '<section style="min-height:550pt;padding-top:50pt;padding-bottom:50pt"><article>' +
      paragraph('a', 0) +
      paragraph('b', 1) +
      paragraph('c', 2) +
      '</article></section>'
    document.body.appendChild(body)
    return body
  }

  function mockNineLineParagraphs(): () => void {
    const paragraphs = Array.from(document.querySelectorAll<HTMLElement>('article > p'))
    for (const p of paragraphs) setBlockHeight(p, 336)
    return installMockLineRects(
      paragraphs.map((paragraph) => ({ paragraph, charsPerLine: 10, lineHeight: 336 / 9, lineCount: 9 }))
    )
  }

  it('splits a multi-line paragraph between lines instead of moving it whole', () => {
    const body = makeThreeLongParagraphs()
    const restoreRects = mockNineLineParagraphs()
    try {
      // Three 336px / 9-line paragraphs on a 600px page: real flow splits the
      // second paragraph (7 lines fit after the first, 2 carry over), for
      // two pages total — not three monolithic pages.
      const pages = paginateContinuousDocument(body)
      expect(pages).toHaveLength(2)
      const sections = body.querySelectorAll('section')
      expect(countChar(sections[0].textContent ?? '', 'a')).toBe(90)
      expect(countChar(sections[0].textContent ?? '', 'b')).toBe(70)
      expect(countChar(sections[0].textContent ?? '', 'c')).toBe(0)
      expect(countChar(sections[1].textContent ?? '', 'b')).toBe(20)
      expect(countChar(sections[1].textContent ?? '', 'c')).toBe(90)
      // Fragments keep the source paragraph anchor and drop the split margins.
      const firstFragment = sections[0].querySelector<HTMLElement>('p[data-docx-index="1"]')
      const continuation = sections[1].querySelector<HTMLElement>('p[data-docx-index="1"]')
      expect(firstFragment?.style.marginBottom).toBe('0px')
      expect(continuation?.style.marginTop).toBe('0px')
    } finally {
      restoreRects()
      body.remove()
    }
  })

  it('keeps two lines together at the top of the next page (widow control)', () => {
    const body = document.createElement('div')
    body.innerHTML =
      '<section style="min-height:550pt;padding-top:50pt;padding-bottom:50pt"><article>' +
      `<p data-docx-index="0">${'a'.repeat(10)}</p>` +
      `<p data-docx-index="1">${'b'.repeat(90)}</p>` +
      `<p data-docx-index="2">${'c'.repeat(90)}</p>` +
      '</article></section>'
    document.body.appendChild(body)
    const paragraphs = Array.from(body.querySelectorAll<HTMLElement>('article > p'))
    setBlockHeight(paragraphs[0], 300)
    setBlockHeight(paragraphs[1], 336)
    setBlockHeight(paragraphs[2], 336)
    const restoreRects = installMockLineRects([
      { paragraph: paragraphs[1], charsPerLine: 10, lineHeight: 336 / 9, lineCount: 9 },
      { paragraph: paragraphs[2], charsPerLine: 10, lineHeight: 336 / 9, lineCount: 9 }
    ])
    try {
      // 300px remain after the first block, room for 8 of 9 lines — widow
      // control carries one extra line over so 2 lines land on page 2.
      const pages = paginateContinuousDocument(body)
      expect(pages).toHaveLength(2)
      const sections = body.querySelectorAll('section')
      expect(countChar(sections[0].textContent ?? '', 'b')).toBe(70)
      expect(countChar(sections[1].textContent ?? '', 'b')).toBe(20)
      expect(countChar(sections[1].textContent ?? '', 'c')).toBe(90)
    } finally {
      restoreRects()
      body.remove()
    }
  })

  it('does not split a paragraph marked keepLines', () => {
    const body = makeThreeLongParagraphs(1)
    const restoreRects = mockNineLineParagraphs()
    try {
      const pages = paginateContinuousDocument(body)
      expect(pages).toHaveLength(3)
      const sections = body.querySelectorAll('section')
      expect(countChar(sections[0].textContent ?? '', 'b')).toBe(0)
      expect(countChar(sections[1].textContent ?? '', 'b')).toBe(90)
      // The next paragraph has no keepLines constraint, so it splits: the
      // 264px left on page 2 take 7 of its 9 lines.
      expect(countChar(sections[1].textContent ?? '', 'c')).toBe(70)
      expect(countChar(sections[2].textContent ?? '', 'c')).toBe(20)
    } finally {
      restoreRects()
      body.remove()
    }
  })

  it('splits a single multi-line paragraph that is taller than one page', () => {
    const body = document.createElement('div')
    body.innerHTML =
      '<section style="min-height:550pt;padding-top:50pt;padding-bottom:50pt"><article>' +
      `<p data-docx-index="0">${'a'.repeat(270)}</p>` +
      '</article></section>'
    document.body.appendChild(body)
    const paragraph = body.querySelector<HTMLElement>('article > p')!
    setBlockHeight(paragraph, 1008)
    const restoreRects = installMockLineRects([{ paragraph, charsPerLine: 10, lineHeight: 1008 / 27, lineCount: 27 }])
    try {
      // 16 lines (597px) fit the 600px page; the remaining 11 go to page 2.
      const pages = paginateContinuousDocument(body)
      expect(pages).toHaveLength(2)
      const sections = body.querySelectorAll('section')
      expect(countChar(sections[0].textContent ?? '', 'a')).toBe(160)
      expect(countChar(sections[1].textContent ?? '', 'a')).toBe(110)
    } finally {
      restoreRects()
      body.remove()
    }
  })

  it('gives footnotes their own page when they overflow the last body page', () => {
    const body = document.createElement('div')
    body.innerHTML =
      '<section style="min-height:550pt;padding-top:50pt;padding-bottom:50pt">' +
      '<article><p>One</p><p>Two</p></article><ol><li>Note</li></ol>' +
      '</section>'
    document.body.appendChild(body)
    try {
      // Body fills the 600px page exactly (300 + 300); the 200px notes list
      // cannot stack under it, so it gets its own page.
      for (const p of body.querySelectorAll<HTMLElement>('article > p')) setBlockHeight(p, 300)
      setBlockHeight(body.querySelector<HTMLElement>('ol')!, 200)
      const pages = paginateContinuousDocument(body)
      expect(pages).toHaveLength(2)
      const sections = body.querySelectorAll('section')
      expect(sections[0].querySelector('ol')).toBeNull()
      expect(sections[1].querySelector('ol')?.textContent).toContain('Note')
      expect(sections[1].querySelectorAll('article > p')).toHaveLength(0)
    } finally {
      body.remove()
    }
  })

  it('keeps footnotes on a fitting single page without splitting', () => {
    const body = document.createElement('div')
    body.innerHTML =
      '<section style="min-height:550pt;padding-top:50pt;padding-bottom:50pt">' +
      '<article><p>One</p><p>Two</p></article><ol><li>Note</li></ol>' +
      '</section>'
    document.body.appendChild(body)
    try {
      for (const p of body.querySelectorAll<HTMLElement>('article > p')) setBlockHeight(p, 100)
      setBlockHeight(body.querySelector<HTMLElement>('ol')!, 200)
      const pages = paginateContinuousDocument(body)
      expect(pages).toHaveLength(1)
      expect(body.querySelectorAll('section')).toHaveLength(1)
      expect(body.querySelector('ol')?.textContent).toContain('Note')
    } finally {
      body.remove()
    }
  })

  it('clones header/footer chrome only where the rendered variant belongs', () => {
    const body = document.createElement('div')
    body.innerHTML =
      '<section style="min-height:800pt;padding-top:50pt;padding-bottom:50pt">' +
      '<header data-docx-hf-variant="first" data-docx-hf-variants="first,default"><p>First header</p></header>' +
      '<article><p>One</p><p>Two</p><p>Three</p></article>' +
      '<footer data-docx-hf-variant="default" data-docx-hf-variants="default,even"><p>Running footer</p></footer>' +
      '</section>'
    document.body.appendChild(body)
    try {
      for (const p of body.querySelectorAll<HTMLElement>('article > p')) setBlockHeight(p, 400)
      const pages = paginateContinuousDocument(body)
      expect(pages).toHaveLength(2)
      const sections = body.querySelectorAll('section')
      // Page 1 carries the variants the renderer selected for it.
      expect(sections[0].querySelector('header')?.textContent).toContain('First header')
      expect(sections[0].querySelector('footer')?.textContent).toContain('Running footer')
      // Page 2 is an even page with its own (unavailable) variants: repeating
      // the first-page header or the odd-page footer would show wrong chrome,
      // so both are omitted instead.
      expect(sections[1].querySelector('header')).toBeNull()
      expect(sections[1].querySelector('footer')).toBeNull()
    } finally {
      body.remove()
    }
  })
})

describe('getSectionUsableHeight header/footer chrome', () => {
  function makeChromeSection(headerHeight: number, footerHeight: number): HTMLElement {
    const body = document.createElement('div')
    body.innerHTML =
      '<section style="min-height:600pt;padding-top:75pt;padding-bottom:75pt">' +
      '<header style="margin-top:-20px"><p>Header</p></header>' +
      '<article><p>Body</p></article>' +
      '<footer style="margin-bottom:-20px"><p>Footer</p></footer>' +
      '</section>'
    document.body.appendChild(body)
    const section = body.querySelector<HTMLElement>('section')!
    setBlockHeight(section.querySelector<HTMLElement>('header')!, headerHeight)
    setBlockHeight(section.querySelector<HTMLElement>('footer')!, footerHeight)
    return section
  }

  it('does not deduct short headers/footers already inside the page padding', () => {
    // docx-preview offsets header/footer boxes with negative margins equal
    // to their reserved (min) heights, so short chrome consumes no extra
    // space beyond the 75pt top/bottom padding: 800px - 100px - 100px.
    const section = makeChromeSection(20, 20)
    try {
      expect(getSectionUsableHeight(section)).toBeCloseTo(600, 5)
    } finally {
      section.parentElement?.remove()
    }
  })

  it('deducts only the header/footer intrusion beyond the reserved zone', () => {
    // Header 120px with a -20px offset intrudes 100px into the content area;
    // the short footer intrudes nothing.
    const section = makeChromeSection(120, 20)
    try {
      expect(getSectionUsableHeight(section)).toBeCloseTo(500, 5)
    } finally {
      section.parentElement?.remove()
    }
  })
})
