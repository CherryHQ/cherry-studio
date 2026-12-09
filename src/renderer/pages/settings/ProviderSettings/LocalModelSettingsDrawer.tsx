import { CircleHelp, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Input,
  Label,
  NormalTooltip,
  PortalContainerProvider,
  Slider,
  usePortalContainer
} from '@cherrystudio/ui'
import { dataApiService } from '@data/DataApiService'
import { removeLocalModel } from '@renderer/hooks/useLocalModel'
import { useModelMutations } from '@renderer/hooks/useModel'
import { ipcApi } from '@renderer/ipc'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import {
  LOCAL_LLM_PROVIDER_ID,
  localChatSettingsPatchSchema,
  localLlmUniqueModelId
} from '@shared/data/presets/localLlm'
import type { LocalModelBundleId, LocalModelCapability } from '@shared/data/presets/localModel'
import type { OutputFor } from '@shared/ipc/types'

import { ModelIdentityFields } from './primitives/ModelIdentityFields'
import { ModelStreamingField } from './primitives/ModelStreamingField'
import ProviderSettingsDrawer from './primitives/ProviderSettingsDrawer'
import { drawerClasses } from './primitives/ProviderSettingsPrimitives'

interface Props {
  modelId: LocalModelBundleId
  name: string
  capability: LocalModelCapability
  onClose: () => void
}

const fieldGroups = [
  [
    {
      key: 'contextSize',
      label: 'models.detail.context_window',
      help: 'settings.dependencies.localModels.parameters.contextSize',
      min: 1,
      sliderStep: 1,
      inputStep: 1
    },
    {
      key: 'maxInputTokens',
      label: 'settings.models.add.max_input_tokens.label',
      help: 'settings.dependencies.localModels.parameters.maxInputTokens',
      min: 0,
      sliderStep: 256,
      inputStep: 1
    },
    {
      key: 'maxOutputTokens',
      label: 'settings.models.add.max_output_tokens.label',
      help: 'settings.dependencies.localModels.parameters.maxOutputTokens',
      min: 0,
      sliderStep: 128,
      inputStep: 1
    }
  ],
  [
    {
      key: 'temperature',
      label: 'library.config.basic.temperature',
      help: 'settings.dependencies.localModels.parameters.temperature',
      min: 0,
      sliderStep: 0.05,
      inputStep: 'any',
      sliderMax: 2
    },
    {
      key: 'topK',
      label: 'library.config.basic.top_k',
      help: 'settings.dependencies.localModels.parameters.topK',
      min: 0,
      sliderStep: 1,
      inputStep: 1,
      sliderMax: 100
    },
    {
      key: 'topP',
      label: 'library.config.basic.top_p',
      help: 'settings.dependencies.localModels.parameters.topP',
      min: 0,
      sliderStep: 0.01,
      inputStep: 'any',
      sliderMax: 1
    }
  ],
  [
    {
      key: 'idleUnloadMinutes',
      label: 'settings.dependencies.localModels.idleUnloadMinutes',
      help: 'settings.dependencies.localModels.parameters.idleUnloadMinutes',
      min: 0,
      inputStep: 1
    }
  ]
] as const

type Parameter = (typeof fieldGroups)[number][number]

