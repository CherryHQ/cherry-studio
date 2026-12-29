import { type ComponentType, createElement, type ReactElement, type ReactNode } from 'react'

import {
  type GenUiCatalog,
  genUiCatalog,
  type GenUiComponentName,
  type GenUiInputProps
} from '@cherrystudio/gen-ui-protocol'

import { createRoot, type Widget } from './renderer'

type Props<T extends GenUiComponentName> = { id: string } & (GenUiCatalog[T]['container'] extends true
  ? { children?: ReactNode }
  : unknown) &
  (T extends 'Button'
    ? Omit<GenUiInputProps<'Button'>, 'message' | 'actionRef'> & { message?: never } & (
          | { onClick: () => void; actionRef?: never }
          | { actionRef: string; onClick?: never; children?: never }
        )
    : GenUiInputProps<T>)

const components = {} as Record<GenUiComponentName, (props: object) => ReactElement>
for (const type of Object.keys(genUiCatalog) as GenUiComponentName[])
  components[type] = (props: object) => createElement(type, props)

/** Catalog primitives for React's normal JSX transform in a dedicated Worker. */
export const ui: { readonly [T in GenUiComponentName]: ComponentType<Props<T>> } = Object.freeze(components)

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
    const pending = [...roots].reverse()
    while (pending.length) {
      const { type, props, nodes } = pending.pop()!
      const { id, children: _children, onClick, ...data } = props
      if (onClick !== undefined) {
        if (type !== 'Button' || typeof onClick !== 'function') throw new Error('Invalid local event')
        const eventId = handlers.size + 1
        handlers.set(eventId, onClick)
        events.push({ id, eventId })
      }
      elements.push({ id, type, props: data, children: nodes.length ? nodes.map((n) => n.props.id) : undefined })
      for (let i = nodes.length - 1; i >= 0; i--) pending.push(nodes[i])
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
