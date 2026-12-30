import '@cherrystudio/file-preview/styles.css'
import type { CSSProperties } from 'react'
import { createRoot } from 'react-dom/client'

import type { PreviewSource } from '@cherrystudio/file-preview/core'
import { Preview, type PreviewOptions } from '@cherrystudio/file-preview/react'

const params = new URLSearchParams(window.location.search)
const fileName = params.get('file') ?? 'landscape.png'
const bottomInsetMode = params.get('bottomInset') === 'content' ? 'content' : undefined
const bottomInsetPx = Number(params.get('inset') ?? '0')

const source: PreviewSource = {
  id: fileName,
  name: fileName,
  async open(signal) {
    const response = await fetch(`/fixtures/${encodeURIComponent(fileName)}`, { signal })
    const bytes = new Uint8Array(await response.arrayBuffer())
    return {
      size: bytes.length,
      revision: response.headers.get('ETag') ?? '1',
      async readRange(offset, length) {
        return bytes.slice(offset, offset + length)
      },
      async close() {}
    }
  }
}

const options: PreviewOptions | undefined = bottomInsetMode ? { bottomInset: bottomInsetMode } : undefined
const style: CSSProperties | undefined =
  bottomInsetPx > 0 ? ({ '--file-preview-bottom-inset': `${bottomInsetPx}px` } as CSSProperties) : undefined

function Harness() {
  return (
    <div
      data-testid="preview-pane-frame"
      style={{
        width: 500,
        height: 600,
        border: '1px solid #d4d4d8',
        borderRadius: 12,
        overflow: 'hidden',
        background: '#ffffff'
      }}>
      <Preview source={source} options={options} style={style} />
    </div>
  )
}

createRoot(document.body.appendChild(document.createElement('div'))).render(<Harness />)
