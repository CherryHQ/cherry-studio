import { ArrowLeftRight } from 'lucide-react'
import { type FC, useId } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  HelpTooltip,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  Tooltip
} from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

import {
  canReverse,
  chooseLanguage,
  directionsOf,
  type LanguagePair,
  type LanguageSide,
  languagesOn,
  reversed
} from './languagePair'
import { STILL, TOOLTIP_DELAY_MS } from './toolbarStyle'
import type { CaptionLanguages } from './useCaptionLanguages'

interface CaptionLanguagePanelProps {
  readonly languages: CaptionLanguages
  /** The last choice is still being applied. */
  readonly busy: boolean
  readonly onDirections: (directions: ReturnType<typeof directionsOf>) => void
}

export const CaptionLanguagePanel: FC<CaptionLanguagePanelProps> = ({ languages, busy, onDirections }) => {
  const { t } = useTranslation()
  const { supported, pair } = languages
  const bothWaysId = useId()
  const reversible = canReverse(supported, pair)
  const change = (next: LanguagePair) => {
    if (!busy) onDirections(directionsOf(next))
  }
  const swapLabel = t('common.swap')

  const field = (side: LanguageSide, label: string) => (
    <LanguageField
      label={label}
      value={pair[side]}
      options={languagesOn(side, supported, pair)}
      nameOf={languages.nameOf}
      busy={busy}
      onChange={(language) => change(chooseLanguage(supported, pair, side, language))}
    />
  )

  return (
    <div className="space-y-4 text-xs">
      <div className="flex items-end gap-1">
        {field(
          'source',
          pair.bothWays ? t('interpretation.caption.language.one') : t('interpretation.caption.language.source')
        )}
        {pair.bothWays ? (
          // Nothing to swap: either language may be spoken.
          <span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center text-muted-foreground">
            <ArrowLeftRight className="size-4" />
          </span>
        ) : (
          <Tooltip content={swapLabel} delay={TOOLTIP_DELAY_MS} asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              className="size-8 shrink-0"
              aria-label={swapLabel}
              // Stays focusable while the change is applied, so that the keyboard does not lose its place.
              aria-disabled={busy || undefined}
              disabled={!reversible}
              onClick={() => change(reversed(pair))}>
              <ArrowLeftRight />
            </Button>
          </Tooltip>
        )}
        {field(
          'target',
          pair.bothWays ? t('interpretation.caption.language.other') : t('interpretation.caption.language.target')
        )}
      </div>
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5">
          <span id={bothWaysId}>{t('interpretation.caption.language.both_ways')}</span>
          <HelpTooltip
            content={t('interpretation.caption.language.both_ways_help')}
            ariaLabel={t('interpretation.caption.language.both_ways_help')}
          />
        </span>
        <Switch
          size="sm"
          aria-labelledby={bothWaysId}
          aria-disabled={busy || undefined}
          checked={pair.bothWays}
          disabled={!pair.bothWays && !reversible}
          onCheckedChange={(bothWays) => change({ ...pair, bothWays })}
        />
      </div>
    </div>
  )
}

interface LanguageFieldProps {
  readonly label: string
  readonly value: string
  readonly options: readonly string[]
  readonly nameOf: (language: string) => string
  readonly busy: boolean
  readonly onChange: (language: string) => void
}

const LanguageField: FC<LanguageFieldProps> = ({ label, value, options, nameOf, busy, onChange }) => {
  const labelId = useId()
  return (
    <div className="min-w-0 flex-1">
      <p id={labelId} className="mb-1 truncate text-muted-foreground">
        {label}
      </p>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger size="sm" className="w-full" aria-labelledby={labelId}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent className={cn('max-h-52', STILL)}>
          {options.map((option) => (
            <SelectItem key={option} value={option} disabled={busy}>
              {nameOf(option)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}
