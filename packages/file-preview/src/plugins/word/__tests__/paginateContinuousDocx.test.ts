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
