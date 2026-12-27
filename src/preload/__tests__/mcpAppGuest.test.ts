import { createCanvas } from '@napi-rs/canvas'
import { type DOMWindow, JSDOM } from 'jsdom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { mcpAppGuestMessage, mcpAppHostMessage } from '@shared/types/mcpApp'

const electron = vi.hoisted(() => ({
  ipcRenderer: { on: vi.fn(), send: vi.fn() },
  webFrame: { insertCSS: vi.fn(), removeInsertedCSS: vi.fn() }
}))

vi.mock('electron', () => electron)

/** The style sheets the preload has in the page, by key. */
const userSheets = new Map<string, string>()
let page: DOMWindow
let hostIsDark: boolean
let transitions: object[]
const observers: MutationObserver[] = []

class FakeTransition {}

/** Opens a page of its own, so that nothing listens on it after the test, and runs the preload in it. */
async function open(html: string, { isMainFrame = false } = {}) {
  page = new JSDOM(html, { pretendToBeVisual: true }).window
  page.document.getAnimations = () => transitions as Animation[]
  const { getComputedStyle } = page
  vi.stubGlobal('window', page)
  vi.stubGlobal('document', page.document)
  vi.stubGlobal('Node', page.Node)
  vi.stubGlobal(
    'MutationObserver',
    class extends (page.MutationObserver as typeof MutationObserver) {
      constructor(callback: MutationCallback) {
        super(callback)
        observers.push(this)
      }
    }
  )
  vi.stubGlobal('requestAnimationFrame', page.requestAnimationFrame.bind(page))
  vi.stubGlobal('CSSTransition', FakeTransition)
  vi.stubGlobal('matchMedia', () => ({
    get matches() {
      return hostIsDark
    },
    addEventListener: () => {}
  }))
  // jsdom computes neither these properties nor pseudo-elements. A test sets a pseudo-element in `data-before` and so on.
  vi.stubGlobal('getComputedStyle', (element: Element, pseudo?: string) => {
    const style = getComputedStyle.call(page, element)
    const css = element.getAttribute(pseudo ? `data-${pseudo.slice(2)}` : 'style') ?? ''
    const declared = (name: string) => new RegExp(`(?:^|;)${name}:([^;]+)`).exec(css)?.[1]
    const elementColor = /^(\w+text|initial)$/.test(style.color) ? 'black' : style.color
    const values: Record<string, string> = {
      backgroundImage: declared('background-image') ?? 'none',
      colorScheme: declared('color-scheme') ?? 'normal',
      color: (pseudo && declared('color')) || elementColor,
      content: declared('content') ?? 'none',
      fill: element.closest('[fill]')?.getAttribute('fill') ?? 'black',
      listStyleType: declared('list-style-type') ?? 'disc',
      maskImage: declared('mask-image') ?? 'none',
      stroke: 'none'
    }
    if (pseudo) values.backgroundColor = declared('background-color') ?? 'transparent'
    return new Proxy(style, { get: (target, name) => values[String(name)] ?? Reflect.get(target, name, target) })
  })
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      constructor(width: number, height: number) {
        return createCanvas(width, height)
      }
    }
  )
  Object.assign(process, { isMainFrame })
  await import('../mcpAppGuest')
}

/** Lets mutation observers and two animation frames run. */
async function settle() {
  for (let frame = 0; frame < 2; frame++) await new Promise((resolve) => page.requestAnimationFrame(resolve))
}

/** The background the preload's style sheets give the root element in a dark or light host. */
function canvas(host: 'dark' | 'light' = 'dark') {
  const parser = new JSDOM('<style></style>').window.document
  const style = parser.querySelector('style')!
  style.textContent = [...userSheets.values()].join('\n')
  const applies = (condition: string) => {
    const theme = /^\(prefers-color-scheme:\s*(dark|light)\)$/.exec(condition.trim())
    if (!theme) throw new Error(`Unexpected media condition: ${condition}`)
    return theme[1] === host
  }
  const collect = (rules: CSSRuleList): CSSStyleRule[] =>
    [...rules].flatMap((rule) => {
      if ('media' in rule)
        return applies((rule as CSSMediaRule).media.mediaText) ? collect((rule as CSSMediaRule).cssRules) : []
      return [rule as CSSStyleRule]
    })
  return collect(style.sheet!.cssRules)
    .filter((rule) => page.document.documentElement.matches(rule.selectorText))
    .map((rule) => rule.style.getPropertyValue('background-color').replaceAll(' ', ''))
    .at(-1)
}

