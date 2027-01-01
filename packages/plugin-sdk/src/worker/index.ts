import { type ComponentType, createContext, createElement, type ReactElement, type ReactNode, use } from 'react'

import { createUi, layoutIds } from '../shared/genUi'
import { createRoot, type Widget } from './renderer'

/** Catalog primitives for React's normal JSX transform in a dedicated Worker. */
export const ui = createUi<ReactNode, ReactElement, 'worker'>((type, props) => createElement(type, props))

type Value = string | string[]
export interface ViewForm {
  readonly values: Readonly<Record<string, Value>>
  readonly pending: boolean
}
const FormContext = createContext<ViewForm>({ values: {}, pending: false })

/** Restore approved field values at mount and reflect the host's pending state. */
export function useViewForm() {
  return use(FormContext)
}

export type ViewRequest = { mountId: string; revision: number } & (
  | { kind: 'render'; props: Record<string, unknown>; form?: ViewForm }
  | { kind: 'pending'; pending: boolean }
  | { kind: 'click'; frame: number; eventId: number }
  | { kind: 'change'; frame: number; eventId: number; value: Value }
)
type Handler = { kind: 'click'; run: () => void } | { kind: 'change'; run: (value: Value) => void; multi: boolean }

/** Start one view in this Worker. Updating props keeps React's local state and replaces its handlers. */
export function mountView<P extends object>(View: ComponentType<P>) {
  let mountId: string | undefined
  let revision = 0
  let frame = 0
  let render: Extract<ViewRequest, { kind: 'render' }> | undefined
  const handlers = new Map<number, Handler>()
  let committed: Widget[] = []

  function publish(roots: Widget[]) {
    committed = roots
    handlers.clear()
    const events: { id: string; eventId: number; value?: Value }[] = []
    const elements: { type: string; id: string; props: object; children?: string[] }[] = []
    const ids = layoutIds(
      roots,
      '$view',
      (node) => node.props.id,
      (node) => node.nodes
    )
    for (const [{ type, props, nodes }, id] of ids) {
      const { id: _id, children: _children, onClick, onChange, ...data } = props
      const eventId = handlers.size + 1
      if (onClick !== undefined) {
        if (type !== 'Button' || typeof onClick !== 'function' || 'actionRef' in data || 'message' in data)
          throw new Error('Invalid local event')
        handlers.set(eventId, { kind: 'click', run: onClick })
        events.push({ id, eventId })
      }
      if (
        onChange !== undefined ||
        (['Input', 'Select', 'RadioGroup', 'CheckboxGroup'].includes(type) && data.value !== undefined)
      ) {
        const { value } = data
        delete data.value
        const multi = type === 'CheckboxGroup'
        if (
          typeof onChange !== 'function' ||
          !['Input', 'Select', 'RadioGroup', 'CheckboxGroup'].includes(type) ||
          !(multi ? Array.isArray(value) && value.every((item) => typeof item === 'string') : typeof value === 'string')
        )
          throw new Error('Invalid field event')
        handlers.set(eventId, { kind: 'change', run: onChange, multi })
        events.push({ id, eventId, value })
      }
      elements.push({ id, type, props: data, children: nodes.length ? nodes.map((n) => ids.get(n)!) : undefined })
    }
    globalThis.postMessage(JSON.stringify({ mountId, revision, frame: ++frame, elements, events }))
  }

  const root = createRoot(publish)
  globalThis.onmessage = ({ data }: MessageEvent<ViewRequest>) => {
    if (mountId && data.mountId !== mountId) return
    if (data.kind === 'render' || data.kind === 'pending') {
      if (data.kind === 'render') {
        if (data.revision <= revision) return
        mountId = data.mountId
        revision = data.revision
        frame = 0
        render = data
      } else {
        if (data.revision !== revision || !render?.form) return
        render.form = { ...render.form, pending: data.pending }
      }
      const view = createElement(View, render.props as P)
      root.render(render.form ? createElement(FormContext, { value: render.form }, view) : view)
    } else if (data.revision === revision && data.frame === frame) {
      const handler = handlers.get(data.eventId)
      if (data.kind === 'click' && handler?.kind === 'click') root.dispatch(handler.run)
      else if (
        data.kind === 'change' &&
        handler?.kind === 'change' &&
        (handler.multi
          ? Array.isArray(data.value) && data.value.every((item) => typeof item === 'string')
          : typeof data.value === 'string')
      )
        root.dispatch(() => handler.run(data.value))
      else return
      // A handler may decide to keep its state. Acknowledge it without replaying the gesture.
      if (frame === data.frame) publish(committed)
    }
  }
}
