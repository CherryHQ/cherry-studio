import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn() } }))
vi.mock('@renderer/i18n/resolver', () => ({ default: { t: (key: string) => key } }))

import { captureScrollableIframe, neutralizeCssText, parseCssUrlTokens } from '../image'

// Runs the real html-to-image library (not mocked) and records every network fetch it attempts.
// html-to-image caches fetched resources by URL for the whole module lifetime, so every case needs its own URL.
let urlCounter = 0
const uniqueRemote = () => `https://example.com/collect-${urlCounter++}?secret=VALUE`

function createIframeRef(bodyHtml: string, headHtml = '') {
  const iframe = document.createElement('iframe')
  document.body.appendChild(iframe)
  const doc = iframe.contentDocument!
  doc.head.innerHTML = headHtml
  doc.body.innerHTML = bodyHtml
  iframe.contentWindow!.requestAnimationFrame = (cb: FrameRequestCallback) => {
    cb(0)
    return 0
  }
  // jsdom does not implement pseudo-element computed styles, which html-to-image requests for every node.
  const win = iframe.contentWindow!
  const getComputedStyle = win.getComputedStyle.bind(win)
  win.getComputedStyle = (el: Element) => getComputedStyle(el)
  return { current: iframe }
}

async function capturedFetchUrls(bodyHtml: string, restrict: boolean, headHtml = '') {
  const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 404 }))
  vi.stubGlobal('fetch', fetchMock)
  const ref = createIframeRef(bodyHtml, headHtml)
  stubImageSurface(ref.current.contentWindow!)
  await captureScrollableIframe(ref, restrict ? { restrictToLocalResources: true } : {})
  return { urls: fetchMock.mock.calls.map((call) => String(call[0])), ref }
}

// jsdom has no SVGImageElement and never loads images; give html-to-image the minimal surface it reads so the real
// clone/embed path runs. Patched on both the test window and the iframe window (clones live in the iframe realm).
function svgHrefAccessor(el: Element) {
  return {
    get baseVal() {
      return el.getAttribute('href') ?? el.getAttribute('xlink:href') ?? ''
    },
    set baseVal(value: string) {
      el.setAttribute('href', value)
      setTimeout(() => el.dispatchEvent(new Event('load')), 0)
    }
  }
}

function stubImageSurface(iframeWindow: Window) {
  class FakeSvgImageElement {
    static [Symbol.hasInstance](value: unknown) {
      try {
        const el = value as Element
        return el.localName === 'image' && el.namespaceURI === 'http://www.w3.org/2000/svg'
      } catch {
        return false // html-to-image also probes prototype objects
      }
    }
  }
  vi.stubGlobal('SVGImageElement', FakeSvgImageElement)
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0))
  for (const win of [window, iframeWindow] as unknown as Array<typeof globalThis>) {
    Object.defineProperty(win.SVGElement.prototype, 'href', {
      configurable: true,
      get(this: Element) {
        return svgHrefAccessor(this)
      }
    })
    Object.defineProperty(win.HTMLImageElement.prototype, 'decode', {
      configurable: true,
      writable: true,
      value: () => Promise.resolve()
    })
    Object.defineProperty(win.HTMLImageElement.prototype, 'src', {
      configurable: true,
      get(this: HTMLImageElement) {
        return this.getAttribute('src') ?? ''
      },
      set(this: HTMLImageElement, value: string) {
        this.setAttribute('src', value)
        setTimeout(() => this.dispatchEvent(new Event('load')), 0)
      }
    })
  }
}

function restoreImageSurface() {
  document.querySelectorAll('iframe').forEach((iframe) => {
    const win = iframe.contentWindow as unknown as typeof globalThis
    delete (win.SVGElement.prototype as { href?: unknown }).href
    delete (win.HTMLImageElement.prototype as { decode?: unknown }).decode
    delete (win.HTMLImageElement.prototype as { src?: unknown }).src
  })
  delete (SVGElement.prototype as { href?: unknown }).href
  delete (HTMLImageElement.prototype as { decode?: unknown }).decode
  delete (HTMLImageElement.prototype as { src?: unknown }).src
}

