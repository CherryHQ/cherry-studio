import { CircleHelp, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Input,
  Label,
  NormalTooltip,
  PortalContainerProvider,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Slider,
  usePortalContainer
} from '@cherrystudio/ui'
import { dataApiService } from '@data/DataApiService'
import { useModelMutations } from '@renderer/hooks/useModel'
import { useUninstallLocalModel } from '@renderer/hooks/useUninstallLocalModel'
import { localMemoryModeKeys } from '@renderer/i18n/label'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import {
  LOCAL_LLM_PROVIDER_ID,
  localChatSettingsPatchSchema,
  localMemoryModeSchema,
  localLlmUniqueModelId
} from '@shared/data/presets/localLlm'
import type { LocalModelBundleId } from '@shared/data/presets/localModel'
import type { OutputFor } from '@shared/ipc/types'

import { ModelIdentityFields } from './primitives/ModelIdentityFields'
import { ModelStreamingField } from './primitives/ModelStreamingField'
import ProviderSettingsDrawer from './primitives/ProviderSettingsDrawer'
import { drawerClasses } from './primitives/ProviderSettingsPrimitives'

interface Props {
  modelId: LocalModelBundleId
  name: string
  installed?: boolean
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
              <p className="text-xs leading-4 text-warning">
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

export function LocalModelSettingsDrawer({ modelId, name, installed = true, onClose }: Props) {
  const { t } = useTranslation()
  const { updateModel } = useModelMutations()
  const [config, setConfig] = useState<OutputFor<'local_model.get_chat_settings'>>()
  const [details, setDetails] = useState<Details>()
  const saved = useRef<Details | undefined>(undefined)
  const requested = useRef<Details | undefined>(undefined)
  const pending = useRef<Promise<unknown>>(Promise.resolve())
  const [loadFailed, setLoadFailed] = useState(false)
  const { removing, uninstall } = useUninstallLocalModel(modelId, details?.name ?? name)
  const [panel, setPanel] = useState<HTMLElement | null>(null)
  const bindForm = useCallback((node: HTMLFormElement | null) => {
    setPanel(node?.closest<HTMLElement>('[data-slot="page-side-panel"]') ?? null)
  }, [])

  useEffect(() => {
    let active = true
    void Promise.all([
      ipcApi.request('local_model.get_chat_settings', { id: modelId }),
      installed && dataApiService.get(`/models/${localLlmUniqueModelId(modelId)}`)
    ])
      .then(([data, model]) => {
        if (!active) return
        setConfig(data)
        if (!model) return
        const initial = {
          name: model.name,
          group: model.group ?? '',
          supportsStreaming: model.supportsStreaming ?? true
        }
        saved.current = initial
        requested.current = initial
        setDetails(initial)
      })
      .catch(() => {
        if (active) setLoadFailed(true)
      })
    return () => {
      active = false
    }
  }, [modelId, installed])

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

  async function setMemoryMode(value: string) {
    const memoryMode = localMemoryModeSchema.parse(value)
    const ok = await persist(() =>
      ipcApi.request('local_model.set_chat_settings', { id: modelId, settings: { memoryMode } })
    )
    if (ok)
      setConfig(
        (current) =>
          current && { ...current, settings: { ...current.settings, memoryMode }, effectiveContextSize: undefined }
      )
  }

  async function close() {
    if (removing) return
    const focused = document.activeElement
    if (focused instanceof HTMLInputElement && panel?.contains(focused)) focused.blur()
    await pending.current
    onClose()
  }

  async function remove() {
    if (await uninstall({ beforeRemove: () => pending.current })) onClose()
  }

  return (
    <ProviderSettingsDrawer
      open
      title={installed ? t('models.edit') : name}
      contentClassName="max-w-[calc(100%-1.5rem)]"
      onClose={() => void close()}
      footer={
        installed && (
          <Button type="button" variant="ghost" className="text-destructive" disabled={removing} onClick={remove}>
            <Trash2 className="size-4" />
            {t('settings.dependencies.localModels.uninstall')}
          </Button>
        )
      }>
      {config && (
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
          {details && (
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
          )}
          <PortalContainerProvider container={panel}>
            <div className={cn(drawerClasses.sectionCard, 'space-y-2')}>
              <div className="flex items-center justify-between gap-3">
                <Label htmlFor="local-model-memory-mode">{t('settings.dependencies.localModels.mode.label')}</Label>
                <Select
                  value={config.settings.memoryMode ?? 'balanced'}
                  onValueChange={(value) => void setMemoryMode(value)}>
                  <SelectTrigger id="local-model-memory-mode">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {localMemoryModeSchema.options
                      .filter(
                        (mode) => mode !== 'cpu' || (config.engine !== 'mlx' && config.engine !== 'ryzen-hybrid-bridge')
                      )
                      .map((mode) => (
                        <SelectItem key={mode} value={mode}>
                          {t(localMemoryModeKeys[mode].label)}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
              </div>
              <p className="text-xs text-muted-foreground">
                {t(localMemoryModeKeys[config.settings.memoryMode ?? 'balanced'].hint)}
              </p>
            </div>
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
            {details && (
              <ModelStreamingField
                checked={details.supportsStreaming}
                onChange={(value) => void commitDetail('supportsStreaming', value)}
              />
            )}
          </PortalContainerProvider>
        </form>
      )}
      {!config && !loadFailed && <p role="status">{t('common.loading')}</p>}
      {loadFailed && (
        <p role="alert" className="text-sm text-destructive">
          {t('settings.dependencies.localModels.settingsLoadFailed')}
        </p>
      )}
    </ProviderSettingsDrawer>
  )
}