function ParameterField({
  field,
  initialValue,
  contextLimit,
  effectiveContextSize,
  onCommit
}: {
  field: Parameter
  initialValue: number
  contextLimit: number
  effectiveContextSize?: number
  onCommit: (value: number) => Promise<boolean>
}) {
  const { t } = useTranslation()
  const id = useId()
  const label = t(field.label)
  const panel = usePortalContainer()
  const [draft, setDraft] = useState(String(initialValue))
  const requested = useRef(initialValue)
  const saved = useRef(initialValue)
  const hasSlider = 'sliderStep' in field
  const [sliderMax, setSliderMax] = useState(
    Math.max('sliderMax' in field ? field.sliderMax : contextLimit, initialValue)
  )
  const limit =
    hasSlider && !('sliderMax' in field)
      ? contextLimit
      : (localChatSettingsPatchSchema.shape[field.key].unwrap().maxValue ?? undefined)
  const number = draft === '' ? initialValue : Number(draft)
  const value = Math.max(field.min, Math.min(sliderMax, Number.isFinite(number) ? number : initialValue))
  const useContextSteps = field.key === 'contextSize' && value >= 512
  const sliderMin = useContextSteps ? 512 : field.min

  async function commit(next: number) {
    setDraft(String(next))
    if (next === requested.current) return
    requested.current = next
    if (await onCommit(next)) saved.current = next
    else if (requested.current === next) {
      requested.current = saved.current
      const restored = String(saved.current)
      setDraft((current) => (current === String(next) ? restored : current))
    }
  }

  return (
    <div className="grid gap-1">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-1.5">
          <Label className={drawerClasses.fieldTitle} htmlFor={id}>
            {label}
          </Label>
          <NormalTooltip
            content={t(field.help)}
            side="top"
            align="start"
            contentProps={{
              collisionBoundary: panel,
              collisionPadding: 12,
              className: 'max-w-[min(16rem,var(--radix-tooltip-content-available-width))] [overflow-wrap:anywhere]'
            }}>
            <button type="button" aria-label={label} className="rounded-sm text-muted-foreground hover:text-foreground">
              <CircleHelp className="size-3.5" aria-hidden />
            </button>
          </NormalTooltip>
        </div>
        <Input
          id={id}
          className="relative h-7 w-22 px-2 text-center tabular-nums [&::-webkit-inner-spin-button]:absolute [&::-webkit-inner-spin-button]:end-1"
          name={field.key}
          type="number"
          required
          min={field.min}
          max={limit}
          step={field.inputStep}
          value={draft}
          onBlur={({ currentTarget }) => {
            if (currentTarget.validity.valid) void commit(currentTarget.valueAsNumber)
            else setDraft(String(requested.current))
          }}
          onChange={({ currentTarget }) => {
            setDraft(currentTarget.value)
            if (hasSlider && currentTarget.validity.valid && currentTarget.valueAsNumber > sliderMax) {
              setSliderMax(currentTarget.valueAsNumber)
            }
          }}
        />
      </div>
      {hasSlider && (
        <>
          <Slider
            className="py-2"
            size="sm"
            min={sliderMin}
            max={sliderMax}
            step={useContextSteps ? 512 : field.sliderStep}
            value={[value]}
            getThumbAriaLabel={() => label}
            onValueChange={([next]) => setDraft(String(next))}
            onValueCommit={([next]) => void commit(next)}
          />
          <div aria-hidden="true" className="flex justify-between text-xs text-muted-foreground tabular-nums">
            <span>{sliderMin}</span>
            <span>{sliderMax}</span>
          </div>
          {field.key === 'contextSize' &&
            effectiveContextSize !== undefined &&
            effectiveContextSize < value &&
            draft === String(saved.current) && (
              <p className="text-warning text-xs leading-4">
                {t('settings.dependencies.localModels.parameters.effectiveContextNotice', {
                  effective: effectiveContextSize.toLocaleString(),
                  configured: value.toLocaleString()
                })}
              </p>
            )}
        </>
      )}
    </div>
  )
}

type Details = { name: string; group: string; supportsStreaming: boolean }

