import { SlidersHorizontal } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tooltip
} from '@cherrystudio/ui'
import {
  enumerateAudioOutputs,
  enumerateMicrophones,
  subscribeMicrophoneChanges,
  type MicrophoneDevice
} from '@renderer/services/voice'

type DeviceKind = 'input' | 'output'
const SYSTEM_DEFAULT = 'default'

export function RealtimeVoiceDevices({
  input,
  output,
  disabled,
  onSelect
}: {
  input: string | null
  output: string | null
  disabled: boolean
  onSelect: (kind: DeviceKind, id: string | null) => void
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [devices, setDevices] = useState<Record<DeviceKind, readonly MicrophoneDevice[]>>()
  const [failed, setFailed] = useState(false)
  const label = t('voice.realtime.devices')

  useEffect(() => {
    if (!open) return
    let current = true
    const refresh = () => {
      void Promise.all([enumerateMicrophones(), enumerateAudioOutputs()]).then(
        ([input, output]) => {
          if (!current) return
          setDevices({ input, output })
          setFailed(false)
        },
        () => {
          if (current) setFailed(true)
        }
      )
    }
    if (!navigator.mediaDevices) {
      setFailed(true)
      return
    }
    refresh()
    const unsubscribe = subscribeMicrophoneChanges(refresh)
    return () => {
      current = false
      unsubscribe()
    }
  }, [open])

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip content={label}>
        <PopoverTrigger asChild>
          <Button variant="ghost" size="icon-sm" aria-label={label}>
            <SlidersHorizontal />
          </Button>
        </PopoverTrigger>
      </Tooltip>
      <PopoverContent aria-label={label} align="end" className="grid gap-3">
        {failed && <span role="alert">{t('voice.realtime.devices_failed')}</span>}
        {(['input', 'output'] as const).map((kind) => {
          const list = devices?.[kind] ?? []
          const selected = kind === 'input' ? input : output
          const inputDevice = kind === 'input'
          const name = t(inputDevice ? 'settings.voice.microphone.label' : 'settings.voice.realtime.output_device')
          return (
            <div key={kind} className="grid gap-1.5">
              <span className="text-sm font-medium">{name}</span>
              <Select
                value={selected ?? SYSTEM_DEFAULT}
                disabled={disabled || !devices}
                onValueChange={(id) => onSelect(kind, id === SYSTEM_DEFAULT ? null : id)}>
                <SelectTrigger aria-label={name} className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={SYSTEM_DEFAULT}>{t('settings.voice.microphone.system_default')}</SelectItem>
                  {selected && !list.some(({ deviceId }) => deviceId === selected) && (
                    <SelectItem value={selected} disabled>
                      {t(
                        inputDevice
                          ? 'settings.voice.status.microphone_unavailable'
                          : 'settings.voice.realtime.output_device_unavailable'
                      )}
                    </SelectItem>
                  )}
                  {list.map(({ deviceId, label }, index) => (
                    <SelectItem key={deviceId} value={deviceId}>
                      {label ||
                        t(
                          inputDevice
                            ? 'settings.voice.microphone.unnamed'
                            : 'settings.voice.realtime.unnamed_output_device',
                          { number: index + 1 }
                        )}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )
        })}
      </PopoverContent>
    </Popover>
  )
}
