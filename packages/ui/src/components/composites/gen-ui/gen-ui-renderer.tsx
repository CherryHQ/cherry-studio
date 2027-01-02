import { JSONUIProvider, Renderer } from '@json-render/react'
import { type ReactNode, useCallback, useMemo, useRef, useState } from 'react'

import { type GenUiDocument, type GenUiSort, readGenUi, resolveGenUiForm } from '@cherrystudio/gen-ui-protocol'
import { cn } from '@cherrystudio/ui/lib/utils'

import { GenUiContext, type GenUiContextValue } from './context'
import type { GenUiImageComponent } from './image'
import { genUiLayouts } from './layout'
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
  onSend?: (message: string) => void
  /** Host bindings for this live snapshot only. Never recovered from stored tool arguments. */
  actions?: ReadonlyMap<string, () => void>
  /** Attach the host preview to its actionable button only. */
  actionHint?: GenUiContextValue['actionHint']
  /** Field values to start from, such as an unsent draft. Read on mount only. */
  initialValues?: Readonly<Record<string, unknown>>
  /** A host already providing a form surface can omit the automatic surrounding card. */
  embedded?: boolean
  /** Host layout for this mount. Badge content is validated as read-only by the host. */
  layout?: keyof typeof genUiLayouts
  /** Controlled fields override internal drafts. Uncontrolled fields and filters keep their local state. */
  values?: ReadonlyMap<string, unknown>
  /** A live surface also receives the exact field edited, including local filters excluded from drafts. */
  onValuesChange?: (values: Record<string, unknown>, edit?: { name: string; value: unknown }) => void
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

interface ViewState {
  document?: GenUiDocument
  values: Map<string, unknown>
  selected: Map<string, string>
  sorts: Map<string, GenUiSort>
}

function reconcile(previous: ViewState, document: GenUiDocument): ViewState {
  const { values, selected, sorts } = previous
  const next = new Map<string, unknown>()
  for (const [name, value] of values) {
    const field = document.fields.get(name)
    const old = previous.document?.fields.get(name)
    if (!field || (old && (old.id !== field.id || old.type !== field.type))) continue
    const props = field.props
    if (field.type === 'CheckboxGroup' ? !Array.isArray(value) : typeof value !== 'string') continue
    if ('options' in props && ![value].flat().every((item) => typeof item === 'string' && props.options.includes(item)))
      continue
    next.set(name, value)
  }
  const tabs = new Map<string, string>()
  for (const node of Object.values(document.nodes)) {
    if (node.type !== 'Tabs' || !node.children.length) continue
    const tab = selected.get(node.id)
    tabs.set(node.id, tab && node.children.includes(tab) ? tab : node.children[0])
  }
  const order = new Map(
    [...sorts].filter(([id, sort]) => {
      const table = document.nodes[id]
      return table?.type === 'Table' && table.props.columns.some((column) => column.key === sort.key && column.sort)
    })
  )
  return { document, values: next, selected: tabs, sorts: order }
}

/** Renders a `render_ui` input with Cherry Studio components that follow the current theme. */
export function GenUiRenderer({
  input,
  interactive,
  streaming = false,
  missingFieldHint,
  onSend,
  actions,
  actionHint,
  initialValues,
  embedded = false,
  layout = 'flow',
  values: controlled,
  onValuesChange,
  resolveImagePath,
  imageComponent,
  chartLegendLabel,
  chartUnnamedCategoryLabel,
  fallback = null,
  className
}: GenUiRendererProps) {
  const root = useRef<HTMLDivElement>(null)
  const document = useMemo(
    () => readGenUi(input, { complete: !streaming, wrapForm: !embedded }),
    [input, streaming, embedded]
  )
  const [view, setView] = useState<ViewState>(() => ({
    values: new Map(Object.entries(initialValues ?? {})),
    selected: new Map(),
    sorts: new Map()
  }))
  // Streaming gaps are temporary. A complete replacement retires missing or incompatible identities.
  if (document && !streaming && document !== view.document) setView(reconcile(view, document))
  const state = useMemo(
    () =>
      document
        ? resolveGenUiForm(document, controlled ? new Map([...view.values, ...controlled]) : view.values)
        : { values: new Map(), buttons: new Map() },
    [document, view.values, controlled]
  )
  const spec = useMemo(
    () => document && toRenderSpec(document, state.values, view.sorts),
    [document, state.values, view.sorts]
  )
  const localFields = useMemo(() => {
    const names = new Set<string>()
    if (document)
      for (const node of Object.values(document.nodes)) {
        if (node.type !== 'Table' || !node.props.filter) continue
        const field = document.fields.get(node.props.filter.field)
        if (field?.type === 'Select' || field?.type === 'RadioGroup') names.add(field.props.name)
      }
    return names
  }, [document])
  const setValue = useCallback(
    (name: string, value: unknown) => {
      const values = new Map(view.values).set(name, value)
      setView((prev) => ({ ...prev, values }))
      if (!onValuesChange) return
      const draft = Object.fromEntries([...values].filter(([field]) => !localFields.has(field)))
      if (actions) onValuesChange(draft, { name, value })
      else if (!localFields.has(name)) onValuesChange(draft)
    },
    [view.values, onValuesChange, localFields, actions]
  )
  const context: GenUiContextValue = {
    document,
    embedded,
    layout: genUiLayouts[layout],
    root,
    interactive: interactive && !streaming,
    streaming,
    missingFieldHint,
    imageComponent,
    resolveImagePath,
    chartLegendLabel,
    chartUnnamedCategoryLabel,
    state,
    setValue,
    send: onSend,
    actions,
    actionHint,
    localFields,
    selected: view.selected,
    select: (id, tab) => setView((prev) => ({ ...prev, selected: new Map(prev.selected).set(id, tab) })),
    sort: (id, sort) =>
      setView((prev) => {
        const sorts = new Map(prev.sorts)
        if (sort) sorts.set(id, sort)
        else sorts.delete(id)
        return { ...prev, sorts }
      })
  }
  const { root: Root, rootClass, tabIndex, badgeLabel } = context.layout
  if (!spec) return badgeLabel && fallback ? <span className={badgeLabel}>{fallback}</span> : fallback
  return (
    <Root
      ref={root}
      tabIndex={tabIndex}
      className={cn('flex min-w-0 flex-col', rootClass, className)}
      data-slot="gen-ui">
      <GenUiContext value={context}>
        <JSONUIProvider registry={genUiRegistry}>
          <Renderer spec={spec} registry={genUiRegistry} />
        </JSONUIProvider>
      </GenUiContext>
    </Root>
  )
}
