import { JSONUIProvider, Renderer } from '@json-render/react'
import { type ReactNode, useCallback, useMemo, useRef, useState } from 'react'

import { applyGenUiState, buildGenUiView, genUiDeclaredState } from '@cherrystudio/gen-ui-protocol'
import { cn } from '@cherrystudio/ui/lib/utils'

import { GenUiContext, type GenUiContextValue } from './context'
import type { GenUiImageComponent } from './image'
import { genUiRegistry, toRenderSpec } from './registry'

export interface GenUiRendererProps {
  /** A stored or still-streaming `render_ui` input; it is read leniently. */
  input: unknown
  /** Whether fields and Buttons accept input. Pass false while the UI streams or a reply is generating. */
  interactive: boolean
  /** While input streams, hold space for what is still to come and defer missing-field hints for Buttons. */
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
  fallback = null,
  className
}: GenUiRendererProps) {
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

  // PROTOTYPE: declared state supplies defaults; user changes, field values included, override them.
  const declared = genUiDeclaredState(input)
  const scope = useMemo(
    () => (declared ? Object.assign(Object.create(null), declared, Object.fromEntries(values)) : undefined),
    [declared, values]
  )
  const view = useMemo(
    () => buildGenUiView(scope ? applyGenUiState(input, scope, { streaming }) : input, { streaming }),
    [input, scope, streaming]
  )
  const spec = useMemo(() => view && toRenderSpec(view, streaming), [view, streaming])
  const setState = useCallback(
    (updates: Record<string, unknown>) => {
      const next = new Map(valuesRef.current)
      for (const [name, value] of Object.entries(updates)) next.set(name, value)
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
      fields: view?.fields ?? new Map(),
      valueOf: (name) => (scope && Object.hasOwn(scope, name) ? scope[name] : values.get(name)),
      setValue,
      scope,
      setState,
      send: onSend
    }),
    [
      interactive,
      streaming,
      missingFieldHint,
      imageComponent,
      resolveImagePath,
      view,
      values,
      scope,
      setValue,
      setState,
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
