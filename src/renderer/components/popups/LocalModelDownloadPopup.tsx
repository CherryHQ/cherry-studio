import { Download, RefreshCw } from 'lucide-react'
import type React from 'react'
import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@cherrystudio/ui'
import { ErrorDetailAction } from '@renderer/components/ErrorDetailAction'
import { ErrorNotice } from '@renderer/components/ErrorNotice'
import { LocalModelDownloadProgress } from '@renderer/components/LocalModelDownloadProgress'
import { useLocalModel } from '@renderer/hooks/useLocalModel'
import { createPopup, type PopupInjectedProps } from '@renderer/services/popup'
import type { LocalModelBundleId } from '@shared/data/presets/localModel'

export interface LocalModelDownloadParams {
  id: LocalModelBundleId
  /** What is being fetched, e.g. "PaddleOCR PP-OCRv6 · ~140 MB". */
  description: string
}

type Props = LocalModelDownloadParams & PopupInjectedProps<boolean>

const PopupContainer: React.FC<Props> = ({ open, resolve, id, description }) => {
  const { t } = useTranslation()
  const { status, percent, download, cancel } = useLocalModel(id)
  const [failure, setFailure] = useState<{ error: unknown } | null>(null)

  const downloading = status === 'downloading'

  const handleDownload = useCallback(async () => {
    setFailure(null)

    try {
      // download() resolves true once the model is on disk and false when the user
      // cancels it — which is already exactly this dialog's answer.
      resolve(await download())
    } catch (error) {
      // Stay open for a retry; shown in the dialog because its focus trap keeps a toast out of keyboard reach.
      setFailure({ error })
    }
  }, [download, resolve])

  const handleCancel = useCallback(() => {
    if (!downloading) {
      resolve(false)
      return
    }

    // Do not resolve here: let the in-flight download() settle the dialog once main
    // confirms the cancellation, so the bar cannot be left frozen on screen.
    void cancel()
  }, [cancel, downloading, resolve])

  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (!next) {
        handleCancel()
      }
    },
    [handleCancel]
  )

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        size="compact"
        showCloseButton={false}
        // Dismissing mid-download would leave it running with nothing on screen
        // reporting it; Cancel is the only way out, and it actually stops the download.
        closeOnOverlayClick={!downloading}
        className="confirm-popup"
        onInteractOutside={(event) => {
          if (downloading) {
            event.preventDefault()
          }
        }}>
        <DialogHeader>
          <div className="flex items-start gap-3">
            <Download className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1 space-y-1.5">
              <DialogTitle>{t('knowledge.rag.download_local_model')}</DialogTitle>
              <DialogDescription asChild>
                <div>{description}</div>
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        {downloading ? <LocalModelDownloadProgress percent={percent} /> : null}
        {failure ? (
          <ErrorNotice
            variant="inline"
            title={t('settings.dependencies.localModels.notice.downloadFailed')}
            detail={
              <ErrorDetailAction
                error={failure.error}
                message={t('settings.dependencies.localModels.notice.downloadFailed')}
                source="local_model"
                operation="local_model.download"
                recordId={id}
              />
            }
          />
        ) : null}

        <DialogFooter>
          <Button variant="outline" onClick={handleCancel}>
            {t('common.cancel')}
          </Button>
          {downloading ? null : (
            <Button variant="emphasis" onClick={() => void handleDownload()} className="gap-1">
              {failure ? <RefreshCw className="size-4" /> : <Download className="size-4" />}
              {t(failure ? 'common.retry' : 'settings.dependencies.localModels.download')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * Ask to download a local model, then stay open and report the download.
 *
 * Resolves true only once the model is on disk, so a caller can gate on it — picking a
 * processor whose model never arrived would just fail later in the job. The plain
 * confirm this replaces closed on click and left the download running with nothing on
 * screen tracking it: the dropdown that started it is shut by then, and the settings
 * panel that shows progress is a page away.
 *
 * Not reusable as ConfirmActionPopup: that one disables Cancel while its action runs,
 * and a ~140 MB download has to stay interruptible.
 */
const LocalModelDownloadPopup = createPopup<LocalModelDownloadParams, boolean>(PopupContainer, {
  dismissResult: false
})

export default LocalModelDownloadPopup
