import { createContext, type ReactNode, type RefObject, use } from 'react'

import type { GenUiDocument, GenUiFormState, GenUiSort } from '@cherrystudio/gen-ui-protocol'

import type { GenUiImageComponent } from './image'
import { genUiLayouts } from './layout'

export interface GenUiContextValue {
  document?: GenUiDocument
  embedded?: boolean
  layout: typeof genUiLayouts.flow
  root?: RefObject<HTMLDivElement | null>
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
  send?: (message: string) => void
  actions?: ReadonlyMap<string, () => void>
  actionHint?: { actionRef: string; content: ReactNode }
  localFields: ReadonlySet<string>
  selected: ReadonlyMap<string, string>
  select: (id: string, tab: string) => void
  sort: (id: string, sort: GenUiSort | undefined) => void
}

export const GenUiContext = createContext<GenUiContextValue>({
  layout: genUiLayouts.flow,
  interactive: false,
  streaming: false,
  state: { values: new Map(), buttons: new Map() },
  setValue: () => {},
  localFields: new Set(),
  selected: new Map(),
  select: () => {},
  sort: () => {}
})

export function useGenUi(): GenUiContextValue {
  return use(GenUiContext)
}
