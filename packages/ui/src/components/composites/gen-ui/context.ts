import { createContext, use } from 'react'

import type { GenUiFormState } from '@cherrystudio/gen-ui-protocol'

import type { GenUiImageComponent } from './image'

export interface GenUiContextValue {
  /** False while the UI streams, a reply is generating, or the surface cannot send messages. */
  interactive: boolean
  /** Whether this `render_ui` input is still streaming. */
  streaming: boolean
  missingFieldHint?: string
  imageComponent?: GenUiImageComponent
  resolveImagePath?: (path: string) => string | undefined
  /** Accessible name for a Chart node's pie legend toggle group when the node omits one. */
  chartLegendLabel?: string
  /** Display name for unnamed pie categories. */
  chartUnnamedCategoryLabel?: string
  /** Field values as shown and each Button's state. */
  state: GenUiFormState
  setValue: (name: string, value: unknown) => void
  send: (message: string) => void
}

export const GenUiContext = createContext<GenUiContextValue>({
  interactive: false,
  streaming: false,
  state: { values: new Map(), buttons: new Map() },
  setValue: () => {},
  send: () => {}
})

export function useGenUi(): GenUiContextValue {
  return use(GenUiContext)
}
