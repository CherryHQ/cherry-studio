// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => ({
  ipcRenderer: { on: vi.fn(), send: vi.fn() },
  webFrame: { insertCSS: vi.fn<(css: string, options?: Electron.InsertCSSOptions) => string>() }
}))

vi.mock('electron', () => electron)

async function loadPreload(frame: { isMainFrame: boolean }) {
  vi.resetModules()
  Object.assign(process, { isMainFrame: frame.isMainFrame })
  try {
    await import('../mcpAppGuest')
  } finally {
    Reflect.deleteProperty(process, 'isMainFrame')
  }
}

/** Selectors that the inserted style sheet gives `color-scheme: dark`, by the media query around them. */
function darkSelectors() {
  const style = document.implementation.createHTMLDocument().createElement('style')
  style.textContent = electron.webFrame.insertCSS.mock.calls[0][0]
  document.head.append(style)
  const rules = [...style.sheet!.cssRules]
  style.remove()
  const dark = (list: CSSRule[]) =>
    list.filter(
      (rule): rule is CSSStyleRule =>
        'selectorText' in rule && (rule as CSSStyleRule).style.getPropertyValue('color-scheme') === 'dark'
    )
  const media = rules.filter((rule): rule is CSSMediaRule => 'media' in rule)
  return {
    always: dark(rules).map((rule) => rule.selectorText),
    inDarkHost: media
      .filter((rule) => /prefers-color-scheme:\s*dark/.test(rule.media.mediaText))
      .flatMap((rule) => dark([...rule.cssRules]))
      .map((rule) => rule.selectorText)
  }
}

const parse = (html: string) => new DOMParser().parseFromString(html, 'text/html')

describe('MCP App guest preload', () => {
  beforeEach(() => vi.clearAllMocks())

  it('relays messages only in the shell and styles only the app', async () => {
    await loadPreload({ isMainFrame: true })
    expect(electron.ipcRenderer.on).toHaveBeenCalledOnce()
    expect(electron.webFrame.insertCSS).not.toHaveBeenCalled()

    vi.clearAllMocks()
    await loadPreload({ isMainFrame: false })
    window.postMessage({ jsonrpc: '2.0', method: 'ping' }, '*')
    await new Promise((resolve) => setTimeout(resolve))
    expect(electron.ipcRenderer.on).not.toHaveBeenCalled()
    expect(electron.ipcRenderer.send).not.toHaveBeenCalled()
    expect(electron.webFrame.insertCSS).toHaveBeenCalledOnce()
  })

  describe('dark canvas', () => {
    const hasDarkCanvas = (page: Document) =>
      darkSelectors().inDarkHost.some((selector) => page.documentElement.matches(selector))

    beforeEach(() => loadPreload({ isMainFrame: false }))

    it("ranks below the app's own styles and applies only in a dark host", () => {
      expect(electron.webFrame.insertCSS.mock.calls[0][1]).toEqual({ cssOrigin: 'user' })
      expect(darkSelectors().always).toEqual([])
    })

    it.each([
      '<html data-theme="dark">',
      '<html class="app dark">',
      '<body data-color-mode="dark" data-dark-theme="dark">'
    ])('covers an app that marks itself dark: %s', (html) => {
      expect(hasDarkCanvas(parse(html))).toBe(true)
    })

    it.each([
      '<div style="background:#fff">Issue created successfully</div>',
      '<body data-color-mode="light"><div class="dark">Board</div>'
    ])('leaves an app alone that does not: %s', (html) => {
      expect(hasDarkCanvas(parse(html))).toBe(false)
    })

    it('yields to a color-scheme meta tag, also one added by a script', () => {
      expect(hasDarkCanvas(parse('<META NAME="Color-Scheme" CONTENT="light"><body class="dark">'))).toBe(false)

      const page = parse('<body class="dark">')
      page.head.append(Object.assign(page.createElement('meta'), { name: 'color-scheme', content: 'light' }))
      expect(hasDarkCanvas(page)).toBe(false)
    })
  })
})