export function LocalModelSettingsDrawer({ modelId, name, capability, onClose }: Props) {
  const { t } = useTranslation()
  const { updateModel } = useModelMutations()
  const [config, setConfig] = useState<OutputFor<'local_model.get_chat_settings'>>()
  const [details, setDetails] = useState<Details>()
  const saved = useRef<Details | undefined>(undefined)
  const requested = useRef<Details | undefined>(undefined)
  const pending = useRef<Promise<unknown>>(Promise.resolve())
  const [error, setError] = useState<
    | 'settings.dependencies.localModels.settingsLoadFailed'
    | 'settings.dependencies.localModels.notice.inUse'
    | 'settings.dependencies.localModels.notice.removeFailed'
  >()
  const [removing, setRemoving] = useState(false)
  const [panel, setPanel] = useState<HTMLElement | null>(null)
  const bindForm = useCallback((node: HTMLFormElement | null) => {
    setPanel(node?.closest<HTMLElement>('[data-slot="page-side-panel"]') ?? null)
  }, [])

  useEffect(() => {
    if (capability !== 'llm') return
    let active = true
    void Promise.all([
      ipcApi.request('local_model.get_chat_settings', { id: modelId }),
      dataApiService.get(`/models/${localLlmUniqueModelId(modelId)}`)
    ])
      .then(([data, model]) => {
        if (!active) return
        const initial = {
          name: model.name,
          group: model.group ?? '',
          supportsStreaming: model.supportsStreaming ?? true
        }
        saved.current = initial
        requested.current = initial
        setDetails(initial)
        setConfig(data)
      })
      .catch(() => {
        if (active) setError('settings.dependencies.localModels.settingsLoadFailed')
      })
    return () => {
      active = false
    }
  }, [modelId, capability])

  function persist(write: () => Promise<unknown>): Promise<boolean> {
    const result = pending.current.then(async () => {
      try {
        await write()
        return true
      } catch {
        toast.error(t('common.save_failed'))
        return false
      }
    })
    pending.current = result
    return result
  }

  async function commitDetail<K extends keyof Details>(key: K, value: Details[K]) {
    const previous = requested.current
    if (!previous || !saved.current) return
    setDetails((current) => current && { ...current, [key]: value })
    if (previous[key] === value) return
    requested.current = { ...previous, [key]: value }
    if (await persist(() => updateModel(LOCAL_LLM_PROVIDER_ID, modelId, { [key]: value }))) {
      saved.current = { ...saved.current, [key]: value }
    } else if (requested.current[key] === value) {
      const restored = saved.current[key]
      requested.current = { ...requested.current, [key]: restored }
      setDetails((current) => (current && current[key] === value ? { ...current, [key]: restored } : current))
    }
  }

  async function close() {
    if (removing) return
    const focused = document.activeElement
    if (focused instanceof HTMLInputElement && panel?.contains(focused)) focused.blur()
    await pending.current
    onClose()
  }

  async function remove() {
    const confirmed = await popup.confirm({
      title:
        capability === 'asr'
          ? t('settings.voice.resources.remove_title')
          : t('models.selection.remove_model', { name: details?.name ?? name }),
      content: capability === 'asr' ? t('settings.voice.resources.remove_description') : undefined,
      okText: t('settings.dependencies.localModels.remove'),
      cancelText: t('common.cancel')
    })
    if (!confirmed) return
    setRemoving(true)
    try {
      await pending.current
      const { removed } = await removeLocalModel(modelId)
      if (removed) onClose()
      else setError('settings.dependencies.localModels.notice.inUse')
    } catch {
      setError('settings.dependencies.localModels.notice.removeFailed')
    } finally {
      setRemoving(false)
    }
  }

  return (
    <ProviderSettingsDrawer
      open
      title={capability === 'llm' ? t('models.edit') : name}
      contentClassName="max-w-[calc(100%-1.5rem)]"
      onClose={() => void close()}
      footer={
        <Button type="button" variant="ghost" className="text-destructive" disabled={removing} onClick={remove}>
          <Trash2 className="size-4" />
          {t('settings.models.manage.remove_model')}
        </Button>
      }>
      {config && details && (
        <form
          ref={bindForm}
          className={drawerClasses.form}
          onSubmit={(event) => event.preventDefault()}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.target instanceof HTMLInputElement) {
              event.preventDefault()
              event.target.blur()
            }
          }}>
          <div className={drawerClasses.fieldList}>
            <ModelIdentityFields
              values={{ modelId, name: details.name, group: details.group }}
              modelIdDisabled
              onNameChange={(value) => setDetails({ ...details, name: value })}
              onNameBlur={() => void commitDetail('name', details.name.trim() || requested.current?.name || name)}
              onGroupChange={(value) => setDetails({ ...details, group: value })}
              onGroupBlur={() => void commitDetail('group', details.group.trim())}
            />
          </div>
          <PortalContainerProvider container={panel}>
            {fieldGroups.map((group) => (
              <div key={group[0].key} className={cn(drawerClasses.sectionCard, 'space-y-6')}>
                {group.map((field) => (
                  <ParameterField
                    key={field.key}
                    field={field}
                    initialValue={config.settings[field.key]}
                    contextLimit={config.maxContextSize}
                    effectiveContextSize={field.key === 'contextSize' ? config.effectiveContextSize : undefined}
                    onCommit={async (value) => {
                      const ok = await persist(() =>
                        ipcApi.request('local_model.set_chat_settings', {
                          id: modelId,
                          settings: { [field.key]: value }
                        })
                      )
                      if (ok && field.key === 'contextSize') {
                        setConfig((current) => (current ? { ...current, effectiveContextSize: undefined } : current))
                      }
                      return ok
                    }}
                  />
                ))}
              </div>
            ))}
            <ModelStreamingField
              checked={details.supportsStreaming}
              onChange={(value) => void commitDetail('supportsStreaming', value)}
            />
          </PortalContainerProvider>
        </form>
      )}
      {capability === 'llm' && !config && !error && <p role="status">{t('common.loading')}</p>}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {t(error)}
        </p>
      )}
    </ProviderSettingsDrawer>
  )
}
