import { CircleHelp, Trash2 } from 'lucide-react'
import { type FormEvent, useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  NormalTooltip,
  Slider,
  usePortalContainer
} from '@cherrystudio/ui'
import { removeLocalModel } from '@renderer/hooks/useLocalModel'
import { ipcApi } from '@renderer/ipc'
import { popup } from '@renderer/services/popup'
import { localChatSettingsSchema } from '@shared/data/presets/localLlm'
import type { LocalModelBundleId, LocalModelCapability } from '@shared/data/presets/localModel'
import type { OutputFor } from '@shared/ipc/types'

interface Props {
  modelId: LocalModelBundleId
  name: string
  capability: LocalModelCapability
  onClose: () => void
}

const fields = [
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
  },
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
] as const

function ParameterSlider({
  field,
  initialValue,
  contextLimit
}: {
  field: (typeof fields)[number]
  initialValue: number
  contextLimit: number
}) {
  const { t } = useTranslation()
  const id = useId()
  const label = t(field.label)
  const dialog = usePortalContainer()
  const [draft, setDraft] = useState(String(initialValue))
  const [sliderMax, setSliderMax] = useState(
    Math.max('sliderMax' in field ? field.sliderMax : contextLimit, initialValue)
  )
  const limit = 'sliderMax' in field ? (localChatSettingsSchema.shape[field.key].maxValue ?? undefined) : contextLimit
  const number = draft === '' ? initialValue : Number(draft)
  const value = Math.max(field.min, Math.min(sliderMax, Number.isFinite(number) ? number : initialValue))
  const useContextSteps = field.key === 'contextSize' && value >= 512
  const sliderMin = useContextSteps ? 512 : field.min

  return (
    <div className="grid gap-1">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-1.5">
          <Label htmlFor={id}>{label}</Label>
          <NormalTooltip
            content={t(field.help)}
            side="top"
            align="start"
            contentProps={{
              collisionBoundary: dialog,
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
          onChange={({ currentTarget }) => {
            setDraft(currentTarget.value)
            if (currentTarget.validity.valid && currentTarget.valueAsNumber > sliderMax) {
              setSliderMax(currentTarget.valueAsNumber)
            }
          }}
        />
      </div>
      <Slider
        className="py-2"
        size="sm"
        min={sliderMin}
        max={sliderMax}
        step={useContextSteps ? 512 : field.sliderStep}
        value={[value]}
        getThumbAriaLabel={() => label}
        onValueChange={([next]) => setDraft(String(next))}
      />
      <div aria-hidden="true" className="flex justify-between text-xs text-muted-foreground tabular-nums">
        <span>{sliderMin}</span>
        <span>{sliderMax}</span>
      </div>
    </div>
  )
}

export function LocalModelSettingsDialog({ modelId, name, capability, onClose }: Props) {
  const { t } = useTranslation()
  const formId = useId()
  const [config, setConfig] = useState<OutputFor<'local_model.get_chat_settings'>>()
  const [error, setError] = useState<
    | 'common.save_failed'
    | 'settings.dependencies.localModels.settingsLoadFailed'
    | 'settings.dependencies.localModels.notice.inUse'
    | 'settings.dependencies.localModels.notice.removeFailed'
  >()
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (capability !== 'llm') return
    let active = true
    void ipcApi.request('local_model.get_chat_settings', { id: modelId }).then(
      (data) => {
        if (active) setConfig(data)
      },
      () => {
        if (active) setError('settings.dependencies.localModels.settingsLoadFailed')
      }
    )
    return () => {
      active = false
    }
  }, [modelId, capability])

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!config || busy) return
    const form = new FormData(event.currentTarget)
    const settings = localChatSettingsSchema.safeParse(
      Object.fromEntries(fields.map(({ key }) => [key, Number(form.get(key))]))
    )
    if (!settings.success) {
      setError('common.save_failed')
      return
    }
    setBusy(true)
    try {
      await ipcApi.request('local_model.set_chat_settings', { id: modelId, settings: settings.data })
      onClose()
    } catch {
      setError('common.save_failed')
      setBusy(false)
    }
  }

  async function remove() {
    const confirmed = await popup.confirm({
      title:
        capability === 'asr'
          ? t('settings.voice.resources.remove_title')
          : t('models.selection.remove_model', { name }),
      content: capability === 'asr' ? t('settings.voice.resources.remove_description') : undefined,
      okText: t('common.delete'),
      cancelText: t('common.cancel')
    })
    if (!confirmed) return
    setBusy(true)
    try {
      const { removed } = await removeLocalModel(modelId)
      if (removed) onClose()
      else setError('settings.dependencies.localModels.notice.inUse')
    } catch {
      setError('settings.dependencies.localModels.notice.removeFailed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose()
      }}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>{name}</DialogTitle>
        </DialogHeader>
        {config && (
          <form id={formId} onSubmit={save} className="grid gap-6">
            {fields.map((field) => (
              <ParameterSlider
                key={field.key}
                field={field}
                initialValue={config.settings[field.key]}
                contextLimit={config.maxContextSize}
              />
            ))}
          </form>
        )}
        {capability === 'llm' && !config && !error && <p role="status">{t('common.loading')}</p>}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {t(error)}
          </p>
        )}
        <DialogFooter>
          <Button variant="ghost" className="text-destructive sm:mr-auto" disabled={busy} onClick={remove}>
            <Trash2 className="size-4" />
            {t('settings.models.manage.remove_model')}
          </Button>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            {t(config ? 'common.cancel' : 'common.close')}
          </Button>
          {config && (
            <Button type="submit" form={formId} disabled={busy}>
              {t('common.save')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
