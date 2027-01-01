import { createRoot } from 'react-dom/client'

import type { GenUiInput } from '@cherrystudio/gen-ui-protocol'
import { GenUiRenderer } from '@cherrystudio/ui/gen-ui'
import { type SurfaceReading, SurfaceViews } from '@renderer/services/SurfaceViews'

import { SurfaceContent } from '../PluginSurface'

const scope = { sessionId: 'trial', workspaceId: 'work', workspacePath: '/trial', isStreaming: false }
const title = 'Review a branch with a long name · 查看长分支的变更'
const header: GenUiInput = {
  elements: [
    {
      type: 'Button',
      id: 'review',
      children: ['row'],
      props: { label: title, actionRef: 'open', width: 'fill', variant: 'ghost' }
    },
    {
      type: 'Stack',
      id: 'row',
      children: ['icon', 'title', 'total'],
      props: { direction: 'horizontal', wrap: true, align: 'center', gap: 'xs', grow: true }
    },
    { type: 'Icon', id: 'icon', props: { name: 'code' } },
    { type: 'Text', id: 'title', props: { text: title, truncate: true, basis: 'content' } },
    { type: 'Text', id: 'total', props: { text: '+123', shrink: false } }
  ]
}

// Loaded only by the isolated Electron trial. Compare actual styles, including those inherited from the host.
export async function measureShortcut(pluginId?: string) {
  const container = document.createElement('div')
  container.style.cssText = 'position:fixed;visibility:hidden;left:0;top:0'
  document.body.append(container)
  const mounted = Promise.withResolvers<void>()
  const root = createRoot(container, { onUncaughtError: mounted.reject })
  const views = pluginId ? new SurfaceViews(pluginId, 1) : undefined
  try {
    if (views) {
      const reading: SurfaceReading = {
        owner: { pluginId: views.pluginId, generation: 1, instance: crypto.randomUUID() },
        revision: 1,
        header,
        bindings: [{ slot: 'header', kind: 'page', ref: 'open' }]
      }
      views.current = () => reading
      views.subscribe = () => () => {}
    }
    const open = async () => {}
    root.render(
      <div ref={() => mounted.resolve()}>
        {views ? (
          <SurfaceContent views={views} scope={scope} slot="header" open={open} />
        ) : (
          <GenUiRenderer input={header} embedded layout="inline" interactive actions={new Map([['open', open]])} />
        )}
      </div>
    )
    await mounted.promise
    await document.fonts.ready
    const button = container.querySelector('button')!
    const icon = button.querySelector('svg')!
    const text = Array.from(button.querySelectorAll('span')).find((node) => node.textContent === title)!
    return [280, 120].map((width) => {
      container.style.width = width + 'px'
      const box = container.getBoundingClientRect()
      const action = button.getBoundingClientRect()
      const glyph = icon.getBoundingClientRect()
      return {
        width,
        lines: Math.round(text.getBoundingClientRect().height / Number.parseFloat(getComputedStyle(text).lineHeight)),
        icon: [glyph.width, glyph.height],
        button: [action.x - box.x, action.y - box.y, action.width, action.height]
      }
    })
  } finally {
    root.unmount()
    views?.dispose()
    container.remove()
  }
}
