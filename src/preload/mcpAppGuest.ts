import { ipcRenderer, webFrame } from 'electron'

import { mcpAppGuestMessage, mcpAppHostMessage } from '@shared/types/mcpApp'

/**
 * In a dark host, Chromium paints an opaque white canvas behind a framed page that declares no color scheme.
 * Only an app that marks itself dark gets a dark canvas: any other may rely on the default dark text.
 * An app's own declaration, in CSS or in a meta tag, wins.
 */
const darkCanvasSelector = ['[data-color-mode="dark"]', '[data-theme="dark"]', '.dark']
  .flatMap((mark) => [`:root${mark}`, `:root:has(body${mark})`])
  .map((selector) => `${selector}:not(:has(meta[name="color-scheme" i]))`)
  .join(',')

if (process.isMainFrame) {
  const frame = () => document.querySelector('iframe')?.contentWindow

  window.addEventListener('message', (event) => {
    if (!event.source || event.source !== frame() || event.origin !== 'null') return
    try {
      const payload = JSON.stringify(event.data)
      if (payload && payload.length <= 256 * 1024) ipcRenderer.send(mcpAppGuestMessage, payload)
    } catch {
      // postMessage accepts values that the JSON-RPC transport cannot serialize.
    }
  })

  ipcRenderer.on(mcpAppHostMessage, (_event, message: unknown) => {
    frame()?.postMessage(message, '*')
  })
} else {
  // A user style sheet leaves the app's HTML and document.styleSheets as the app wrote them.
  webFrame.insertCSS(`@media (prefers-color-scheme: dark) { ${darkCanvasSelector} { color-scheme: dark } }`, {
    cssOrigin: 'user'
  })
}
