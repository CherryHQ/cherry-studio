import { ArrowUp } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@cherrystudio/ui'
import {
  MINUTES_CHANGES_MAX,
  MINUTES_REQUEST_MAX_LENGTH,
  MINUTES_SECTIONS,
  type MinutesOptions
} from '@shared/ai/interpretationMinutes'

import { wordsFor } from './useMinutesLanguage'

interface Props {
  /** What the minutes were asked for. */
  readonly options: MinutesOptions
  /** Of the minutes. */
  readonly language: string
  readonly disabled: boolean
  /** Why it is. */
  readonly problem?: ReactNode
  /** True once the change is on its way. */
  readonly onChange: (options: MinutesOptions) => Promise<boolean>
}

/** Without the country, but with the script of Chinese. */
function languageName(inLanguage: string, tag: string): string {
  const { language, script } = new Intl.Locale(tag).maximize()
  return (
    new Intl.DisplayNames(inLanguage, { type: 'language' }).of(language === 'zh' ? `zh-${script}` : language) ?? tag
  )
}

/** Asks for other minutes in the person's own words, or with one of the usual wishes. */
export function ChangeMinutes({ options, language, disabled, problem, onChange }: Props) {
  const { t, i18n } = useTranslation()
  const [text, setText] = useState('')
  const written = wordsFor(language)
  const own = wordsFor(i18n.language)
  const other = written !== own ? own : written === 'en-US' ? 'zh-CN' : 'en-US'
  const withWish = (wish: string): MinutesOptions => ({
    ...options,
    changes: [...(options.changes ?? []), wish].slice(-MINUTES_CHANGES_MAX)
  })
  const shorter = t('interpretation.minutes.change.shorter')
  const onlyTasks = MINUTES_SECTIONS.filter((section) => section !== 'tasks')
  const usual = [
    { label: shorter, options: withWish(shorter) },
    { label: t('interpretation.minutes.change.only_tasks'), options: { ...options, without: onlyTasks } },
    {
      label: t('interpretation.minutes.change.language', { language: languageName(i18n.language, other) }),
      options: { ...options, language: other }
    }
  ]
  const send = async () => {
    const wish = text.trim()
    if (wish && (await onChange(withWish(wish)))) setText('')
  }

  return (
    <div className="space-y-2 border-t border-border-subtle px-4 py-3">
      {problem}
      <div className="flex flex-wrap gap-1.5">
        {usual.map(({ label, options: next }) => (
          <Button
            key={label}
            variant="outline"
            size="sm"
            className="h-6 rounded-full px-2.5 text-xs font-normal"
            disabled={disabled}
            onClick={() => void onChange(next)}>
            {label}
          </Button>
        ))}
      </div>
      <InputGroup>
        <InputGroupInput
          value={text}
          maxLength={MINUTES_REQUEST_MAX_LENGTH}
          aria-label={t('interpretation.minutes.change.label')}
          placeholder={t('interpretation.minutes.change.placeholder')}
          onChange={({ target }) => setText(target.value)}
          onKeyDown={({ key, nativeEvent }) => {
            if (key === 'Enter' && !nativeEvent.isComposing && !disabled) void send()
          }}
        />
        <InputGroupAddon align="inline-end">
          <InputGroupButton
            size="icon-xs"
            variant="default"
            disabled={disabled || !text.trim()}
            aria-label={t('interpretation.minutes.change.send')}
            title={t('interpretation.minutes.change.send')}
            onClick={() => void send()}>
            <ArrowUp aria-hidden />
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
    </div>
  )
}
