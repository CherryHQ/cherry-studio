import { createContext, use } from 'react'

import { GEN_UI_ICON_NAMES, type GenUiField, type GenUiIconName } from '@cherrystudio/gen-ui-protocol'

/** Text the renderer announces rather than shows, translated into the interface language by the caller. */
export interface GenUiLabels {
  /** Each icon's accessible name; the model never writes one, because the icon name carries the meaning. */
  icons: Readonly<Record<GenUiIconName, string>>
}

export interface GenUiContextValue {
  /** False while the UI streams, a reply is generating, or the surface cannot send messages. */
  interactive: boolean
  labels: GenUiLabels
  fields: ReadonlyMap<string, GenUiField>
  /** A field's current value; undefined until the user touches it. */
  valueOf: (name: string) => unknown
  setValue: (name: string, value: unknown) => void
  send: (message: string) => void
}

export const GenUiContext = createContext<GenUiContextValue>({
  interactive: false,
  labels: { icons: Object.fromEntries(GEN_UI_ICON_NAMES.map((name) => [name, name])) as GenUiLabels['icons'] },
  fields: new Map(),
  valueOf: () => undefined,
  setValue: () => {},
  send: () => {}
})

export function useGenUi(): GenUiContextValue {
  return use(GenUiContext)
}
