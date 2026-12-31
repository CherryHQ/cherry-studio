import { useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

import { type GenUiFieldNode, type GenUiInput, readGenUi, resolveGenUiForm } from '@cherrystudio/gen-ui-protocol'
import { GenUiRenderer, type GenUiRendererProps } from '@cherrystudio/ui/gen-ui'
import type { SurfaceEdit as Edit, SurfaceReading, SurfaceViews, SurfaceScope } from '@renderer/services/SurfaceViews'
import { SurfaceWorker, type SurfaceFrame } from '@renderer/services/SurfaceWorker'
import {
  type SurfaceBindingInfo,
  type SurfaceInvocation,
  type SurfaceCommandResult,
  surfaceValues
} from '@shared/utils/pluginSurfaces'
import { acceptsFieldValue, validField } from '@shared/utils/surfaceForm'

type Command = Extract<SurfaceBindingInfo, { kind: 'command' }>

type SurfaceGenUiProps = Pick<GenUiRendererProps, 'layout' | 'embedded' | 'actions' | 'values' | 'onValuesChange'> & {
  input: GenUiInput | undefined
  fallback?: string
  interactive?: boolean
  hint?: NonNullable<SurfaceReading['summaryInline']>['hint']
}

/** All plugin projections share this entry, including passive views with no Worker or subscription. */
export function SurfaceGenUi({
  input,
  layout,
  embedded,
  interactive = false,
  fallback,
  actions,
  hint,
  values,
  onValuesChange
}: SurfaceGenUiProps) {
  return (
    <GenUiRenderer
      input={input}
      layout={layout}
      embedded={embedded}
      interactive={interactive}
      fallback={fallback}
      actions={actions}
      actionHint={hint && { actionRef: hint.actionRef, content: <SurfaceGenUi input={hint.content} /> }}
      values={values}
      onValuesChange={onValuesChange}
    />
  )
}

function compatible(edits: Map<string, Edit>, fields: ReadonlyMap<string, GenUiFieldNode>) {
  const next = new Map<string, Edit>()
  for (const [name, edit] of edits) {
    const field = fields.get(name)
    if (field && field.id === edit.field.id && field.type === edit.field.type && acceptsFieldValue(field, edit.value))
      next.set(name, edit)
  }
  return next
}

/** Keep native edits independent of Worker echoes and the currently published action revision. */
export function SurfaceDocument({
  views,
  source,
  reading,
  slot,
  code,
  current,
  select,
  submit
}: {
  views: SurfaceViews
  source: SurfaceScope
  reading: SurfaceReading
  slot: string
  code?: string
  current: () => SurfaceReading | undefined
  select: (ref: string) => void
  submit: (ref: string, form: NonNullable<SurfaceInvocation['form']>) => Promise<SurfaceCommandResult>
}) {
  const { t } = useTranslation()
  const [frame, setFrame] = useState<SurfaceFrame>()
  const [editing, setEditing] = useState(false)
  const [composing, setComposing] = useState(false)
  const [submitting, setPending] = useState(false)
  const locked = useSyncExternalStore(views.onWrite, () => views.busy(reading, slot))
  const pending = locked || submitting
  const [feedback, setFeedback] = useState<SurfaceCommandResult>()
  const [reset, setReset] = useState(0)
  const busy = useRef(false)
  const channel = useRef<SurfaceWorker | undefined>(undefined)
  const isLegacySlot = slot === 'summary' || slot === 'header'
  const props = isLegacySlot ? reading.viewProps?.[slot] : reading.contributions?.[slot]?.viewProps
  const fallback = (isLegacySlot ? reading[slot] : reading.contributions?.[slot]?.content)!
  const approved = useMemo(() => readGenUi(fallback)!, [fallback])
  const bindings = useMemo(() => reading.bindings.filter((binding) => binding.slot === slot), [reading.bindings, slot])
  const fields = useMemo(
    () => new Set(bindings.flatMap((binding) => (binding.kind === 'command' ? binding.fields : []))),
    [bindings]
  )
  const [draft, setDraft] = useState(() => ({
    approved,
    edits: compatible(views.recall(source, slot, reading) ?? new Map(), approved.fields)
  }))
  if (approved !== draft.approved) setDraft({ approved, edits: compatible(draft.edits, approved.fields) })
  useLayoutEffect(() => {
    if (!submitting) views.remember(source, slot, reading, draft.edits)
  }, [views, source, slot, reading, submitting, draft.edits])
  const entered = useMemo(() => new Map([...draft.edits].map(([name, edit]) => [name, edit.value])), [draft.edits])
  const values = useMemo(() => {
    const resolved = resolveGenUiForm(approved, entered)
    const entries = new Map<string, string | string[]>()
    for (const name of fields) {
      const field = approved.fields.get(name)!
      entries.set(name, (resolved.values.get(name) ?? (field.type === 'CheckboxGroup' ? [] : '')) as string | string[])
    }
    return entries
  }, [approved, entered, fields])

  // A sibling slot may drop its bindings without issuing a new revision to this Worker.
  const workerBindings = useEffectEvent(() => ({
    refs: bindings.map((binding) => binding.ref),
    form: bindings.some((item) => item.kind === 'command') ? { pending, values: Object.fromEntries(values) } : undefined
  }))
  useLayoutEffect(() => {
    setEditing(false)
    if (!code || !props || reading.failed) {
      channel.current?.dispose()
      channel.current = undefined
      setFrame(undefined)
      return
    }
    channel.current ??= new SurfaceWorker((next) => {
      setEditing(next?.editing ?? false)
      setFrame(next)
    })
    channel.current.update(code, {
      revision: reading.revision,
      props,
      fallback,
      document: approved,
      ...workerBindings()
    })
  }, [code, reading.revision, reading.failed, props, fallback, approved, reset])
  useLayoutEffect(
    () => () => {
      channel.current?.dispose()
      channel.current = undefined
    },
    [code, reset]
  )
  useLayoutEffect(() => {
    channel.current?.setPending(pending)
  }, [pending])

  const view = code && props && frame?.revision === reading.revision && frame.current() ? frame : undefined
  const displayed = useRef<SurfaceReading | SurfaceFrame | undefined>(undefined)
  const visible = view ?? reading
  useLayoutEffect(() => {
    displayed.current = visible
    return () => {
      displayed.current = undefined
    }
  }, [visible])
  const active = () =>
    !pending &&
    !busy.current &&
    !reading.failed &&
    current() === reading &&
    displayed.current === visible &&
    (!view || view.current())
  const controlled = new Map(values)
  if (!editing)
    for (const [name, handler] of view?.fields ?? []) if (!fields.has(name)) controlled.set(name, handler.value)
  const actions = new Map<string, () => void>()
  async function run(command: Command, input: NonNullable<SurfaceInvocation['form']>['values']) {
    if (!active() || command.disabled || editing || composing) return
    busy.current = true
    setPending(true)
    setFeedback(undefined)
    const result = await submit(command.ref, {
      id: command.form,
      values: input
    })
    if (!displayed.current) return
    if (result.status === 'success' || result.status === 'partial') {
      setDraft((previous) => ({
        ...previous,
        edits: new Map([...previous.edits].filter(([name]) => !command.fields.includes(name)))
      }))
      setReset((n) => n + 1)
    }
    setFeedback(result)
    busy.current = false
    setPending(false)
  }
  const disabled = new Set<string>()
  if (view)
    for (const node of view.input.elements)
      if (node.type === 'Button' && view.disabled.has(node.id)) disabled.add(node.props.actionRef!)
  for (const binding of bindings) {
    const { ref } = binding
    if (disabled.has(ref)) continue
    if (binding.kind === 'command') {
      if (binding.disabled || composing || editing) continue
      if (!binding.fields.every((name) => validField(approved.fields.get(name)!, values.get(name)!))) continue
      const input = surfaceValues.safeParse(Object.fromEntries(binding.fields.map((name) => [name, values.get(name)])))
      if (input.success) actions.set(ref, () => void run(binding, input.data))
    } else
      actions.set(ref, () => {
        if (active()) select(ref)
      })
  }
  for (const [ref, eventId] of view?.local ?? [])
    if (!disabled.has(ref))
      actions.set(ref, () => {
        if (active()) view?.click(eventId)
      })
  const inline =
    (slot === 'summary' && reading.summaryInline) ||
    (slot === 'header' && approved.nodes[approved.root].type === 'Button')
  return (
    <div
      aria-busy={pending}
      onCompositionStartCapture={() => setComposing(true)}
      onCompositionEndCapture={() => setComposing(false)}>
      <SurfaceGenUi
        embedded
        layout={inline ? 'inline' : 'flow'}
        input={view?.input ?? fallback}
        interactive={!reading.failed && !pending}
        actions={actions}
        hint={slot === 'summary' ? reading.summaryInline?.hint : undefined}
        values={controlled}
        onValuesChange={(_, edit) => {
          if (!edit || !active()) return
          const { name, value } = edit
          const field = approved.fields.get(name) ?? view?.fields.get(name)?.field
          if (!field || (typeof value !== 'string' && !Array.isArray(value)) || !acceptsFieldValue(field, value)) return
          if (fields.has(name))
            setDraft((previous) => ({ ...previous, edits: new Map(previous.edits).set(name, { field, value }) }))
          if (channel.current?.change(field, value)) setEditing(true)
          setFeedback(undefined)
        }}
      />
      {pending && (
        <p role="status" className="text-xs text-muted-foreground">
          {t('common.loading')}
        </p>
      )}
      {feedback && feedback.status !== 'success' && (
        <p role="alert" className="text-xs wrap-anywhere text-error">
          {feedback.message}
        </p>
      )}
    </div>
  )
}
