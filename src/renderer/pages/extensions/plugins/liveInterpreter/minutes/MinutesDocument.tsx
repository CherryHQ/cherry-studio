import type { TFunction } from 'i18next'
import { TriangleAlert } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, InfoTooltip } from '@cherrystudio/ui'
import { chosenTexts } from '@renderer/components/interpretation/transcript'
import type { InterpretationMinutes, MinutesPointEdit, MinutesVersion } from '@shared/ai/interpretationMinutes'

import { ClickableIconTooltip } from '../../ClickableIconTooltip'
import { writtenBy } from './MinutesChoices'
import { MinutesPointView, type MinutesSession, SourceLinks } from './MinutesPoint'
import { byTopic, plainText, sectionLabel, TEMPLATE_LABELS } from './minutesText'
import { useMinutesLanguage } from './useMinutesLanguage'

/** Of the sentences that dropped points referred to. */
const SHOWN_SENTENCES = 3

interface Props {
  readonly minutes: InterpretationMinutes
  /** Who wrote them. Absent for minutes that are not finished. */
  readonly version?: MinutesVersion
  readonly session: MinutesSession
  /** What is missing, in the order in which it matters. */
  readonly warnings: readonly string[]
  readonly editing?: boolean
  /** Absent while nothing can be changed. */
  readonly onEdit?: (pointId: string, edit: MinutesPointEdit) => void
}

/** Minutes as people read and change them. Each statement leads to what was said. */
export function MinutesDocument({ minutes, version, session, warnings, editing = false, onEdit }: Props) {
  const { t } = useTranslation()
  const words = useMinutesLanguage(minutes.language)
  if (!words) return null
  const { language, template, title, sections, dropped } = minutes
  const { nameOf } = session
  const pointWords = {
    noOwner: words('interpretation.minutes.no_owner'),
    due: (date: string) => words('interpretation.minutes.due', { date })
  }

  return (
    <article className="space-y-4 px-4 py-3 text-sm leading-6">
      <header className="space-y-1">
        <h3 className="flex items-start gap-1.5 text-base leading-6 font-medium">
          <span lang={language}>{title ? plainText(title, nameOf) : t('interpretation.minutes.untitled')}</span>
          {version && (
            <span className="flex h-6 items-center">
              <ClickableIconTooltip icon={InfoTooltip} content={aboutVersion(t, version)} />
            </span>
          )}
        </h3>
        {warnings.map((warning) => (
          <Warning key={warning}>{warning}</Warning>
        ))}
        {version?.options.changes?.length ? (
          <p className="text-xs leading-5 text-muted-foreground">
            {t('interpretation.minutes.changed_as', { request: version.options.changes.join(' · ') })}
          </p>
        ) : null}
      </header>
      {sections.map(({ section, points }) => (
        <section key={section} aria-label={sectionLabel(words, template, section)} className="space-y-1">
          <h4 lang={language} className="text-xs leading-5 font-medium text-muted-foreground">
            {sectionLabel(words, template, section)}
          </h4>
          {points.length === 0 && (
            <p lang={language} className="text-foreground-tertiary">
              {words('interpretation.minutes.none')}
            </p>
          )}
          {byTopic(points, nameOf).map(({ topic, points: grouped }) => (
            <div key={topic}>
              {topic && (
                <h5 lang={language} className="font-medium">
                  {topic}
                </h5>
              )}
              <ul className={section === 'tasks' ? 'space-y-2' : 'space-y-1'}>
                {grouped.map((point) => (
                  <MinutesPointView
                    key={point.id}
                    point={point}
                    isTask={section === 'tasks'}
                    session={session}
                    language={language}
                    editing={editing}
                    onEdit={onEdit && ((edit) => onEdit(point.id, edit))}
                    words={pointWords}
                  />
                ))}
              </ul>
            </div>
          ))}
        </section>
      ))}
      {dropped.length > 0 && <Dropped dropped={dropped} session={session} />}
    </article>
  )
}

export function Warning({ children }: { readonly children: ReactNode }) {
  return (
    <p className="flex items-start gap-1.5 text-xs leading-5">
      <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
      <span className="min-w-0">{children}</span>
    </p>
  )
}

/** Who wrote them, where the text went, and how they were asked for. */
const aboutVersion = (t: TFunction, { writer, options }: MinutesVersion): string =>
  [
    writtenBy(t, writer),
    t('interpretation.minutes.written_as', { template: t(TEMPLATE_LABELS[options.template]) }),
    t('interpretation.minutes.sources_hint')
  ].join(' ')

/** Nothing is left out in silence: the sentences show whether something important is missing. */
function Dropped({ dropped, session }: { readonly session: MinutesSession } & Pick<InterpretationMinutes, 'dropped'>) {
  const { t } = useTranslation()
  const [all, setAll] = useState(false)
  const ids = new Set(dropped.flatMap(({ sources }) => sources.map(({ segmentId }) => segmentId)))
  const sentences = [...ids].flatMap((id) => session.segments.get(id) ?? []).sort((a, b) => a.startMs - b.startMs)
  const shown = all ? sentences : sentences.slice(0, SHOWN_SENTENCES)
  const title = t('interpretation.minutes.dropped', { count: dropped.length })

  return (
    <section aria-label={title} className="space-y-1 rounded-lg bg-accent/50 px-3 py-2 text-xs leading-5">
      <h4 className="flex items-center gap-1.5 font-medium">
        {title}
        <ClickableIconTooltip icon={InfoTooltip} content={t('interpretation.minutes.dropped_hint')} />
      </h4>
      {sentences.length === 0 ? (
        <p className="text-muted-foreground">{t('interpretation.minutes.dropped_without_sentence')}</p>
      ) : (
        <ul className="space-y-1">
          {shown.map((segment) => (
            <li key={segment.id} className="[overflow-wrap:anywhere]">
              <span lang={segment.source.lang}>{chosenTexts(segment, 'original')[0] ?? chosenTexts(segment)[0]}</span>
              <SourceLinks sources={[{ segmentId: segment.id, revision: segment.revision }]} session={session} />
            </li>
          ))}
        </ul>
      )}
      {shown.length < sentences.length && (
        <Button variant="link" size="sm" className="h-auto p-0 text-xs underline" onClick={() => setAll(true)}>
          {t('interpretation.minutes.show_all', { count: sentences.length })}
        </Button>
      )}
    </section>
  )
}
