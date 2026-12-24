import { JSONUIProvider, Renderer } from '@json-render/react'
import { type ReactNode, useCallback, useMemo, useRef, useState } from 'react'

import { readGenUi, resolveGenUiForm } from '@cherrystudio/gen-ui-protocol'
import { cn } from '@cherrystudio/ui/lib/utils'

import { GenUiContext, type GenUiContextValue } from './context'
import type { GenUiImageComponent } from './image'
import { genUiRegistry, toRenderSpec } from './registry'

export interface GenUiRendererProps {
  /** `render_ui` tool arguments, as text while they stream or a stored input; they are read leniently. */
  input: unknown
  /** Whether fields and Buttons accept input. Pass false while the UI streams or a reply is generating. */
  interactive: boolean
  /** While input streams, text is read as far as it has arrived, space is held for what is still to come and missing-field hints wait. */
  streaming?: boolean
  /** Explains how to reply when a Button needs a missing field. */
  missingFieldHint?: string
  /** Sends a Button's filled message as the user's next message. */
  onSend: (message: string) => void
  /** Field values to start from, such as an unsent draft. Read on mount only. */
  initialValues?: Readonly<Record<string, unknown>>
  /** Receives every field value after each change, for keeping the draft. */
  onValuesChange?: (values: Record<string, unknown>) => void
  /** Turns an Image's file path into a URL the page can load. Without one, such an Image shows its alt text. */
  resolveImagePath?: (path: string) => string | undefined
  /** Draws Images in place of a plain `img`. */
  imageComponent?: GenUiImageComponent
  /** Default accessible name for a Chart node's pie legend toggle group, used when the node omits `legendLabel`. */
  chartLegendLabel?: string
  /** Display name for unnamed pie categories. */
  chartUnnamedCategoryLabel?: string
  /** Shown until some element can render. */
  fallback?: ReactNode
  className?: string
}

/** Renders a `render_ui` input with Cherry Studio components that follow the current theme. */
export function GenUiRenderer({
  input,
  interactive,
  streaming = false,
  missingFieldHint,
  onSend,
  initialValues,
  onValuesChange,
  resolveImagePath,
  imageComponent,
  chartLegendLabel,
  chartUnnamedCategoryLabel,
  fallback = null,
  className
}: GenUiRendererProps) {
  const document = useMemo(() => readGenUi(input, { complete: !streaming }), [input, streaming])
  const spec = useMemo(() => document && toRenderSpec(document), [document])

  // A Map keeps model-chosen field names such as "constructor" from reading inherited properties.
  const [values, setValues] = useState(() => new Map(Object.entries(initialValues ?? {})))
  const valuesRef = useRef(values)
  const setValue = useCallback(
    (name: string, value: unknown) => {
      const next = new Map(valuesRef.current).set(name, value)
      valuesRef.current = next
      setValues(next)
      onValuesChange?.(Object.fromEntries(next))
    },
    [onValuesChange]
  )

  const context = useMemo<GenUiContextValue>(
    () => ({
      interactive,
      streaming,
      missingFieldHint,
      imageComponent,
      resolveImagePath,
      chartLegendLabel,
      chartUnnamedCategoryLabel,
      state: document ? resolveGenUiForm(document, values) : { values: new Map(), buttons: new Map() },
      setValue,
      send: onSend
    }),
    [
      interactive,
      streaming,
      missingFieldHint,
      imageComponent,
      resolveImagePath,
      chartLegendLabel,
      chartUnnamedCategoryLabel,
      document,
      values,
      setValue,
      onSend
    ]
  )

  if (!spec) return fallback
  return (
    <div className={cn('flex w-full min-w-0 flex-col', className)} data-slot="gen-ui">
      <GenUiContext value={context}>
        <JSONUIProvider registry={genUiRegistry}>
          <Renderer spec={spec} registry={genUiRegistry} />
        </JSONUIProvider>
      </GenUiContext>
    </div>
  )
}
