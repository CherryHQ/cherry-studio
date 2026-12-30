import { type ComponentType, createElement, type ReactElement, type ReactNode } from 'react'

import { createUi, layoutIds } from '../shared/genUi'
import { createRoot, type Widget } from './renderer'

/** Catalog primitives for React's normal JSX transform in a dedicated Worker. */
export const ui = createUi<ReactNode, ReactElement, 'worker'>((type, props) => createElement(type, props))

export type ViewRequest = { mountId: string; revision: number } & (
  | { kind: 'render'; props: Record<string, unknown> }
  | { kind: 'click'; frame: number; eventId: number }
)

/** Start one view in this Worker. Updating props keeps React's local state and replaces its handlers. */
export function mountView<P extends object>(View: ComponentType<P>) {
  let mountId: string | undefined
  let revision = 0
  let frame = 0
  const handlers = new Map<number, () => void>()
  let committed: Widget[] = []

  function publish(roots: Widget[]) {
    committed = roots
    handlers.clear()
    const events: { id: string; eventId: number }[] = []
    const elements: { type: string; id: string; props: object; children?: string[] }[] = []
    const ids = layoutIds(
      roots,
      '$view',
      (node) => node.props.id,
      (node) => node.nodes
    )
    for (const [{ type, props, nodes }, id] of ids) {
      const { id: _id, children: _children, onClick, ...data } = props
      if (onClick !== undefined) {
        if (type !== 'Button' || typeof onClick !== 'function' || 'actionRef' in data || 'message' in data)
          throw new Error('Invalid local event')
        const eventId = handlers.size + 1
        handlers.set(eventId, onClick)
        events.push({ id, eventId })
      }
      elements.push({ id, type, props: data, children: nodes.length ? nodes.map((n) => ids.get(n)!) : undefined })
    }
    globalThis.postMessage(JSON.stringify({ mountId, revision, frame: ++frame, elements, events }))
  }

  const root = createRoot(publish)
  globalThis.onmessage = ({ data }: MessageEvent<ViewRequest>) => {
    if (mountId && data.mountId !== mountId) return
    if (data.kind === 'render' && data.revision > revision) {
      mountId = data.mountId
      revision = data.revision
      frame = 0
      root.render(createElement(View, data.props as P))
    } else if (data.kind === 'click' && data.revision === revision && data.frame === frame) {
      const handler = handlers.get(data.eventId)
      if (!handler) return
      root.click(handler)
      // A handler may decide to keep its state. Acknowledge it without replaying the gesture.
      if (frame === data.frame) publish(committed)
    }
  }
}
