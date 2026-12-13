import { type ComponentProps, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { RuntimeEffortControl } from '@cherrystudio/agent-runtime'
import type { PopoverContent } from '@cherrystudio/ui'
import { ReasoningEffortControl, type ReasoningEffortControlOption } from '@renderer/components/ModelSpeedControl'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { getErrorMessage } from '@renderer/utils/error'
import { reasoningEffortLabel } from '@renderer/utils/reasoning'

export interface LocalAgentThoughtControlConfig {
  sessionId: string
  selection: RuntimeEffortControl
  disabled: boolean
}

export interface LocalAgentThoughtControlState {
  options: ReasoningEffortControlOption[]
  currentValue: string
  currentLabel: string
  disabled: boolean
  readOnlyNotice: string
  onChange: (value: string) => void
}

export function useLocalAgentThoughtControl(
  config?: LocalAgentThoughtControlConfig
): LocalAgentThoughtControlState | null {
  const { t } = useTranslation()
  const sessionId = config?.sessionId
  const selection = config?.selection
  const disabled = config?.disabled ?? false
  const selectionKey = selection ? JSON.stringify([sessionId, selection.id, selection.modelId]) : ''
  const [pending, setPending] = useState<{ selectionKey: string; value: string } | null>(null)
  const inFlightKeyRef = useRef<string | null>(null)
  const queuedValueRef = useRef<string | null>(null)
  const activeKeyRef = useRef(selectionKey)
  activeKeyRef.current = selectionKey
  const latestCurrentValueRef = useRef(selection?.currentValue ?? '')
  latestCurrentValueRef.current = selection?.currentValue ?? ''

  useEffect(() => {
    queuedValueRef.current = null
    setPending(null)
  }, [selectionKey])

  useEffect(() => {
    if (!selection) return
    if (inFlightKeyRef.current !== selectionKey && queuedValueRef.current === null) {
      setPending((current) =>
        current?.selectionKey === selectionKey && current.value === selection.currentValue ? null : current
      )
    }
  }, [selection, selectionKey])

  const options = useMemo<ReasoningEffortControlOption[]>(
    () =>
      selection?.options.map((option) => ({
        value: option.value,
        label: reasoningEffortLabel(option.value, t, option.name),
        tier: option.value.trim().toLowerCase()
      })) ?? [],
    [selection?.options, t]
  )

  if (!config || !selection || !sessionId || options.length <= 1) return null

  const currentValue = pending?.selectionKey === selectionKey ? pending.value : selection.currentValue
  const currentOption = options.find((option) => option.value === currentValue)
  const currentLabel = currentOption?.label ?? currentValue

  const dispatchSelection = async (value: string) => {
    await ipcApi.request('ai.local_agents.set_thought_level', {
      sessionId,
      configId: selection.id,
      value,
      ...(selection.modelId ? { modelId: selection.modelId } : {})
    })
  }

  const handleChange = (nextValue: string) => {
    if (disabled || nextValue === currentValue) return
    setPending({ selectionKey, value: nextValue })
    queuedValueRef.current = nextValue
    if (inFlightKeyRef.current === selectionKey) return

    inFlightKeyRef.current = selectionKey
    const runKey = selectionKey
    void (async () => {
      try {
        let lastTarget: string | null = null
        while (queuedValueRef.current !== null && activeKeyRef.current === runKey) {
          const targetValue = queuedValueRef.current
          queuedValueRef.current = null
          lastTarget = targetValue
          await dispatchSelection(targetValue)
        }
        if (
          lastTarget !== null &&
          activeKeyRef.current === runKey &&
          queuedValueRef.current === null &&
          latestCurrentValueRef.current === lastTarget
        ) {
          setPending((current) => (current?.selectionKey === runKey ? null : current))
        }
      } catch (error) {
        if (activeKeyRef.current === runKey) {
          queuedValueRef.current = null
          setPending((current) => (current?.selectionKey === runKey ? null : current))
        }
        toast.error(getErrorMessage(error))
      } finally {
        if (inFlightKeyRef.current === runKey) {
          inFlightKeyRef.current = null
        }
      }
    })()
  }

  return {
    options,
    currentValue,
    currentLabel,
    disabled,
    readOnlyNotice: t('local_agents.configuration_read_only'),
    onChange: handleChange
  }
}

export function LocalAgentThoughtControl({
  sessionId,
  selection,
  disabled,
  side = 'top'
}: {
  sessionId: string
  selection: RuntimeEffortControl
  disabled: boolean
  side?: ComponentProps<typeof PopoverContent>['side']
}) {
  const state = useLocalAgentThoughtControl({ sessionId, selection, disabled })
  if (!state) return null

  return (
    <ReasoningEffortControl
      options={state.options}
      currentValue={state.currentValue}
      disabled={state.disabled}
      readOnlyNotice={state.readOnlyNotice}
      side={side}
      onChange={state.onChange}
    />
  )
}
