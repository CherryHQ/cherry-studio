import { FolderOpen, RotateCcw } from 'lucide-react'
import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { SettingsFieldSchema } from '@cherrystudio/plugin-sdk/ui'
import {
  Button,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  Tooltip
} from '@cherrystudio/ui'
import { settingsControlClasses, settingsSelectContentClassName } from '@renderer/components/settingsLayoutStyles'
import { SettingRow, SettingRowTitle } from '@renderer/components/SettingsPrimitives'
import { ipcApi } from '@renderer/ipc'
import { usePluginNamespaceTranslation } from '@renderer/services/plugins/uiPluginRegistry'
import { cn } from '@renderer/utils/style'
import { AbsoluteFilePathSchema } from '@shared/types/file'

export interface PluginSchemaFieldRowProps {
  readonly pluginId: string
  readonly field: SettingsFieldSchema
  readonly value: unknown
  readonly generation: number
  readonly disabled?: boolean
  readonly controlClassName?: string
  readonly onEdit: (key: string, generation: number, editing: boolean) => void
  readonly onChange: (nextValue: unknown) => void
}

export function PluginSchemaFieldRow({
  pluginId,
  field,
  value,
  generation,
  disabled,
  controlClassName = settingsControlClasses.field,
  onEdit,
  onChange
}: PluginSchemaFieldRowProps) {
  const { t } = usePluginNamespaceTranslation(pluginId)
  const { t: tApp } = useTranslation()
  const labelId = useId()
  const descriptionId = useId()
  const accessibleName = {
    'aria-labelledby': labelId,
    'aria-describedby': field.descriptionKey ? descriptionId : undefined
  }
  const resolvedValue = value !== undefined ? value : field.defaultValue
  const stringValue = typeof resolvedValue === 'string' ? resolvedValue : ''
  const textValue =
    field.type === 'number' ? (typeof resolvedValue === 'number' ? String(resolvedValue) : '') : stringValue
  const [draft, setDraft] = useState(textValue)
  const pendingTimerRef = useRef<number | null>(null)
  useLayoutEffect(() => {
    // A failed earlier save can restore the stored value while the user types the next one.
    if (pendingTimerRef.current === null) setDraft(textValue)
  }, [textValue, generation])

  const cancelDraft = useCallback(() => {
    if (pendingTimerRef.current === null) return
    window.clearTimeout(pendingTimerRef.current)
    pendingTimerRef.current = null
    onEdit(field.key, generation, false)
  }, [field.key, generation, onEdit])

  useLayoutEffect(() => cancelDraft, [cancelDraft])

  const commitText = (raw: string) => {
    cancelDraft()
    if (field.type === 'number') {
      const trimmed = raw.trim()
      if (!trimmed) return
      const parsed = Number(trimmed)
      if (Number.isFinite(parsed) && parsed !== resolvedValue) onChange(parsed)
    } else if (raw !== stringValue) {
      onChange(raw)
    }
  }

  const scheduleCommitText = (raw: string) => {
    onEdit(field.key, generation, true)
    setDraft(raw)
    if (pendingTimerRef.current !== null) window.clearTimeout(pendingTimerRef.current)
    pendingTimerRef.current = window.setTimeout(() => commitText(raw), 250)
  }

  const handleReset = () => {
    cancelDraft()
    if (field.type === 'number') {
      setDraft(typeof field.defaultValue === 'number' ? String(field.defaultValue) : '')
    } else if (field.type === 'string') {
      setDraft(typeof field.defaultValue === 'string' ? field.defaultValue : '')
    }
    onChange(field.defaultValue)
  }

  const handlePickDirectory = async () => {
    try {
      const parsedPath = AbsoluteFilePathSchema.safeParse(draft.trim())
      const selected = await ipcApi.request(
        'file.select_folder',
        parsedPath.success ? { defaultPath: parsedPath.data } : {}
      )
      if (selected) {
        cancelDraft()
        setDraft(selected)
        if (selected !== resolvedValue) onChange(selected)
      }
    } catch {
      // Ignore native folder dialog errors or cancellations.
    }
  }

  const isDefault =
    field.type === 'number'
      ? Number(resolvedValue) === Number(field.defaultValue)
      : field.type === 'string'
        ? (typeof resolvedValue === 'string' ? resolvedValue : '') ===
          (typeof field.defaultValue === 'string' ? field.defaultValue : '')
        : resolvedValue === field.defaultValue
  const canReset = field.type !== 'boolean' && !isDefault
  const isMono = field.inputKind === 'code' || field.inputKind === 'path'

  return (
    <SettingRow>
      <div className="min-w-0 flex-1">
        <SettingRowTitle id={labelId}>{t(field.labelKey)}</SettingRowTitle>
        {field.descriptionKey && (
          <p id={descriptionId} className="mt-0.5 text-xs leading-4 text-muted-foreground">
            {t(field.descriptionKey)}
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {canReset && (
          <Tooltip content={tApp('settings.plugins.resetField')} asChild>
            <Button
              disabled={disabled}
              variant="ghost"
              size="icon-sm"
              className="size-8 text-muted-foreground hover:text-foreground"
              aria-label={tApp('settings.plugins.resetField')}
              onClick={handleReset}>
              <RotateCcw className="size-3.5" />
            </Button>
          </Tooltip>
        )}
        {field.type === 'boolean' && (
          <Switch
            {...accessibleName}
            size="sm"
            checked={Boolean(resolvedValue)}
            disabled={disabled}
            onCheckedChange={(checked) => onChange(checked)}
          />
        )}
        {field.type === 'string' && field.inputKind === 'directory' && (
          <InputGroup className={cn('h-8 bg-transparent dark:bg-input/30', controlClassName)}>
            <InputGroupInput
              {...accessibleName}
              className="font-mono text-xs"
              placeholder={field.placeholderKey ? t(field.placeholderKey) : undefined}
              value={draft}
              disabled={disabled}
              onChange={(event) => scheduleCommitText(event.target.value)}
              onBlur={() => commitText(draft)}
            />
            <InputGroupAddon align="inline-end">
              <Tooltip content={tApp('settings.plugins.chooseDirectory')} asChild>
                <InputGroupButton
                  size="icon-xs"
                  aria-label={tApp('settings.plugins.chooseDirectory')}
                  disabled={disabled}
                  onClick={() => void handlePickDirectory()}>
                  <FolderOpen className="size-3.5" />
                </InputGroupButton>
              </Tooltip>
            </InputGroupAddon>
          </InputGroup>
        )}
        {field.type === 'string' && field.inputKind !== 'directory' && (
          <Input
            {...accessibleName}
            disabled={disabled}
            className={cn('h-8 text-sm', isMono && 'font-mono', controlClassName)}
            placeholder={field.placeholderKey ? t(field.placeholderKey) : undefined}
            value={draft}
            onChange={(event) => scheduleCommitText(event.target.value)}
            onBlur={() => commitText(draft)}
          />
        )}
        {field.type === 'number' && (
          <Input
            {...accessibleName}
            disabled={disabled}
            type="number"
            className={cn('h-8 text-right text-sm tabular-nums', settingsControlClasses.compact)}
            value={draft}
            onChange={(event) => scheduleCommitText(event.target.value)}
            onBlur={() => commitText(draft)}
          />
        )}
        {field.type === 'select' && (
          <Select
            disabled={disabled}
            value={typeof resolvedValue === 'string' ? resolvedValue : ''}
            onValueChange={onChange}>
            <SelectTrigger {...accessibleName} size="sm" className={cn('h-8', controlClassName)}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent className={settingsSelectContentClassName}>
              {(field.options ?? []).map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {t(option.labelKey)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </div>
    </SettingRow>
  )
}