describe('captureScrollableIframe restricted capture with the real html-to-image library', () => {
  afterEach(() => {
    document.querySelectorAll('iframe').forEach((iframe) => iframe.remove())
    vi.unstubAllGlobals()
    restoreImageSurface()
  })

  const buildCases = (REMOTE: string): Record<string, string> => ({
    'svg image href': `<div><svg width="10" height="10"><image href="${REMOTE}"/></svg></div>`,
    'svg image xlink:href': `<div><svg width="10" height="10" xmlns:xlink="http://www.w3.org/1999/xlink"><image xlink:href="${REMOTE}"/></svg></div>`,
    'svg use': `<svg width="10" height="10"><use href="${REMOTE}#a"/></svg>`,
    'svg feImage': `<svg width="10" height="10"><filter id="f"><feImage href="${REMOTE}"/></filter><rect width="5" height="5" filter="url(#f)"/></svg>`,
    'svg pattern image': `<svg width="10" height="10"><pattern id="p" width="1" height="1"><image href="${REMOTE}"/></pattern><rect fill="url(#p)" width="5" height="5"/></svg>`,
    'svg foreignObject img': `<svg width="10" height="10"><foreignObject width="10" height="10"><img src="${REMOTE}"/></foreignObject></svg>`,
    'svg style url': `<svg width="10" height="10"><rect style="fill:url(${REMOTE})" width="5" height="5"/></svg>`,
    'svg style element': `<svg width="10" height="10"><style>rect{fill:url("${REMOTE}")}</style><rect width="5" height="5"/></svg>`,
    'html background': `<div style="background-image:url(${REMOTE})">x</div>`,
    'html mask': `<div style="-webkit-mask-image:url(${REMOTE});mask-image:url(${REMOTE})">x</div>`,
    // Regression for the quoted-paren miss: a valid quoted url() whose value contains ')' must still be neutralized.
    'svg style url quoted paren': `<svg width="10" height="10"><rect style="fill:url('${REMOTE})x.png')" width="5" height="5"/></svg>`,
    'svg style url escaped paren': `<svg width="10" height="10"><rect style="fill:url(${REMOTE}\\)x.png)" width="5" height="5"/></svg>`,
    'svg style url uppercase': `<svg width="10" height="10"><rect style="fill:URL(${REMOTE})" width="5" height="5"/></svg>`,
    'svg style element quoted paren': `<svg width="10" height="10"><style>rect{fill:url("${REMOTE})x.png")}</style><rect width="5" height="5"/></svg>`,
    'svg paint attribute quoted paren': `<svg width="10" height="10"><rect fill="url('${REMOTE})x.png')" width="5" height="5"/></svg>`,
    'html background quoted paren': `<div style="background-image:url('${REMOTE})x.png')">x</div>`
  })

  for (const name of Object.keys(buildCases(''))) {
    it(`never fetches remote URLs from the parent: ${name}`, async () => {
      const remote = uniqueRemote()
      const { urls } = await capturedFetchUrls(buildCases(remote)[name], true)
      expect(urls.filter((url) => url.includes('example.com'))).toEqual([])
    })
  }

  it('restores the original SVG attributes after capture', async () => {
    const remote = uniqueRemote()
    const { ref } = await capturedFetchUrls(buildCases(remote)['svg image href'], true)
    expect(ref.current.contentDocument!.querySelector('image')!.getAttribute('href')).toBe(remote)
  })

  it('restores the original style attribute after neutralizing a quoted url with a paren', async () => {
    const remote = uniqueRemote()
    const { ref } = await capturedFetchUrls(buildCases(remote)['svg style url quoted paren'], true)
    expect(ref.current.contentDocument!.querySelector('rect')!.getAttribute('style')).toBe(
      `fill:url('${remote})x.png')`
    )
  })

  it('keeps data URL SVG images and in-document references', async () => {
    const dataUrl = 'data:image/png;base64,AAAA'
    const { ref } = await capturedFetchUrls(
      `<svg width="10" height="10"><image href="${dataUrl}"/><use href="#a"/></svg>`,
      true
    )
    const doc = ref.current.contentDocument!
    expect(doc.querySelector('image')!.getAttribute('href')).toBe(dataUrl)
    expect(doc.querySelector('use')!.getAttribute('href')).toBe('#a')
  })

  it('still fetches SVG images in the default (unrestricted) mode', async () => {
    const { urls } = await capturedFetchUrls(buildCases(uniqueRemote())['svg image href'], false)
    expect(urls.some((url) => url.includes('example.com'))).toBe(true)
  })
})

