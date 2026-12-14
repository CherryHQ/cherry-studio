import { JSONUIProvider, Renderer } from '@json-render/react'
import { type ReactNode, useCallback, useMemo, useRef, useState } from 'react'

import { buildGenUiView } from '@cherrystudio/gen-ui-protocol'
import { cn } from '@cherrystudio/ui/lib/utils'

import { GenUiContext, type GenUiContextValue } from './context'
import type { GenUiImageComponent } from './image'
import { genUiRegistry, toRenderSpec } from './registry'

export interface GenUiRendererProps {
  /** A stored or still-streaming `render_ui` input; it is read leniently. */
  input: unknown
  /** Whether fields and Buttons accept input. Pass false while the UI streams or a reply is generating. */
  interactive: boolean
  /** Whether more input may follow. The picture being written then waits until its address is complete. */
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
  const view = useMemo(() => buildGenUiView(input), [input])
  const spec = useMemo(() => view && toRenderSpec(view, streaming), [view, streaming])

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
      missingFieldHint,
      imageComponent,
      resolveImagePath,
      fields: view?.fields ?? new Map(),
      chartLegendLabel,
      chartUnnamedCategoryLabel,
      valueOf: (name) => values.get(name),
      setValue,
      send: onSend
    }),
    [
      interactive,
      missingFieldHint,
      imageComponent,
      resolveImagePath,
      view,
      values,
      setValue,
      onSend,
      chartLegendLabel,
      chartUnnamedCategoryLabel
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
