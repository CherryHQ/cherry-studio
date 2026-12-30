import type { DeclarativeOptionsSchema } from '@cherrystudio/protocol/ui/menu'
import { Input, Select, SelectTrigger, SelectContent, SelectItem, SelectValue, Switch } from '@cherrystudio/ui'
import { usePluginNamespaceTranslation } from '@renderer/services/plugins/uiPluginRegistry'
import type { AgentWorkspaceProvisionerOptionsProps } from '@renderer/utils/agentPluginSlots'

export function DeclarativeOptionsRenderer({
  schema,
  pluginId,
  value,
  onChange,
  disabled
}: Pick<AgentWorkspaceProvisionerOptionsProps, 'value' | 'onChange' | 'disabled'> & {
  pluginId: string
  schema: DeclarativeOptionsSchema
}) {
  const { t } = usePluginNamespaceTranslation(pluginId)
  const values = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  return (
    <div className="flex flex-col gap-2">
      {schema.fields.map((field) => {
        const current = values[field.key]
        const setValue = (next: string | boolean) => onChange({ ...values, [field.key]: next })
        const label = t(field.label)
        const text = typeof current === 'string' ? current : ''
        return (
          <label key={field.key} className="flex items-center gap-2 text-sm">
            {label}
            {field.type === 'boolean' ? (
              <Switch aria-label={label} checked={current === true} onCheckedChange={setValue} disabled={disabled} />
            ) : field.type === 'select' ? (
              <Select disabled={disabled} value={text} onValueChange={setValue} required={field.required}>
                <SelectTrigger aria-label={label}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {field.options?.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {t(option.label)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <Input
                disabled={disabled}
                required={field.required}
                value={text}
                onChange={(event) => setValue(event.target.value)}
              />
            )}
          </label>
        )
      })}
    </div>
  )
}
