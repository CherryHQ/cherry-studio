import { Plus } from 'lucide-react'
import { type FormEvent, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Input,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@cherrystudio/ui'
import type { useRedactionSettings } from '@renderer/hooks/useRedactionSettings'
import { toast } from '@renderer/services/toast'
import { type RedactionCategory, validateCustomRulePattern } from '@shared/data/types/redaction'

import { settingsSelectContentClassName } from '../../settingsStyles'

const categories = {
  custom: 'settings.redaction.categories.custom',
  password: 'settings.redaction.categories.password',
  api_key: 'settings.redaction.categories.api_key',
  account: 'settings.redaction.categories.account',
  person: 'settings.redaction.categories.person'
} as const satisfies Partial<Record<RedactionCategory, string>>

const patternErrors: Record<string, string> = {
  empty: 'settings.redaction.custom_rules.error.empty',
  too_long: 'settings.redaction.custom_rules.error.too_long',
  invalid_regex: 'settings.redaction.custom_rules.error.invalid_regex'
}

interface EntryProps {
  kind: 'rule' | 'whitelist'
  controller: ReturnType<typeof useRedactionSettings>
}

export function RedactionEntryDialog({ kind, controller }: EntryProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const isRule = kind === 'rule'
  const action = isRule ? t('settings.redaction.custom_rules.add') : t('settings.redaction.whitelist.add')

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" size="sm" variant="outline" className="h-8">
          <Plus />
          {action}
        </Button>
      </DialogTrigger>
      <DialogContent size="compact" motion="fade-scale" closeLabel={t('common.close')}>
        <DialogHeader>
          <DialogTitle>{action}</DialogTitle>
          <DialogDescription>
            {isRule ? t('settings.redaction.custom_rules.desc') : t('settings.redaction.whitelist.desc')}
          </DialogDescription>
        </DialogHeader>
        <EntryForm kind={kind} controller={controller} onSaved={() => setOpen(false)} />
      </DialogContent>
    </Dialog>
  )
}

function EntryForm({ kind, controller, onSaved }: EntryProps & { onSaved: () => void }) {
  const { t } = useTranslation()
  const [name, setName] = useState('')
  const [value, setValue] = useState('')
  const [note, setNote] = useState('')
  const [category, setCategory] = useState<keyof typeof categories>('custom')
  const [isRegex, setRegex] = useState(false)
  const [saving, setSaving] = useState(false)
  const inputId = useId()
  const isRule = kind === 'rule'
  const patternError = isRule && value ? validateCustomRulePattern(value.trim(), isRegex) : null
  const duplicate = !isRule && controller.settings.whitelist.some((item) => item.value === value.trim())
  const error = patternError
    ? t(patternErrors[patternError])
    : duplicate
      ? t('settings.redaction.whitelist.exists')
      : null
  const valid = !!value.trim() && (!isRule || !!name.trim()) && !error
  const valueLabel = isRule
    ? t('settings.redaction.custom_rules.pattern_placeholder')
    : t('settings.redaction.whitelist.value_placeholder')

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!valid || saving) return
    setSaving(true)
    try {
      if (isRule) {
        await controller.addCustomRule({ name: name.trim(), pattern: value.trim(), category, isRegex, enabled: true })
        toast.success(t('settings.redaction.custom_rules.added'))
      } else {
        await controller.addWhitelistItem(value, note)
        toast.success(t('settings.redaction.whitelist.added'))
      }
      onSaved()
    } catch {
      toast.error(t('common.save_failed'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <form onSubmit={save} className="flex flex-col gap-4 text-[13px]">
      {isRule && (
        <div className="grid grid-cols-5 gap-3">
          <label className="col-span-3 flex min-w-0 flex-col gap-1.5">
            {t('settings.redaction.custom_rules.name_placeholder')}
            <Input className="h-8" value={name} maxLength={80} onChange={(event) => setName(event.target.value)} />
          </label>
          <div className="col-span-2 flex min-w-0 flex-col gap-1.5">
            <span>{t('settings.redaction.custom_rules.category')}</span>
            <Select value={category} onValueChange={(next) => setCategory(next as keyof typeof categories)}>
              <SelectTrigger className="h-8 w-full" aria-label={t('settings.redaction.custom_rules.category')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent className={settingsSelectContentClassName}>
                {Object.entries(categories).map(([key, label]) => (
                  <SelectItem key={key} value={key}>
                    {t(label)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      )}
      <div className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label htmlFor={inputId}>{valueLabel}</label>
          {isRule && (
            <SegmentedControl
              size="sm"
              aria-label={valueLabel}
              value={isRegex ? 'regex' : 'literal'}
              options={[
                { value: 'literal', label: t('settings.redaction.custom_rules.literal') },
                { value: 'regex', label: t('settings.redaction.custom_rules.regex') }
              ]}
              onValueChange={(mode) => setRegex(mode === 'regex')}
            />
          )}
        </div>
        <Input
          id={inputId}
          className="h-8 font-mono"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          aria-invalid={!!error}
          aria-describedby={error ? inputId + '-error' : undefined}
          autoComplete="off"
          spellCheck={false}
          maxLength={isRule ? undefined : 256}
        />
        {error && (
          <p id={inputId + '-error'} className="text-xs text-error-subtle-foreground" role="alert">
            {error}
          </p>
        )}
      </div>
      {!isRule && (
        <label className="flex flex-col gap-1.5">
          {t('settings.redaction.whitelist.note_placeholder')}
          <Input className="h-8" value={note} maxLength={120} onChange={(event) => setNote(event.target.value)} />
        </label>
      )}
      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline" disabled={saving}>
            {t('common.cancel')}
          </Button>
        </DialogClose>
        <Button type="submit" loading={saving} disabled={!valid}>
          {t('common.add')}
        </Button>
      </DialogFooter>
    </form>
  )
}
