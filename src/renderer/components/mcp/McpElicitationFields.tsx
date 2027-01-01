import { Check } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Checkbox,
  ControlRow,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

export type ElicitationFormField = {
  type?: string
  title?: string
  description?: string
  default?: unknown
  enum?: string[]
  enumNames?: string[]
  oneOf?: { const: string; title?: string }[]
  anyOf?: { const: string; title?: string }[]
  items?: ElicitationFormField
  minimum?: number
  maximum?: number
  minLength?: number
  maxLength?: number
  format?: string
}

export type ElicitationRequestedSchema = {
  type: 'object'
  properties: Record<string, ElicitationFormField>
  required?: string[]
}

export type ElicitationParams = {
  mode?: string
  message?: string
  url?: string
  requestedSchema?: ElicitationRequestedSchema
}

const DIRECT_CHOICE_MAX_OPTIONS = 5

export function getElicitationChoices(field: ElicitationFormField) {
  return (
    field.oneOf ?? field.anyOf ?? field.enum?.map((value, index) => ({ const: value, title: field.enumNames?.[index] }))
  )
}

export function getInitialElicitationValues(schema?: ElicitationRequestedSchema): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(schema?.properties ?? {})
      .filter(([, field]) => field.default !== undefined)
      .map(([name, field]) => [name, field.default])
  )
}

export function hasMissingRequiredElicitationFields(
  schema: ElicitationRequestedSchema | undefined,
  values: Record<string, unknown>
): boolean {
  if (!schema?.required?.length) return false
  return schema.required.some((name) => {
    const field = schema.properties?.[name]
    const value = values[name]
    if (value === undefined || value === null) return true
    if (field?.type === 'array') return !Array.isArray(value) || value.length === 0
    if (typeof value === 'string') return value.trim().length === 0
    return false
  })
}

export interface McpElicitationFieldsProps {
  idPrefix: string
  schema?: ElicitationRequestedSchema
  headerMessage?: string
  values: Record<string, unknown>
  onValueChange: (name: string, value: unknown) => void
}

/**
 * Schema-driven elicitation form renderer using direct numbered choice cards for
 * short single-choice lists and clean Cherry UI primitives for larger or typed fields.
 */
export function McpElicitationFields({
  idPrefix,
  schema,
  headerMessage,
  values,
  onValueChange
}: McpElicitationFieldsProps) {
  const { t } = useTranslation()
  const entries = Object.entries(schema?.properties ?? {})
  const singleField = entries.length === 1
  const normalizedHeader = headerMessage?.trim().toLowerCase() ?? ''

  return (
    <>
      {entries.map(([name, field]) => {
        const id = `${idPrefix}-${name}`
        const options = getElicitationChoices(field)
        const multiOptions = field.items && getElicitationChoices(field.items)
        const required = schema?.required?.includes(name)
        const isDirectChoiceList = Boolean(
          options && options.length >= 2 && options.length <= DIRECT_CHOICE_MAX_OPTIONS
        )
        const showLabel = !(singleField && normalizedHeader.length > 0 && isDirectChoiceList)
        const showDescription =
          Boolean(field.description) && field.description?.trim().toLowerCase() !== normalizedHeader

        return (
          <div key={name} className="space-y-2">
            {field.type === 'boolean' ? (
              <ControlRow
                className="font-medium select-none"
                control={
                  <Checkbox
                    id={id}
                    checked={values[name] === undefined ? 'indeterminate' : values[name] === true}
                    onCheckedChange={(checked) => onValueChange(name, checked === true)}
                  />
                }>
                {field.title ?? name}
                {required ? ' *' : ''}
              </ControlRow>
            ) : (
              showLabel && (
                <Label htmlFor={id}>
                  {field.title ?? name}
                  {required ? ' *' : ''}
                </Label>
              )
            )}

            {showDescription && <p className="text-xs text-muted-foreground">{field.description}</p>}

            {field.type === 'boolean' ? null : isDirectChoiceList && options ? (
              <div role="radiogroup" aria-label={field.title ?? name} className="flex flex-col gap-1.5">
                {options.map((option, index) => {
                  const selected = values[name] === option.const
                  return (
                    <button
                      key={option.const}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      onClick={() => onValueChange(name, option.const)}
                      className={cn(
                        'group flex w-full items-center gap-3 rounded-[12px] border px-3 py-2.5 text-left transition-colors',
                        selected
                          ? 'border-border-selected bg-muted'
                          : 'border-border-subtle bg-transparent hover:bg-muted/60'
                      )}>
                      <span
                        className={cn(
                          'flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold transition-colors',
                          selected
                            ? 'bg-foreground text-background'
                            : 'bg-muted text-muted-foreground group-hover:bg-foreground group-hover:text-background'
                        )}>
                        {index + 1}
                      </span>
                      <span className="min-w-0 flex-1 text-sm font-medium text-foreground">
                        {option.title ?? option.const}
                      </span>
                      {selected && <Check aria-hidden="true" className="size-4 shrink-0 text-foreground" />}
                    </button>
                  )
                })}
              </div>
            ) : options ? (
              <Select
                value={
                  values[name] === undefined ? '' : String(options.findIndex((option) => option.const === values[name]))
                }
                onValueChange={(value) => onValueChange(name, options[Number(value)]?.const)}>
                <SelectTrigger id={id} className="w-full">
                  <SelectValue placeholder={t('common.select')} />
                </SelectTrigger>
                <SelectContent>
                  {options.map((option, index) => (
                    <SelectItem key={option.const} value={String(index)}>
                      {option.title ?? option.const}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : field.type === 'array' && multiOptions ? (
              <div className="space-y-1.5">
                {multiOptions.map((option) => {
                  const selected = Array.isArray(values[name]) ? (values[name] as string[]) : []
                  return (
                    <ControlRow
                      key={option.const}
                      className="font-medium select-none"
                      control={
                        <Checkbox
                          checked={selected.includes(option.const)}
                          onCheckedChange={(checked) =>
                            onValueChange(
                              name,
                              checked ? [...selected, option.const] : selected.filter((item) => item !== option.const)
                            )
                          }
                        />
                      }>
                      {option.title ?? option.const}
                    </ControlRow>
                  )
                })}
              </div>
            ) : (
              <Input
                id={id}
                required={required}
                value={values[name] === undefined ? '' : String(values[name])}
                type={
                  field.type === 'number' || field.type === 'integer'
                    ? 'number'
                    : field.format === 'email'
                      ? 'email'
                      : 'text'
                }
                min={field.minimum}
                max={field.maximum}
                step={field.type === 'integer' ? 1 : 'any'}
                minLength={field.minLength}
                maxLength={field.maxLength}
                onChange={(event) =>
                  onValueChange(
                    name,
                    field.type === 'number' || field.type === 'integer'
                      ? event.target.value === ''
                        ? undefined
                        : event.target.valueAsNumber
                      : event.target.value
                  )
                }
              />
            )}

            {!required && values[name] !== undefined && (
              <Button type="button" variant="ghost" size="sm" onClick={() => onValueChange(name, undefined)}>
                {t('common.clear')}
              </Button>
            )}
          </div>
        )
      })}
    </>
  )
}
