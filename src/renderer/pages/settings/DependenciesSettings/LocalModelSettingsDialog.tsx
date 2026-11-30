import { Trash2 } from 'lucide-react'
import { type FormEvent, useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, Input, Label } from '@cherrystudio/ui'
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
  onRemove: () => Promise<void>
}

const fields = [
  { key: 'contextSize', label: 'models.detail.context_window', min: 1, step: 1 },
  { key: 'temperature', label: 'library.config.basic.temperature', min: 0, step: 'any' },
  { key: 'topK', label: 'library.config.basic.top_k', min: 0, step: 1 },
  { key: 'topP', label: 'library.config.basic.top_p', min: 0, step: 'any' }
] as const

export function LocalModelSettingsDialog({ modelId, name, capability, onClose, onRemove }: Props) {
  const { t } = useTranslation()
  const formId = useId()
  const [config, setConfig] = useState<OutputFor<'local_model.get_chat_settings'>>()
  const [error, setError] = useState<'common.save_failed' | 'settings.dependencies.localModels.settingsLoadFailed'>()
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
    await onRemove()
    onClose()
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose()
      }}>
      <DialogContent className="sm:max-w-md" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>{name}</DialogTitle>
        </DialogHeader>
        {config && (
          <form id={formId} onSubmit={save} className="grid grid-cols-2 gap-4">
            {fields.map(({ key, label, min, step }) => (
              <div key={key} className="grid gap-2">
                <Label htmlFor={`${formId}-${key}`}>{t(label)}</Label>
                <Input
                  id={`${formId}-${key}`}
                  name={key}
                  type="number"
                  required
                  min={min}
                  max={
                    key === 'contextSize'
                      ? config.defaults.contextSize
                      : (localChatSettingsSchema.shape[key].maxValue ?? undefined)
                  }
                  step={step}
                  defaultValue={config.settings[key]}
                />
              </div>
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
