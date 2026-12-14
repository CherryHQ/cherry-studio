import { createContext, use } from 'react'

import type { GenUiField } from '@cherrystudio/gen-ui-protocol'

import type { GenUiImageComponent } from './image'

export interface GenUiContextValue {
  /** False while the UI streams, a reply is generating, or the surface cannot send messages. */
  interactive: boolean
  missingFieldHint?: string
  imageComponent?: GenUiImageComponent
  resolveImagePath?: (path: string) => string | undefined
  fields: ReadonlyMap<string, GenUiField>
  /** Accessible name for a Chart node's pie legend toggle group when the node omits one. */
  chartLegendLabel?: string
  /** Display name for unnamed pie categories. */
  chartUnnamedCategoryLabel?: string
  /** A field's current value; undefined until the user touches it. */
  valueOf: (name: string) => unknown
  setValue: (name: string, value: unknown) => void
  send: (message: string) => void
}

export const GenUiContext = createContext<GenUiContextValue>({
  interactive: false,
  fields: new Map(),
  valueOf: () => undefined,
  setValue: () => {},
  send: () => {}
})

export function useGenUi(): GenUiContextValue {
  return use(GenUiContext)
}
