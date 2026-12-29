import { Plus, Trash2 } from 'lucide-react'
import { useId, useRef, useState } from 'react'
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
import { cn } from '@renderer/utils/style'
import type { CustomParameter } from '@shared/data/types/model'

import { drawerClasses, ProviderHelpText } from '../../primitives/ProviderSettingsPrimitives'

type CustomParameterType = CustomParameter['type']

interface CustomParameterDraft {
  id: number
  param: CustomParameter
}

function createInitialRows(initialValue: CustomParameter[] | undefined): CustomParameterDraft[] {
  return (initialValue ?? []).map((param, index) => ({ id: index + 1, param }))
}

function getJsonValueString(param: CustomParameter): string {
  if (param.type !== 'json') return ''
  return typeof param.value === 'string' ? param.value : JSON.stringify(param.value ?? '', null, 2)
}

function isInvalidJsonParameter(param: CustomParameter): boolean {
  if (param.type !== 'json') return false
  const jsonString = getJsonValueString(param)
  if (!jsonString.trim() || jsonString === 'undefined') return false
  try {
    JSON.parse(jsonString)
    return false
  } catch {
    return true
  }
}

function isMissingParameterName(param: CustomParameter): boolean {
  return !param.name.trim()
}

export function ModelCustomParameters({
  initialValue,
  onSave
}: {
  initialValue: CustomParameter[] | undefined
  onSave: (parameters: CustomParameter[]) => Promise<unknown>
}) {
  const { t } = useTranslation()
  const fieldIdPrefix = useId()
  const [rows, setRows] = useState<CustomParameterDraft[]>(() => createInitialRows(initialValue))
  const nextRowIdRef = useRef(rows.length + 1)
  const [savedRows, setSavedRows] = useState(rows)
  const [saving, setSaving] = useState(false)
  const [invalidNameIds, setInvalidNameIds] = useState<ReadonlySet<number>>(() => new Set())
  const [saveValidationAttempted, setSaveValidationAttempted] = useState(false)

  const shownMissingNameRows: number[] = []
  const shownInvalidJsonRows: number[] = []
  rows.forEach((row, index) => {
    const rowNumber = index + 1
    if (invalidNameIds.has(row.id) && isMissingParameterName(row.param)) {
      shownMissingNameRows.push(rowNumber)
    }
    if (saveValidationAttempted && isInvalidJsonParameter(row.param)) {
      shownInvalidJsonRows.push(rowNumber)
    }
  })

  const save = async () => {
    const missingNameIds = new Set<number>()
    let hasInvalidJson = false
    for (const row of rows) {
      if (isMissingParameterName(row.param)) {
        missingNameIds.add(row.id)
      }
      if (isInvalidJsonParameter(row.param)) {
        hasInvalidJson = true
      }
    }
    if (missingNameIds.size > 0 || hasInvalidJson) {
      setInvalidNameIds(missingNameIds)
      setSaveValidationAttempted(true)
      return
    }

    const nextParameters = rows.map(({ param }) => ({ ...param, name: param.name.trim() }))
    setSaving(true)
    try {
      await onSave(nextParameters)
      const nextSavedRows = rows.map((row, index) => ({ id: row.id, param: nextParameters[index] }))
      setRows(nextSavedRows)
      setSavedRows(nextSavedRows)
      setInvalidNameIds(new Set())
      setSaveValidationAttempted(false)
    } catch {
      toast.error(t('common.error'))
    } finally {
      setSaving(false)
    }
  }

  const add = () => {
    const id = nextRowIdRef.current++
    setRows((current) => [...current, { id, param: { name: '', type: 'string', value: '' } }])
  }

  const remove = (rowId: number) => {
    const nextRows = rows.filter((row) => row.id !== rowId)
    let nextInvalidNameIds = invalidNameIds
    if (invalidNameIds.has(rowId)) {
      const updatedInvalidNameIds = new Set(invalidNameIds)
      updatedInvalidNameIds.delete(rowId)
      nextInvalidNameIds = updatedInvalidNameIds
      setInvalidNameIds(updatedInvalidNameIds)
    }
    setRows(nextRows)
    if (
      saveValidationAttempted &&
      nextInvalidNameIds.size === 0 &&
      !nextRows.some((row) => isInvalidJsonParameter(row.param))
    ) {
      setSaveValidationAttempted(false)
    }
  }

  const updateField = (rowId: number, patch: Partial<CustomParameter>) => {
    let updatedParam: CustomParameter | undefined
    const nextRows = rows.map((row) => {
      if (row.id !== rowId) return row
      updatedParam =
        patch.type && patch.type !== row.param.type
          ? ({
              name: row.param.name,
              type: patch.type,
              value: defaultValueForType(patch.type)
            } as CustomParameter)
          : ({ ...row.param, ...patch } as CustomParameter)
      return { id: row.id, param: updatedParam }
    })
    setRows(nextRows)

    let nextInvalidNameIds = invalidNameIds
    if (
      patch.name !== undefined &&
      updatedParam &&
      !isMissingParameterName(updatedParam) &&
      invalidNameIds.has(rowId)
    ) {
      const updatedInvalidNameIds = new Set(invalidNameIds)
      updatedInvalidNameIds.delete(rowId)
      nextInvalidNameIds = updatedInvalidNameIds
      setInvalidNameIds(updatedInvalidNameIds)
    }

    if (
      saveValidationAttempted &&
      nextInvalidNameIds.size === 0 &&
      !nextRows.some((row) => isInvalidJsonParameter(row.param))
    ) {
      setSaveValidationAttempted(false)
    }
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

      {rows.length > 0 ? (
        <div className="mt-2 space-y-2">
          {rows.map((row, index) => (
            <CustomParameterRow
              key={row.id}
              param={row.param}
              rowNumber={index + 1}
              rowErrorPrefix={`${fieldIdPrefix}-${row.id}`}
              nameInvalid={invalidNameIds.has(row.id) && isMissingParameterName(row.param)}
              onNameChange={(name) => updateField(row.id, { name })}
              onTypeChange={(type) => updateField(row.id, { type })}
              onValueChange={(nextValue) => updateField(row.id, { value: nextValue })}
              onDelete={() => remove(row.id)}
            />
          ))}
        </div>
      ) : null}
      {rows !== savedRows && (
        <div className="space-y-1.5">
          {(shownMissingNameRows.length > 0 || shownInvalidJsonRows.length > 0) && (
            <div role="alert" className={cn('space-y-1', drawerClasses.errorText)}>
              {shownMissingNameRows.length > 0 ? (
                <p>
                  {t('library.config.basic.custom_params_name_required_summary', {
                    rows: shownMissingNameRows.join(', ')
                  })}
                </p>
              ) : null}
              {shownInvalidJsonRows.length > 0 ? (
                <p>
                  {t('library.config.basic.custom_params_json_invalid_summary', {
                    rows: shownInvalidJsonRows.join(', ')
                  })}
                </p>
              ) : null}
            </div>
          )}
          <Button type="button" size="sm" disabled={saving} onClick={() => void save()}>
            {t('common.save')}
          </Button>
        </div>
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
  rowNumber,
  rowErrorPrefix,
  nameInvalid,
  onNameChange,
  onTypeChange,
  onValueChange,
  onDelete
}: {
  param: CustomParameter
  rowNumber: number
  rowErrorPrefix: string
  nameInvalid: boolean
  onNameChange: (name: string) => void
  onTypeChange: (type: CustomParameterType) => void
  onValueChange: (value: CustomParameter['value']) => void
  onDelete: () => void
}) {
  const { t } = useTranslation()
  const parameterValueLabel = param.name.trim()
    ? `${t('library.config.basic.custom_params_value')}: ${param.name.trim()}`
    : t('library.config.basic.custom_params_value')
  const nameErrorId = `${rowErrorPrefix}-name-error`
  const jsonErrorId = `${rowErrorPrefix}-json-error`
  const jsonString = getJsonValueString(param)
  const jsonInvalid = isInvalidJsonParameter(param)

  return (
    <div className="rounded-xs border border-border-subtle bg-accent/15 p-2">
      <div className="flex items-center gap-2">
        <Input
          aria-label={t('library.config.basic.custom_params_name')}
          aria-invalid={nameInvalid}
          aria-describedby={nameInvalid ? nameErrorId : undefined}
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
      {nameInvalid ? (
        <p id={nameErrorId} role="alert" className={cn('mt-1', drawerClasses.errorText)}>
          {t('library.config.basic.custom_params_name_required_row', { row: rowNumber })}
        </p>
      ) : null}
      {param.type === 'json' ? (
        <div className="mt-2">
          <Textarea.Input
            value={jsonString}
            onValueChange={onValueChange}
            aria-label={parameterValueLabel}
            aria-describedby={jsonInvalid ? jsonErrorId : undefined}
            rows={4}
            spellCheck={false}
            placeholder='{"key": "value"}'
            hasError={jsonInvalid}
          />
          {jsonInvalid ? (
            <p id={jsonErrorId} role="alert" className={cn('mt-1', drawerClasses.errorText)}>
              {t('library.config.basic.json_invalid')}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
