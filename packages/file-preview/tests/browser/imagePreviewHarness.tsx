import '@cherrystudio/file-preview/styles.css'
import { createRoot } from 'react-dom/client'

import type { PreviewSource } from '@cherrystudio/file-preview/core'
import { Preview } from '@cherrystudio/file-preview/react'

const params = new URLSearchParams(location.search)
const raster = params.get('format') === 'png'
const inset = Number(params.get('inset') ?? 0)
const bottomInset = params.get('bottomInset') === 'content' ? 'content' : 'viewport'
const svg =
  '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="320"><rect width="640" height="320" fill="skyblue"/><rect x="2" y="2" width="636" height="316" fill="none" stroke="navy" stroke-width="4"/></svg>'
let bytes = new TextEncoder().encode(svg)
if (raster) {
  const canvas = document.createElement('canvas')
  canvas.width = 640
  canvas.height = 320
  const context = canvas.getContext('2d')!
  context.fillStyle = 'skyblue'
  context.fillRect(0, 0, 640, 320)
  bytes = new Uint8Array(await (await fetch(canvas.toDataURL())).arrayBuffer())
}
const name = raster ? 'image.png' : 'image.svg'
const source: PreviewSource = {
  id: name,
  name,
  async open() {
    return {
      size: bytes.length,
      revision: '1',
      async readRange(offset, length) {
        return bytes.slice(offset, offset + length)
      },
      async close() {}
    }
  }
}
const host = document.createElement('div')
host.style.cssText = 'width:1384px;height:840px;margin:48px 64px'
host.style.setProperty('--file-preview-bottom-inset', `${inset}px`)
document.body.append(host)
createRoot(host).render(<Preview source={source} locale="en-us" options={{ bottomInset }} />)