const dark = 'rgb(18,18,18)'

/** The preload spaces its checks out by what they cost, which is a lot in jsdom. */
const canvasBecomes = (color: string | undefined) => vi.waitFor(() => expect(canvas()).toBe(color), { timeout: 10_000 })

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  userSheets.clear()
  hostIsDark = true
  transitions = []
  let key = 0
  electron.webFrame.insertCSS.mockImplementation((css: string) => {
    userSheets.set(String(++key), css)
    return String(key)
  })
  electron.webFrame.removeInsertedCSS.mockImplementation((inserted: string) => userSheets.delete(inserted))
})

afterEach(() => {
  // Closing changes the document. The preload of this test must not act on the page of the next one.
  for (const observer of observers.splice(0)) observer.disconnect()
  page.close()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(process, 'isMainFrame')
})

describe('message relay', () => {
  /** Sends what the shell accepts: a message from its own iframe, which has an opaque origin. */
  function postFromFrame(data: object) {
    const frame = page.document.querySelector('iframe')!.contentWindow
    page.dispatchEvent(new page.MessageEvent('message', { data, origin: 'null', source: frame }))
    return frame!
  }

  it('connects the app and the host in the shell', async () => {
    await open('<iframe></iframe>', { isMainFrame: true })
    const frame = postFromFrame({ jsonrpc: '2.0', method: 'ping' })
    expect(electron.ipcRenderer.send.mock.calls).toEqual([[mcpAppGuestMessage, '{"jsonrpc":"2.0","method":"ping"}']])

    const post = vi.spyOn(frame, 'postMessage').mockImplementation(() => {})
    const [channel, listener] = electron.ipcRenderer.on.mock.calls[0]
    listener({}, { id: 1 })
    expect(channel).toBe(mcpAppHostMessage)
    expect(post).toHaveBeenCalledWith({ id: 1 }, '*')
  })

  it('ignores messages in the shell that are not from the app', async () => {
    await open('<iframe></iframe>', { isMainFrame: true })
    const frame = page.document.querySelector('iframe')!.contentWindow
    for (const sender of [
      { source: page, origin: 'null' },
      { source: null, origin: 'null' },
      { source: frame, origin: 'https://example.com' }
    ]) {
      page.dispatchEvent(new page.MessageEvent('message', { data: { id: 1 }, ...sender }))
    }
    expect(electron.ipcRenderer.send).not.toHaveBeenCalled()
  })

  it('stays out of the app frame', async () => {
    await open('<iframe></iframe>')
    postFromFrame({ jsonrpc: '2.0', method: 'ping' })
    expect(electron.ipcRenderer.send).not.toHaveBeenCalled()
    expect(electron.ipcRenderer.on).not.toHaveBeenCalled()
  })
})

