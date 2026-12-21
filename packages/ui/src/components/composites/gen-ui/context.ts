import { createContext, use } from 'react'

import type { GenUiField } from '@cherrystudio/gen-ui-protocol'

import type { GenUiImageComponent } from './image'

export interface GenUiContextValue {
  /** False while the UI streams, a reply is generating, or the surface cannot send messages. */
  interactive: boolean
  /** Whether this `render_ui` input is still streaming. */
  streaming: boolean
  missingFieldHint?: string
  imageComponent?: GenUiImageComponent
  resolveImagePath?: (path: string) => string | undefined
  fields: ReadonlyMap<string, GenUiField>
  /** A field's current value; undefined until the user touches it. */
  valueOf: (name: string) => unknown
  setValue: (name: string, value: unknown) => void
  /** PROTOTYPE: the current state when the input declares one; local controls stay live even while replying. */
  scope?: Readonly<Record<string, unknown>>
  setState: (updates: Record<string, unknown>) => void
  send: (message: string) => void
}

export const GenUiContext = createContext<GenUiContextValue>({
  interactive: false,
  streaming: false,
  fields: new Map(),
  valueOf: () => undefined,
  setValue: () => {},
  setState: () => {},
  send: () => {}
})

export function useGenUi(): GenUiContextValue {
  return use(GenUiContext)
}
