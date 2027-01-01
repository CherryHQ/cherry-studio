import { Check, Pencil, RefreshCw, Trash2, Undo2 } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Dialog, DialogContent, DialogHeader, DialogTitle } from '@cherrystudio/ui'
import type { ListedSpeaker } from '@renderer/components/interpretation/captionSpeakers'
import ConfirmActionPopup from '@renderer/components/popups/ConfirmActionPopup'
import { ipcApi } from '@renderer/ipc'
import { popup } from '@renderer/services/popup'
import type { InterpretationGap } from '@shared/ai/interpretation'
import type { KeptMinutes, MinutesOptions } from '@shared/ai/interpretationMinutes'

import { ChangeMinutes } from './ChangeMinutes'
import { PassOnMinutes } from './MinutesActions'
import { ReceiverLine, useMinutesOptions, writeLabel } from './MinutesChoices'
import { MinutesDocument, Warning } from './MinutesDocument'
import { MinutesForm } from './MinutesForm'
import type { MinutesSession } from './MinutesPoint'
import { minutesMarkdown, speakerNames } from './minutesText'
import { gapWarning, minutesWarnings } from './minutesWarnings'
import type { ReceiverAnswer } from './useMinutes'
import { useMinutesLanguage } from './useMinutesLanguage'
import type { MinutesRequests } from './useMinutesRequests'

interface Props {
  readonly kept: KeptMinutes
  readonly session: MinutesSession
  readonly sessionId: string
  readonly startedAt: number
  readonly durationMs: number
  readonly recognizedHere: boolean
  readonly gaps: readonly InterpretationGap[]
  readonly speakers: ReadonlyMap<string, ListedSpeaker>
  readonly answer?: ReceiverAnswer
  readonly requests: MinutesRequests
  /** Between the buttons and the minutes. */
  readonly notice?: ReactNode
}

/** Minutes that are written, and everything that people do with them. */
export function KeptMinutesView({
  kept: { current, previous, stored },
  session,
  sessionId,
  startedAt,
  durationMs,
  recognizedHere,
  gaps,
  speakers,
  answer,
  requests,
  notice
}: Props) {
  const { t } = useTranslation()
  const { minutes, writtenAt, edited } = current
  const words = useMinutesLanguage(minutes.language)
  const [options] = useMinutesOptions()
  const [rewriting, setRewriting] = useState(false)
  // Belongs to one version: others have other points.
  const [editedVersion, setEditedVersion] = useState<number>()
  const editing = editedVersion === writtenAt
  const receiver = answer?.receiver
  const lost = edited && t('interpretation.minutes.rewrite_edited')

  /** The usual wishes name no service, so the question does. */
  const change = async (next: MinutesOptions) => {
    if (!receiver) return false
    if (lost || !receiver.confirmed) {
      const agreed = await popup.confirm({
        title: t('interpretation.minutes.rewrite_question'),
        content: [!receiver.confirmed && t('interpretation.minutes.goes_to', { service: receiver.serviceName }), lost]
          .filter(Boolean)
          .join(' '),
        okText: writeLabel(t, receiver)
      })
      if (!agreed) return false
    }
    return requests.start(next, true)
  }

  const remove = () =>
    ConfirmActionPopup.show({
      title: t('interpretation.minutes.delete_title'),
      content: t('interpretation.minutes.delete_description'),
      okText: t('common.delete'),
      danger: true,
      action: () => ipcApi.request('ai.interpretation.minutes.delete', { sessionId })
    })

  return (
    <>
      <div className="flex flex-wrap items-center gap-2 border-t border-border-subtle px-4 py-2">
        <Button variant="outline" size="sm" onClick={() => setEditedVersion(editing ? undefined : writtenAt)}>
          {editing ? <Check aria-hidden className="size-3.5" /> : <Pencil aria-hidden className="size-3.5" />}
          {editing ? t('interpretation.minutes.edited') : t('common.edit')}
        </Button>
        {!editing && (
          <>
            <Button variant="outline" size="sm" onClick={() => setRewriting(true)}>
              <RefreshCw aria-hidden className="size-3.5" />
              {t('interpretation.minutes.rewrite')}
            </Button>
            {previous && (
              <Button variant="outline" size="sm" onClick={() => void requests.restorePrevious()}>
                <Undo2 aria-hidden className="size-3.5" />
                {previous.writtenAt > writtenAt
                  ? t('interpretation.minutes.restore_newer')
                  : t('interpretation.minutes.restore_previous')}
              </Button>
            )}
            <div className="ml-auto flex items-center gap-2">
              {words && (
                <PassOnMinutes
                  startedAt={startedAt}
                  write={() =>
                    minutesMarkdown({
                      version: current,
                      startedAt,
                      durationMs,
                      gaps: gapWarning(words, gaps),
                      nameOf: speakerNames(words, speakers),
                      timeOf: (segmentId) => session.segments.get(segmentId)?.startMs,
                      t: words
                    })
                  }
                />
              )}
              <Button
                variant="ghost"
                size="icon-sm"
                className="text-muted-foreground hover:text-foreground"
                aria-label={t('interpretation.minutes.delete')}
                title={t('interpretation.minutes.delete')}
                onClick={() => void remove()}>
                <Trash2 className="size-3.5" />
              </Button>
            </div>
          </>
        )}
      </div>
      {notice}
      <MinutesDocument
        minutes={minutes}
        version={current}
        session={session}
        warnings={[...minutesWarnings(t, minutes, gaps), ...(stored ? [] : [t('interpretation.minutes.not_stored')])]}
        editing={editing}
        onEdit={(pointId, edit) => void requests.edit(writtenAt, pointId, edit)}
      />
      {!editing && (
        <ChangeMinutes
          options={current.options}
          language={minutes.language}
          disabled={!receiver}
          problem={answer && !receiver && <ReceiverLine answer={answer} />}
          onChange={change}
        />
      )}
      <Dialog open={rewriting} onOpenChange={setRewriting}>
        <DialogContent aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>{t('interpretation.minutes.rewrite')}</DialogTitle>
          </DialogHeader>
          <MinutesForm
            answer={answer}
            recognizedHere={recognizedHere}
            notice={lost && <Warning>{lost}</Warning>}
            onWrite={async () => {
              if (await requests.start(options, true)) setRewriting(false)
            }}
          />
        </DialogContent>
      </Dialog>
    </>
  )
}