describe('captureScrollableIframe restricted capture of srcset images with the real html-to-image library', () => {
  afterEach(() => {
    document.querySelectorAll('iframe').forEach((iframe) => iframe.remove())
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    restoreImageSurface()
  })

  const RED = "data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%3E%3Cpath%20d='M0,0H9V9H0z'/%3E%3C/svg%3E"
  const BLUE = 'data:image/png;base64,Qk0='

  /** Captures `ref` and returns the images and `<source>` nodes html-to-image serialized; jsdom never picks a candidate, so pin it. */
  async function captureExportedSvg(
    ref: { current: HTMLIFrameElement },
    currentSrc: string,
    fetchMock: ReturnType<typeof vi.fn>
  ) {
    const doc = ref.current.contentDocument!
    const image = doc.querySelector('img')!
    Object.defineProperty(image, 'currentSrc', { configurable: true, value: currentSrc })
    const before = doc.body.innerHTML
    const setSrc = vi.spyOn(HTMLImageElement.prototype, 'src', 'set')
    try {
      await captureScrollableIframe(ref, { restrictToLocalResources: true })
      expect(doc.body.innerHTML).toBe(before)

      const prefix = 'data:image/svg+xml;charset=utf-8,'
      const exported = setSrc.mock.calls
        .map(([value]) => value)
        .filter((value) => value.startsWith(prefix))
        .at(-1)
      expect(exported).toBeDefined()
      const svg = new DOMParser().parseFromString(decodeURIComponent(exported!.slice(prefix.length)), 'image/svg+xml')
      return {
        images: Array.from(svg.getElementsByTagName('img')),
        sources: Array.from(svg.getElementsByTagName('source')),
        fetchMock,
        doc
      }
    } finally {
      setSrc.mockRestore()
    }
  }

  /** Captures `bodyHtml` and returns the images and `<source>` nodes html-to-image serialized; jsdom never picks a candidate, so pin it. */
  async function exportedImages(bodyHtml: string, currentSrc: string, headHtml = '') {
    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 404 }))
    vi.stubGlobal('fetch', fetchMock)
    const ref = createIframeRef(bodyHtml, headHtml)
    stubImageSurface(ref.current.contentWindow!)
    return captureExportedSvg(ref, currentSrc, fetchMock)
  }

  it.each([
    ['a single data URL without a descriptor', RED, RED],
    ['density descriptors without a space after the comma', `${RED} 1x,${BLUE} 2x`, BLUE],
    ['width descriptors across lines', `\n  ${RED} 100w,\n  ${BLUE} 200w\n`, BLUE],
    ['a trailing comma', `${RED}, ${BLUE} 2x,`, RED]
  ])('exports the rendered candidate of a local srcset: %s', async (_, srcset, currentSrc) => {
    const { images, fetchMock } = await exportedImages(`<img srcset="${srcset}">`, currentSrc)
    expect(images.map((image) => image.getAttribute('src'))).toEqual([currentSrc])
    expect(images[0].hasAttribute('srcset')).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('exports a srcset image nested in an SVG foreignObject', async () => {
    const { images, fetchMock } = await exportedImages(
      `<svg width="10" height="10"><foreignObject width="10" height="10"><img srcset="${RED} 1x"></foreignObject></svg>`,
      RED
    )
    expect(images.map((image) => image.getAttribute('src'))).toEqual([RED])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('does not fail the export when the browser rejects every candidate', async () => {
    const { images, fetchMock } = await exportedImages(`<p>text</p><img srcset="${RED} invalid">`, '')
    expect(images[0].getAttribute('src')).toMatch(/^data:image\/gif;base64,/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('exports the selected source candidate for a wide picture media query and strips source srcset', async () => {
    const { images, sources, fetchMock } = await exportedImages(
      `<picture><source media="(min-width: 600px)" srcset="${BLUE}"><img src="${RED}"></picture>`,
      BLUE
    )
    expect(images.map((image) => image.getAttribute('src'))).toEqual([BLUE])
    expect(sources.every((source) => !source.hasAttribute('srcset'))).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('matches the active candidate across wide, narrow, and wide exports while restoring attributes', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 404 }))
    vi.stubGlobal('fetch', fetchMock)
    const ref = createIframeRef(
      `<picture><source media="(min-width: 600px)" srcset="${BLUE}"><img src="${RED}"></picture>`
    )
    const doc = ref.current.contentDocument!
    stubImageSurface(ref.current.contentWindow!)
    const sourceEl = doc.querySelector('source')!
    const imageEl = doc.querySelector('img')!

    for (const active of [BLUE, RED, BLUE]) {
      const { images, sources } = await captureExportedSvg(ref, active, fetchMock)
      expect(images.map((image) => image.getAttribute('src'))).toEqual([active])
      expect(sources.every((source) => !source.hasAttribute('srcset'))).toBe(true)
      expect(sourceEl.getAttribute('srcset')).toBe(BLUE)
      expect(sourceEl.getAttribute('media')).toBe('(min-width: 600px)')
      expect(imageEl.getAttribute('src')).toBe(RED)
      expect(imageEl.getAttribute('style')).toBeNull()
      expect(imageEl.getAttribute('loading')).toBeNull()
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('strips a reverse max-width source srcset so SVG-as-image cannot override the wide img src', async () => {
    const { images, sources, fetchMock } = await exportedImages(
      `<picture><source media="(max-width: 599px)" srcset="${RED}"><img src="${BLUE}"></picture>`,
      BLUE
    )
    expect(images.map((image) => image.getAttribute('src'))).toEqual([BLUE])
    expect(sources[0].hasAttribute('srcset')).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('exports a local picture element nested in an SVG foreignObject', async () => {
    const { images, sources, fetchMock } = await exportedImages(
      `<svg width="10" height="10"><foreignObject width="10" height="10"><picture><source media="(min-width: 600px)" srcset="${BLUE}"><img src="${RED}"></picture></foreignObject></svg>`,
      BLUE
    )
    expect(images.map((image) => image.getAttribute('src'))).toEqual([BLUE])
    expect(sources[0].hasAttribute('srcset')).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('drops a picture whose source media candidate is remote when currentSrc is remote or local', async () => {
    const remoteSelected = uniqueRemote()
    const first = await exportedImages(
      `<picture><source media="(min-width: 600px)" srcset="${remoteSelected}"><img src="${RED}"></picture>`,
      remoteSelected
    )
    expect(first.images).toEqual([])
    expect(first.fetchMock).not.toHaveBeenCalled()

    const remoteUnselected = uniqueRemote()
    const second = await exportedImages(
      `<picture><source media="(min-width: 600px)" srcset="${remoteUnselected}"><img src="${RED}"></picture>`,
      RED
    )
    expect(second.images).toEqual([])
    expect(second.fetchMock).not.toHaveBeenCalled()
  })

  it('drops a picture with mixed local and remote candidates in a source srcset', async () => {
    const { images, fetchMock } = await exportedImages(
      `<picture><source srcset="${RED} 1x, ${uniqueRemote()} 2x"><img src="${RED}"></picture>`,
      RED,
      '<base href="file:///tmp/">'
    )
    expect(images).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('drops a picture whose img src is remote even when source srcset is local', async () => {
    const { images, fetchMock } = await exportedImages(
      `<picture><source media="(min-width: 600px)" srcset="${BLUE}"><img src="${uniqueRemote()}"></picture>`,
      BLUE
    )
    expect(images).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('never pins a remote currentSrc from a picture source inside an SVG foreignObject', async () => {
    const remote = uniqueRemote()
    const { images, sources, fetchMock } = await exportedImages(
      `<svg width="10" height="10"><foreignObject width="10" height="10"><picture><source media="(min-width: 600px)" srcset="${remote}"><img src="${RED}"></picture></foreignObject></svg>`,
      remote
    )
    expect(images).toHaveLength(1)
    expect(images[0].getAttribute('src')).toMatch(/^data:image\/gif;base64,/)
    expect(sources[0].hasAttribute('srcset')).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('replaces a srcset-only img in a rejected SVG foreignObject picture with a safe placeholder', async () => {
    const remote = uniqueRemote()
    const { images, sources, fetchMock } = await exportedImages(
      `<svg width="100" height="80"><foreignObject width="100" height="80"><picture><source media="(min-width: 600px)" srcset="${remote}"><img srcset="${RED}"></picture></foreignObject></svg>`,
      RED
    )
    expect(images).toHaveLength(1)
    expect(images[0].getAttribute('src')).toMatch(/^data:image\/gif;base64,/)
    expect(images[0].hasAttribute('srcset')).toBe(false)
    expect(sources[0].hasAttribute('srcset')).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('restores loading="lazy" on excluded picture descendants after capture', async () => {
    const remoteHtml = uniqueRemote()
    const htmlResult = await exportedImages(
      `<picture><source media="(min-width: 600px)" srcset="${remoteHtml}"><img loading="lazy" srcset="${RED}"></picture>`,
      RED
    )
    expect(htmlResult.images).toEqual([])
    expect(htmlResult.fetchMock).not.toHaveBeenCalled()
    expect(htmlResult.doc.querySelector('img')!.getAttribute('loading')).toBe('lazy')

    const remoteSvg = uniqueRemote()
    const svgResult = await exportedImages(
      `<svg width="100" height="80"><foreignObject width="100" height="80"><picture><source media="(min-width: 600px)" srcset="${remoteSvg}"><img loading="lazy" srcset="${RED}"></picture></foreignObject></svg>`,
      RED
    )
    expect(svgResult.images).toHaveLength(1)
    expect(svgResult.images[0].getAttribute('src')).toMatch(/^data:image\/gif;base64,/)
    expect(svgResult.sources[0].hasAttribute('srcset')).toBe(false)
    expect(svgResult.fetchMock).not.toHaveBeenCalled()
    expect(svgResult.doc.querySelector('img')!.getAttribute('loading')).toBe('lazy')
  })

  it.each([
    ['after a data URL', (remote: string) => `${RED} 1x, ${remote} 2x`],
    ['after a bare data URL and comma', (remote: string) => `${RED}, ${remote} 2x`],
    ['after a parenthesized descriptor', (remote: string) => `${RED} x(a, b),${remote} 2x`]
  ])('still drops an image with a remote candidate %s', async (_, srcset) => {
    const { images, fetchMock } = await exportedImages(
      `<img src="${RED}" srcset="${srcset(uniqueRemote())}">`,
      RED,
      // Relative leftovers of a mis-split candidate resolve to file: here and would pass as local.
      '<base href="file:///tmp/">'
    )
    expect(images).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('parseCssUrlTokens', () => {
  const urls = (text: string) => parseCssUrlTokens(text).map((token) => token.url)

  it('parses quoted values containing a closing paren', () => {
    expect(urls("url('https://example.com/a)b.png')")).toEqual(['https://example.com/a)b.png'])
    expect(urls('url("https://example.com/a)b.png")')).toEqual(['https://example.com/a)b.png'])
  })

  it('resolves CSS escapes, including an escaped paren in unquoted values', () => {
    expect(urls('url(https://example.com/a\\)b.png)')).toEqual(['https://example.com/a)b.png'])
    expect(urls('url(\\68 ttps://example.com/a.png)')).toEqual(['https://example.com/a.png'])
    expect(urls("url('it\\'s.png')")).toEqual(["it's.png"])
  })

  it('matches url case-insensitively and allows surrounding whitespace', () => {
    expect(urls('URL(https://example.com/a.png)')).toEqual(['https://example.com/a.png'])
    expect(urls('url(  https://example.com/a.png\t)')).toEqual(['https://example.com/a.png'])
    expect(urls("url( 'https://example.com/a.png' )")).toEqual(['https://example.com/a.png'])
  })

  it('finds every token in a multi-url value', () => {
    expect(urls("background:url('a.png'), URL(data:,) , url(#m)")).toEqual(['a.png', 'data:,', '#m'])
  })

  it('ignores url-like text in strings and comments, and ident prefixes', () => {
    expect(urls('content:"url(a.png)"')).toEqual([])
    expect(urls('/* url(a.png) */')).toEqual([])
    expect(urls('myurl(a.png)')).toEqual([])
  })

  it('skips malformed (bad-url) tokens the CSS parser would also drop', () => {
    expect(urls("url(a'b.png)")).toEqual([])
    expect(urls('url(a(.png)')).toEqual([])
    expect(urls("url('unterminated")).toEqual([])
  })

  it('keeps the exact source span for replacements', () => {
    const text = "fill:url('a)b.png')"
    const [token] = parseCssUrlTokens(text)
    expect(text.slice(token.start, token.end)).toBe("url('a)b.png')")
  })
})

describe('neutralizeCssText', () => {
  const base = 'https://app.local/index.html'
  const REMOTE = 'https://example.com/collect?secret=VALUE'

  it('replaces quoted urls containing a closing paren', () => {
    expect(neutralizeCssText(`fill:url('${REMOTE})b.png')`, base)).toBe('fill:url("data:,")')
    expect(neutralizeCssText(`fill:url("${REMOTE})b.png")`, base)).toBe('fill:url("data:,")')
  })

  it('replaces escaped and case-insensitive remote urls', () => {
    expect(neutralizeCssText(`fill:url(${REMOTE}\\)b.png)`, base)).toBe('fill:url("data:,")')
    expect(neutralizeCssText(`fill:URL(${REMOTE})`, base)).toBe('fill:url("data:,")')
  })

  it('replaces only the remote urls in a multi-url value', () => {
    expect(neutralizeCssText(`background:url('${REMOTE})a.png'), url(data:,)`, base)).toBe(
      'background:url("data:,"), url(data:,)'
    )
  })

  it('keeps local urls, in-document references and empty urls untouched', () => {
    expect(neutralizeCssText("fill:url('data:image/png;base64,AAAA')", base)).toBe(
      "fill:url('data:image/png;base64,AAAA')"
    )
    expect(neutralizeCssText('filter:url(#f1)', base)).toBe('filter:url(#f1)')
    expect(neutralizeCssText("fill:url('')", base)).toBe("fill:url('')")
  })

  it('leaves strings, comments and non-url idents untouched', () => {
    expect(neutralizeCssText(`content:"url(${REMOTE})"`, base)).toBe(`content:"url(${REMOTE})"`)
    expect(neutralizeCssText(`/* url(${REMOTE}) */`, base)).toBe(`/* url(${REMOTE}) */`)
    expect(neutralizeCssText(`myurl(${REMOTE})`, base)).toBe(`myurl(${REMOTE})`)
  })
})

describe('captureScrollableIframe inner scroll preservation with the real html-to-image library', () => {
  afterEach(() => {
    document.querySelectorAll('iframe').forEach((iframe) => iframe.remove())
    vi.unstubAllGlobals()
    restoreImageSurface()
  })

  async function captureSerializedSvg(
    bodyHtml: string,
    setup: (doc: Document, win: Window) => void,
    options: { restrictToLocalResources?: boolean } = {}
  ) {
    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 404 }))
    vi.stubGlobal('fetch', fetchMock)
    const ref = createIframeRef(bodyHtml)
    const doc = ref.current.contentDocument!
    const win = ref.current.contentWindow!
    stubImageSurface(win)

    const capturedSvgs: string[] = []
    for (const targetWin of [window, win] as unknown as Array<typeof globalThis>) {
      Object.defineProperty(targetWin.HTMLImageElement.prototype, 'src', {
        configurable: true,
        get(this: HTMLImageElement) {
          return this.getAttribute('src') ?? ''
        },
        set(this: HTMLImageElement, value: string) {
          if (value.startsWith('data:image/svg+xml')) {
            const comma = value.indexOf(',')
            capturedSvgs.push(decodeURIComponent(value.slice(comma + 1)))
          }
          this.setAttribute('src', value)
          setTimeout(() => this.dispatchEvent(new Event('load')), 0)
        }
      })
    }

    setup(doc, win)
    await captureScrollableIframe(ref, options)

    expect(capturedSvgs.length).toBeGreaterThan(0)
    const svgXml = capturedSvgs.at(-1)!
    const svgDoc = new DOMParser().parseFromString(svgXml, 'image/svg+xml')
    return {
      svgDoc,
      doc,
      ref,
      fetchUrls: fetchMock.mock.calls.map((call) => String(call[0]))
    }
  }

  function trackClampedScroll(el: Element, initialLeft: number, initialTop: number) {
    let left = initialLeft
    let top = initialTop
    Object.defineProperty(el, 'scrollLeft', {
      configurable: true,
      get: () => left,
      set: (value: number) => {
        left = value
      }
    })
    Object.defineProperty(el, 'scrollTop', {
      configurable: true,
      get: () => top,
      set: (value: number) => {
        top = value
      }
    })
    return {
      clampToZero: () => {
        left = 0
        top = 0
      },
      get: () => ({ left, top })
    }
  }

  it('translates direct children of a scrolled table container and restores scroll after clamping', async () => {
    const { svgDoc, doc } = await captureSerializedSvg(
      '<div id="wrap" style="height:120px;overflow-y:auto"><table id="report-table"><tbody><tr><td>W2</td></tr></tbody></table></div>',
      (iframeDoc) => {
        const wrap = iframeDoc.querySelector('#wrap')!
        const table = iframeDoc.querySelector<HTMLElement>('#report-table')!
        const scroll = trackClampedScroll(wrap, 0, 89)
        const originalSetProperty = table.style.setProperty.bind(table.style)
        table.style.setProperty = (prop, value, priority) => {
          originalSetProperty(prop, value, priority)
          // Simulate Chromium clamping container scrollTop when negative translate reduces overflow.
          if (prop === 'transform') scroll.clampToZero()
        }
      }
    )

    const clonedStyle = svgDoc.querySelector('#report-table')?.getAttribute('style') ?? ''
    expect(clonedStyle).toContain('translate(0px, -89px)')
    expect(doc.querySelector('#report-table')?.getAttribute('style')).toBeNull()
    expect(doc.querySelector('#wrap')!.scrollTop).toBe(89)
  })

  it('preserves both horizontal and vertical scroll offsets and restores inline styles', async () => {
    const { svgDoc, doc } = await captureSerializedSvg(
      '<div id="wrap" style="width:200px;height:120px;overflow:auto"><div id="inner">wide</div></div>',
      (iframeDoc) => {
        const wrap = iframeDoc.querySelector('#wrap')!
        wrap.scrollLeft = 45
        wrap.scrollTop = 89
      }
    )

    const clonedStyle = svgDoc.querySelector('#inner')?.getAttribute('style') ?? ''
    expect(clonedStyle).toContain('translate(-45px, -89px)')
    expect(doc.querySelector('#inner')?.getAttribute('style')).toBeNull()
    expect(doc.querySelector('#wrap')!.scrollLeft).toBe(45)
    expect(doc.querySelector('#wrap')!.scrollTop).toBe(89)
  })

  it('translates direct row children of a scrollable tbody without shifting thead', async () => {
    const { svgDoc, doc } = await captureSerializedSvg(
      '<table id="t"><thead id="head"><tr><th>Col</th></tr></thead><tbody id="body-scroll" style="display:block;height:100px;overflow-y:auto"><tr id="row-1"><td>W1</td></tr><tr id="row-2"><td>W2</td></tr></tbody></table>',
      (iframeDoc) => {
        iframeDoc.querySelector('#body-scroll')!.scrollTop = 89
      }
    )

    expect(svgDoc.querySelector('#row-1')?.getAttribute('style') ?? '').toContain('translate(0px, -89px)')
    expect(svgDoc.querySelector('#row-2')?.getAttribute('style') ?? '').toContain('translate(0px, -89px)')
    expect(svgDoc.querySelector('#head')?.getAttribute('style') ?? '').not.toContain('translate(')
    expect(doc.querySelector('#row-1')?.getAttribute('style')).toBeNull()
    expect(doc.querySelector('#body-scroll')!.scrollTop).toBe(89)
  })

  it('applies independent offsets to nested scroll containers', async () => {
    const { svgDoc, doc } = await captureSerializedSvg(
      '<div id="outer" style="height:150px;overflow-y:auto"><div id="inner" style="height:120px;overflow-y:auto"><div id="inner-content">row</div></div></div>',
      (iframeDoc) => {
        iframeDoc.querySelector('#outer')!.scrollTop = 40
        iframeDoc.querySelector('#inner')!.scrollTop = 60
      }
    )

    expect(svgDoc.querySelector('#inner')?.getAttribute('style') ?? '').toContain('translate(0px, -40px)')
    expect(svgDoc.querySelector('#inner-content')?.getAttribute('style') ?? '').toContain('translate(0px, -60px)')
    expect(doc.querySelector('#inner')!.scrollTop).toBe(60)
    expect(doc.querySelector('#outer')!.scrollTop).toBe(40)
  })

  it('left-multiplies scroll translation before an existing transform and restores original style', async () => {
    const { svgDoc, doc } = await captureSerializedSvg(
      '<div id="wrap" style="height:120px;overflow-y:auto"><div id="scaled" style="transform: scale(0.9)">data</div></div>',
      (iframeDoc) => {
        iframeDoc.querySelector('#wrap')!.scrollTop = 89
      }
    )

    expect(svgDoc.querySelector('#scaled')?.getAttribute('style') ?? '').toContain('translate(0px, -89px) scale(0.9)')
    expect(doc.querySelector('#scaled')?.getAttribute('style')).toBe('transform: scale(0.9)')
  })

  it('neutralizes position:sticky headers and counter-translates them by measured sticky delta', async () => {
    const { svgDoc, doc } = await captureSerializedSvg(
      '<div id="wrap" style="height:120px;overflow-y:auto"><table id="report-table"><thead><tr><th id="sticky-th" style="position:sticky;top:0">Header</th></tr></thead><tbody><tr><td>W2</td></tr></tbody></table></div>',
      (iframeDoc) => {
        iframeDoc.querySelector('#wrap')!.scrollTop = 89
        const th = iframeDoc.querySelector<HTMLElement>('#sticky-th')!
        th.getBoundingClientRect = () => ({
          left: 0,
          top: th.style.position === 'static' ? -79 : 10,
          width: 100,
          height: 30,
          right: 100,
          bottom: th.style.position === 'static' ? -49 : 40,
          x: 0,
          y: th.style.position === 'static' ? -79 : 10,
          toJSON: () => ({})
        })
      }
    )

    expect(svgDoc.querySelector('#report-table')?.getAttribute('style') ?? '').toContain('translate(0px, -89px)')
    const stickyStyle = svgDoc.querySelector('#sticky-th')?.getAttribute('style') ?? ''
    expect(stickyStyle).toMatch(/position:\s*relative/)
    expect(stickyStyle).toMatch(/top:\s*auto/)
    expect(stickyStyle).toContain('translate(0px, 89px)')
    expect(doc.querySelector('#sticky-th')?.getAttribute('style')).toBe('position:sticky;top:0')
  })

  it('leaves unscrolled containers untouched', async () => {
    const { svgDoc, doc } = await captureSerializedSvg(
      '<div id="wrap" style="height:120px;overflow-y:auto"><table id="report-table"><tbody><tr><td>W1</td></tr></tbody></table></div>',
      () => {}
    )

    expect(svgDoc.querySelector('#report-table')?.getAttribute('style') ?? '').not.toContain('translate(')
    expect(doc.querySelector('#report-table')?.getAttribute('style')).toBeNull()
  })

  it('excludes root document scroll and preserves local-only resource restriction', async () => {
    const remote = uniqueRemote()
    const { svgDoc, fetchUrls } = await captureSerializedSvg(
      `<div id="wrap" style="height:120px;overflow-y:auto"><div id="inner">W2</div></div><img src="${remote}">`,
      (iframeDoc) => {
        iframeDoc.documentElement.scrollTop = 120
        iframeDoc.querySelector('#wrap')!.scrollTop = 89
      },
      { restrictToLocalResources: true }
    )

    expect(svgDoc.querySelector('body')?.getAttribute('style') ?? '').not.toContain('translate(0px, -120px)')
    expect(svgDoc.querySelector('#inner')?.getAttribute('style') ?? '').toContain('translate(0px, -89px)')
    expect(fetchUrls.filter((url) => url.includes('example.com'))).toEqual([])
  })

  it('skips position:fixed children and unwraps temporary direct-text wrapper after capture', async () => {
    const { svgDoc, doc } = await captureSerializedSvg(
      '<div id="wrap" style="height:120px;overflow-y:auto"><div id="fixed-badge" style="position:fixed;top:0">F</div><div id="flow">row</div></div><pre id="log" style="height:60px;overflow:auto">line1\nline2</pre>',
      (iframeDoc) => {
        iframeDoc.querySelector('#wrap')!.scrollTop = 89
        iframeDoc.querySelector('#log')!.scrollTop = 50
      }
    )

    expect(svgDoc.querySelector('#fixed-badge')?.getAttribute('style') ?? '').not.toContain('translate(')
    expect(svgDoc.querySelector('#flow')?.getAttribute('style') ?? '').toContain('translate(0px, -89px)')
    expect(svgDoc.querySelector('#log div')?.getAttribute('style') ?? '').toContain('translate(0px, -50px)')
    const liveLog = doc.querySelector('#log')!
    expect(liveLog.children).toHaveLength(0)
    expect(liveLog.textContent).toBe('line1\nline2')
    expect(liveLog.scrollTop).toBe(50)
  })
})