describe('dark canvas', () => {
  it.each([
    ['data-theme on html', '<html data-theme="dark"><body style="color:#eee">Board'],
    ['a class on html', '<html class="app dark"><body style="color:#eee">Board'],
    ['data-color-mode on body', '<body data-color-mode="dark" style="color:#eee">Board'],
    [
      'default text only on a white card',
      '<html data-theme="dark"><header style="background:#222;color:white">Tracker</header><article style="background:white">Issue created</article>'
    ],
    [
      'default text only where nobody sees it',
      '<html class="dark"><p hidden>Hidden</p><span style="position:absolute;width:1px;height:1px;overflow:hidden">Loading</span>'
    ],
    ['a light icon', '<html class="dark"><svg fill="#eee"><path d="M0 0h9v9z"/></svg>'],
    ['a light mask icon', '<html class="dark"><i style="background-color:#eee;mask-image:url(i.svg)"></i>'],
    ['an image on a card', '<html class="dark"><div style="background-color:#222"><img alt=""></div>'],
    ['an empty pseudo-element', `<html class="dark"><div data-before='content:""'></div>`]
  ])('goes to an app marked dark: %s', async (_name, html) => {
    await open(html)
    await settle()
    expect(canvas()).toBe(dark)
    expect(canvas('light')).toBeUndefined()
    expect(electron.webFrame.insertCSS.mock.calls[0][1]).toEqual({ cssOrigin: 'user' })
  })

  it.each([
    ['no dark mark', '<body data-theme="light" style="color:#eee"><div class="dark">Board'],
    ['default text on the canvas', '<html class="dark"><p style="color:#eee">Light</p><p>Default</p>'],
    ['default text on a see-through card', '<html class="dark"><p style="background:rgba(0,0,0,.05)">Default</p>'],
    ['a text field with default text', '<html class="dark"><input style="background:transparent">'],
    ['a black icon', '<html class="dark"><svg><path d="M0 0h9v9z"/></svg>'],
    ['an image', '<html class="dark"><img alt="">'],
    ['a background image', '<html class="dark"><i style="background-image:url(i.svg)"></i>'],
    ['a black mask icon', '<html class="dark"><i style="background-color:black;mask-image:url(i.svg)"></i>'],
    ['dark generated text', `<html class="dark"><b data-before='content:"New";color:#111'></b>`],
    ['a generated image', '<html class="dark"><b data-after="content:url(i.svg);color:#eee"></b>'],
    [
      'a dark placeholder',
      '<html class="dark"><input placeholder="Search" style="background:transparent;color:#eee" data-placeholder="color:#222">'
    ],
    ['dark list markers', '<html class="dark"><ul><li style="color:#eee" data-marker="color:#111">Item</li></ul>'],
    ['its own background', '<html class="dark"><body style="background-color:#0d1117;color:#eee">Board'],
    ['its own color scheme', '<html class="dark" style="color-scheme:light"><body style="color:#eee">Board'],
    ['a color-scheme meta tag', '<META NAME="Color-Scheme" CONTENT="light"><body class="dark" style="color:#eee">Board']
  ])('does not go to an app with %s', async (_name, html) => {
    await open(html)
    await settle()
    expect(canvas()).toBeUndefined()
  })

  it('does not go behind dark text that reaches out of its card', async () => {
    const loaded = open('<html class="dark"><div style="background-color:white"><p>Default</p></div>')
    const [card, text] = ['div', 'p'].map((name) => page.document.querySelector(name)!)
    card.getBoundingClientRect = () => new page.DOMRect(0, 0, 100, 20)
    text.getBoundingClientRect = () => new page.DOMRect(0, 0, 100, 60)
    await loaded
    await settle()
    expect(canvas()).toBeUndefined()

    text.getBoundingClientRect = () => new page.DOMRect(0, 0, 100, 20)
    page.dispatchEvent(new page.Event('resize'))
    await canvasBecomes(dark)
  })

  it('follows what the app draws later', { timeout: 30_000 }, async () => {
    await open('<html class="dark"><body style="color:#eee">Board')
    await settle()
    expect(canvas()).toBe(dark)

    const note = page.document.createElement('p')
    note.style.color = 'black'
    note.textContent = 'Dark text'
    page.document.body.append(note)
    await canvasBecomes(undefined)

    note.style.color = 'white'
    await canvasBecomes(dark)
  })

  it('waits for a color transition to end', { timeout: 30_000 }, async () => {
    transitions = [new FakeTransition()]
    await open('<html class="dark"><body style="color:#eee">Board')
    await settle()
    expect(canvas()).toBeUndefined()

    transitions = []
    page.document.body.dispatchEvent(new page.Event('transitionend', { bubbles: true }))
    await canvasBecomes(dark)
  })
})
