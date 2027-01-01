import { ArrowLeft, Trash2 } from 'lucide-react'
import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import type { InterpretationTranscriptHead, InterpretationTranscriptItem } from '@shared/ai/interpretation'

import { SettingPanel } from './Setting'
import { TranscriptView } from './TranscriptView'
import { askToDelete, useKeptTranscript, useTranscriptLabels } from './useKeptTranscripts'

interface ListProps {
  readonly items: readonly InterpretationTranscriptItem[]
  readonly empty: string
  /** The one that was open until now: the keyboard continues there. */
  readonly lastOpened?: string
  readonly onOpen: (sessionId: string) => void
  readonly onDeleted: () => void
}

/** Every kept transcript, latest first. */
export function KeptTranscripts({ items, empty, lastOpened, onOpen, onDeleted }: ListProps) {
  const { t } = useTranslation()
  const { titleOf, detailsOf, sentences } = useTranscriptLabels()
  const returned = useRef<HTMLButtonElement>(null)
  useEffect(() => returned.current?.focus(), [])

  const remove = async (title: string, action: () => Promise<void>) => {
    if (await askToDelete(t, title, action)) onDeleted()
  }

  return (
    <SettingPanel
      title={t('interpretation.settings.transcript.kept_title')}
      action={
        items.length > 0 && (
          <Button
            variant="ghost"
            size="sm"
            className="text-muted-foreground hover:text-foreground"
            onClick={() =>
              void remove(t('interpretation.settings.transcript.delete_all_title'), () =>
                ipcApi.request('ai.interpretation.transcript.delete_all')
              )
            }>
            {t('interpretation.settings.transcript.delete_all')}
          </Button>
        )
      }>
      {items.length === 0 && <p className="py-6 text-center text-sm text-muted-foreground">{empty}</p>}
      <ul className="-mx-2 empty:hidden">
        {items.map((item) => {
          const { sessionId } = item
          const unreadable = 'unreadable' in item
          const title = unreadable ? t('interpretation.settings.transcript.unreadable_title') : titleOf(item)
          const label = (
            <>
              <span className="block truncate text-sm">{title}</span>
              <span className="block text-xs text-muted-foreground tabular-nums">
                {unreadable
                  ? t('interpretation.settings.transcript.unreadable')
                  : [...detailsOf(item), sentences(item.segmentCount)].join(' · ')}
              </span>
            </>
          )
          return (
            <li key={sessionId} className="flex items-center gap-1 rounded-lg pr-1 hover:bg-accent">
              {unreadable ? (
                <div className="min-w-0 flex-1 px-2 py-1.5">{label}</div>
              ) : (
                <button
                  ref={sessionId === lastOpened ? returned : undefined}
                  type="button"
                  className="min-w-0 flex-1 cursor-pointer rounded-lg px-2 py-1.5 text-left"
                  onClick={() => onOpen(sessionId)}>
                  {label}
                </button>
              )}
              <Button
                variant="ghost"
                size="icon-sm"
                className="text-muted-foreground hover:text-foreground"
                aria-label={`${t('common.delete')}: ${title}`}
                title={t('common.delete')}
                onClick={() =>
                  void remove(t('interpretation.settings.transcript.delete_title'), () =>
                    ipcApi.request('ai.interpretation.transcript.delete', { sessionId })
                  )
                }>
                <Trash2 className="size-3.5" />
              </Button>
            </li>
          )
        })}
      </ul>
    </SettingPanel>
  )
}

interface OpenProps {
  readonly head: InterpretationTranscriptHead
  readonly onClose: () => void
  readonly onDeleted: () => void
}

/** One transcript from the list, in place of the list. */
export function KeptTranscript({ head, onClose, onDeleted }: OpenProps) {
  const { t } = useTranslation()
  const { titleOf, detailsOf } = useTranscriptLabels()
  const { transcript, failed } = useKeptTranscript(head)
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => heading.current?.focus(), [])

  return (
    <TranscriptView
      headingRef={heading}
      back={
        <Button
          variant="ghost"
          size="icon-sm"
          className="-ml-1 text-muted-foreground hover:text-foreground"
          aria-label={t('common.back')}
          title={t('common.back')}
          onClick={onClose}>
          <ArrowLeft className="size-4" />
        </Button>
      }
      title={titleOf(head)}
      details={detailsOf(head)}
      sessionId={head.sessionId}
      startedAt={head.startedAt}
      durationMs={head.durationMs}
      recognizedHere={head.engine.kind === 'local'}
      text={transcript}
      empty={failed ? t('interpretation.settings.transcript.unreadable') : undefined}
      onDeleted={onDeleted}
    />
  )
}
