import { Square, X } from 'lucide-react'
import { Fragment, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  InfoTooltip,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Textarea,
  Tooltip
} from '@cherrystudio/ui'
import { formatDuration } from '@renderer/components/interpretation/formatDuration'
import { chosenTexts } from '@renderer/components/interpretation/transcript'
import type { CaptionSegment } from '@shared/ai/interpretation'
import type { MinutesPoint, MinutesPointEdit, MinutesSource, MinutesText } from '@shared/ai/interpretationMinutes'

import { ClickableIconTooltip } from '../../ClickableIconTooltip'
import { editedText, plainText, type SpeakerNames } from './minutesText'

/** More than these are behind a button, so that a summary stays readable. */
const SHOWN_SOURCES = 3

/** What a document needs to know about its session. */
export interface MinutesSession {
  readonly segments: ReadonlyMap<string, CaptionSegment>
  readonly speakers: readonly { readonly id: string; readonly name: string }[]
  readonly nameOf: SpeakerNames
  /** Leads to the original wording of a sentence. */
  readonly onShowSource: (segmentId: string) => void
}

/** One button for each sentence, with its time. */
export function SourceLinks({
  sources,
  session: { segments, onShowSource }
}: {
  readonly sources: readonly MinutesSource[]
  readonly session: MinutesSession
}) {
  const { t } = useTranslation()
  const [all, setAll] = useState(false)
  const found = sources.flatMap(({ segmentId }) => segments.get(segmentId) ?? [])
  const shown = all || found.length <= SHOWN_SOURCES + 1 ? found : found.slice(0, SHOWN_SOURCES)
  const className =
    'cursor-pointer rounded-md bg-accent px-1.5 align-[1px] text-xs leading-5 text-muted-foreground tabular-nums hover:text-foreground'
  return (
    <>
      {shown.map((segment) => {
        const time = formatDuration(segment.startMs)
        return (
          <Fragment key={segment.id}>
            {/* Spaces, so that a new line begins at its edge. */}{' '}
            <Tooltip content={<span className="block max-w-80">{chosenTexts(segment).join('\n')}</span>}>
              <button
                type="button"
                className={className}
                aria-label={t('interpretation.minutes.show_source', { time })}
                onClick={() => onShowSource(segment.id)}>
                {time}
              </button>
            </Tooltip>
          </Fragment>
        )
      })}
      {shown.length < found.length && (
        <>
          {' '}
          <button
            type="button"
            className={className}
            aria-label={t('interpretation.minutes.more_sources', { count: found.length - shown.length })}
            onClick={() => setAll(true)}>
            +{found.length - shown.length}
          </button>
        </>
      )}
    </>
  )
}

interface PointProps {
  readonly point: MinutesPoint
  readonly isTask: boolean
  readonly session: MinutesSession
  /** Of the minutes. */
  readonly language: string
  readonly editing: boolean
  /** Absent while nothing can be changed. */
  readonly onEdit?: (edit: MinutesPointEdit) => void
  /** In the language of the minutes. */
  readonly words: { readonly noOwner: string; readonly due: (date: string) => string }
}

export function MinutesPointView({ point, isTask, session, language, editing, onEdit, words }: PointProps) {
  const { t } = useTranslation()
  const { segments, nameOf } = session
  const text = plainText(point.text, nameOf)
  const changed = point.sources.some(({ segmentId, revision }) => segments.get(segmentId)?.revision !== revision)
  const hint = changed
    ? t('interpretation.minutes.check_changed')
    : point.unverified && t('interpretation.minutes.check_unverified')

  return (
    <li className="relative flex gap-2 [overflow-wrap:anywhere]">
      {isTask && <Square aria-hidden className="mt-1 size-4 shrink-0 text-muted-foreground" />}
      <div className="min-w-0 flex-1">
        {editing && onEdit ? (
          <div className="flex items-start gap-1">
            <Textarea.Input
              key={text}
              lang={language}
              defaultValue={text}
              rows={1}
              className="field-sizing-content min-h-0 flex-1 px-2 py-1 text-sm leading-6"
              aria-label={t('interpretation.minutes.point_text')}
              onBlur={({ target }) => {
                const written = target.value.trim()
                if (!written) target.value = text
                else if (written !== text) onEdit({ text: editedText(written, point.text, nameOf) })
              }}
            />
            <Button
              variant="ghost"
              size="icon-sm"
              className="text-muted-foreground hover:text-foreground"
              aria-label={`${t('interpretation.minutes.delete_point')}: ${text}`}
              title={t('interpretation.minutes.delete_point')}
              onClick={() => onEdit({ deleted: true })}>
              <X className="size-3.5" />
            </Button>
          </div>
        ) : (
          <span lang={language}>{text}</span>
        )}
        <SourceLinks sources={point.sources} session={session} />
        {hint && (
          <>
            {' '}
            <span className="text-xs whitespace-nowrap text-warning [&_button]:align-[-2px]">
              {t('interpretation.minutes.check')} <ClickableIconTooltip icon={InfoTooltip} content={hint} />
            </span>
          </>
        )}
        {isTask && (
          <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <Owner point={point} session={session} none={words.noOwner} language={language} onEdit={onEdit} />
            {editing && onEdit ? (
              <Input
                key={point.due}
                defaultValue={point.due}
                lang={language}
                className="h-7 w-40 px-2 text-xs"
                aria-label={t('interpretation.minutes.due_label')}
                placeholder={t('interpretation.minutes.due_placeholder')}
                onBlur={({ target }) => {
                  const due = target.value.trim() || null
                  if (due !== (point.due ?? null)) onEdit({ due })
                }}
              />
            ) : (
              point.due && <span lang={language}>{words.due(point.due)}</span>
            )}
          </div>
        )}
      </div>
    </li>
  )
}

interface OwnerProps extends Pick<PointProps, 'point' | 'session' | 'language' | 'onEdit'> {
  readonly none: string
}

/** Who does a task. People can choose a speaker or write a name. */
function Owner({ point: { owner }, session: { speakers, nameOf }, none, language, onEdit }: OwnerProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const name = owner && plainText(owner, nameOf)
  const label = name ?? <span lang={language}>{none}</span>
  if (!onEdit) return <span>{label}</span>

  const choose = (next: MinutesText | null) => {
    setOpen(false)
    if (next ? plainText(next, nameOf) !== name : owner) onEdit({ owner: next })
  }
  const choice = 'w-full justify-start font-normal'
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          className={owner ? 'h-6 px-2 text-xs font-normal' : 'h-6 border-dashed px-2 text-xs font-normal'}
          title={t('interpretation.minutes.change_owner')}>
          {label}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-56 space-y-1 p-2"
        aria-label={t('interpretation.minutes.change_owner')}>
        <Input
          defaultValue={name}
          className="h-8"
          aria-label={t('interpretation.minutes.owner_name')}
          placeholder={t('interpretation.minutes.owner_name')}
          onKeyDown={({ key, currentTarget, nativeEvent }) => {
            if (key !== 'Enter' || nativeEvent.isComposing) return
            const written = currentTarget.value.trim()
            choose(written ? [written] : null)
          }}
        />
        {speakers.map((speaker) => (
          <Button
            key={speaker.id}
            variant="ghost"
            size="sm"
            className={choice}
            onClick={() => choose([{ speakerId: speaker.id }])}>
            {speaker.name}
          </Button>
        ))}
        {owner && (
          <Button variant="ghost" size="sm" className={choice} onClick={() => choose(null)}>
            {t('interpretation.minutes.no_owner')}
          </Button>
        )}
      </PopoverContent>
    </Popover>
  )
}
