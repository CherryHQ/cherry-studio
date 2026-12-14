import { Plus, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Input,
  InputNumber,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea
} from '@cherrystudio/ui'
import { toast } from '@renderer/services/toast'
import type { CustomParameter } from '@shared/data/types/model'

import { ProviderHelpText } from '../../primitives/ProviderSettingsPrimitives'

type CustomParameterType = CustomParameter['type']

export function ModelCustomParameters({
  initialValue,
  onSave
}: {
  initialValue: CustomParameter[] | undefined
  onSave: (parameters: CustomParameter[]) => Promise<unknown>
}) {
  const { t } = useTranslation()
  const [value, onChange] = useState(initialValue ?? [])
  const [saved, setSaved] = useState(value)
  const [saving, setSaving] = useState(false)
  const parameters = value.filter(({ name }) => name.trim())
  const save = async () => {
    setSaving(true)
    try {
      await onSave(parameters)
      onChange(parameters)
      setSaved(parameters)
    } catch {
      toast.error(t('common.error'))
    } finally {
      setSaving(false)
    }
  }
  const add = () => onChange([...value, { name: '', type: 'string', value: '' }])
  const remove = (index: number) => onChange(value.filter((_, i) => i !== index))
  const updateField = (index: number, patch: Partial<CustomParameter>) => {
    const next = [...value]
    if (patch.type && patch.type !== next[index].type) {
      next[index] = {
        name: next[index].name,
        type: patch.type,
        value: defaultValueForType(patch.type)
      } as CustomParameter
    } else {
      next[index] = { ...next[index], ...patch } as CustomParameter
    }
    onChange(next)
  }

  return (
    <fieldset disabled={saving} className="min-w-0 space-y-2">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-medium text-sm">{t('library.config.basic.custom_params')}</p>
          <ProviderHelpText>{t('library.config.basic.field.custom_params.hint')}</ProviderHelpText>
        </div>
        <Button type="button" variant="secondary" size="sm" onClick={add} className="h-7 gap-1 px-2.5 text-xs">
          <Plus size={12} />
          {t('library.config.basic.custom_params_add')}
        </Button>
      </div>

      {value.length > 0 ? (
        <div className="mt-2 space-y-2">
          {value.map((param, index) => (
            <CustomParameterRow
              key={index}
              param={param}
              onNameChange={(name) => updateField(index, { name })}
              onTypeChange={(type) => updateField(index, { type })}
              onValueChange={(nextValue) => updateField(index, { value: nextValue })}
              onDelete={() => remove(index)}
            />
          ))}
        </div>
      ) : null}
      {value !== saved && (
        <Button type="button" size="sm" disabled={saving} onClick={() => void save()}>
          {t('common.save')}
        </Button>
      )}
    </fieldset>
  )
}

function defaultValueForType(type: CustomParameterType): CustomParameter['value'] {
  switch (type) {
    case 'number':
      return 0
    case 'boolean':
      return false
    case 'json':
      return ''
    default:
      return ''
  }
}

function CustomParameterRow({
  param,
  onNameChange,
  onTypeChange,
  onValueChange,
  onDelete
}: {
  param: CustomParameter
  onNameChange: (name: string) => void
  onTypeChange: (type: CustomParameterType) => void
  onValueChange: (value: CustomParameter['value']) => void
  onDelete: () => void
}) {
  const { t } = useTranslation()
  const parameterValueLabel = param.name.trim()
    ? `${t('library.config.basic.custom_params_value')}: ${param.name.trim()}`
    : t('library.config.basic.custom_params_value')
  const jsonString =
    param.type === 'json'
      ? typeof param.value === 'string'
        ? param.value
        : JSON.stringify(param.value ?? '', null, 2)
      : ''
  const jsonInvalid = (() => {
    if (param.type !== 'json') return false
    if (!jsonString.trim() || jsonString === 'undefined') return false
    try {
      JSON.parse(jsonString)
      return false
    } catch {
      return true
    }
  })()

  return (
    <div className="rounded-xs border border-border-subtle bg-accent/15 p-2">
      <div className="flex items-center gap-2">
        <Input
          aria-label={t('library.config.basic.custom_params_name')}
          placeholder={t('library.config.basic.custom_params_name')}
          value={param.name}
          onChange={(event) => onNameChange(event.target.value)}
          className="min-w-0 flex-1"
        />
        <Select value={param.type} onValueChange={(value) => onTypeChange(value as CustomParameterType)}>
          <SelectTrigger size="sm" className="w-26 shrink-0">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="string">string</SelectItem>
            <SelectItem value="number">number</SelectItem>
            <SelectItem value="boolean">boolean</SelectItem>
            <SelectItem value="json">json</SelectItem>
          </SelectContent>
        </Select>
        {param.type !== 'json' ? (
          <div className="min-w-0 flex-1">
            {param.type === 'number' ? (
              // Neither `min` nor `step`: custom parameters accept any real
              // number, including negatives and fractions.
              <InputNumber
                aria-label={parameterValueLabel}
                value={typeof param.value === 'number' ? param.value : null}
                onValueChange={(value) => onValueChange(value ?? 0)}
                // Settle an incomplete numeric draft back to its value on focus.
                onBlur={(value) => onValueChange(value ?? 0)}
              />
            ) : null}
            {param.type === 'boolean' ? (
              <Select value={String(param.value)} onValueChange={(value) => onValueChange(value === 'true')}>
                <SelectTrigger size="sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="true">true</SelectItem>
                  <SelectItem value="false">false</SelectItem>
                </SelectContent>
              </Select>
            ) : null}
            {param.type === 'string' ? (
              <Input
                aria-label={parameterValueLabel}
                value={String(param.value)}
                onChange={(event) => onValueChange(event.target.value)}
              />
            ) : null}
          </div>
        ) : null}
        <Button
          type="button"
          variant="destructive"
          size="icon"
          aria-label={t('common.delete')}
          onClick={onDelete}
          className="h-8 w-8 shrink-0">
          <Trash2 size={12} />
        </Button>
      </div>
      {param.type === 'json' ? (
        <div className="mt-2">
          <Textarea.Input
            value={jsonString}
            onValueChange={onValueChange}
            aria-label={parameterValueLabel}
            rows={4}
            spellCheck={false}
            placeholder='{"key": "value"}'
            hasError={jsonInvalid}
          />
          {jsonInvalid ? <p className="mt-1 text-error text-xs">{t('library.config.basic.json_invalid')}</p> : null}
        </div>
      ) : null}
    </div>
  )
}
