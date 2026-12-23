import { AlertCircle } from 'lucide-react'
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
import { createPopup, type PopupInjectedProps } from '@renderer/services/popup'

export interface ConfirmActionParams {
  title?: React.ReactNode
  content?: React.ReactNode
  okText?: React.ReactNode
  cancelText?: React.ReactNode
  /** Render the confirm button as destructive (also the default OK label becomes "Delete"). */
  danger?: boolean
  /** Override the leading icon; pass `null` to hide it. Defaults to a warning glyph. */
  icon?: React.ReactNode
  /**
   * The fallible work to run in-dialog once the user confirms. While it runs the OK
   * button shows a spinner; on success the dialog closes and `show()` resolves `true`.
   * If it rejects, the dialog stays open, re-enables, and shows the failure with Details
   * inside the dialog so the user can retry or cancel — the confirm+run+error-feedback contract the old
   * AppModal `onOk` owned, now in one place instead of scattered across call sites.
   */
  action: () => Promise<void> | void
  /** Localized title for a failed `action`, e.g. "Failed to delete"; the raw error only appears in Details. */
  failureTitle?: string
  /** Names the action in Details so different confirmations are distinguishable (e.g. `provider.delete`). */
  operation?: string
  /** The record the action targets, recorded in Details. */
  recordId?: string
}

type Props = ConfirmActionParams & PopupInjectedProps<boolean>

const PopupContainer: React.FC<Props> = ({
  open,
  resolve,
  title,
  content,
  okText,
  cancelText,
  danger,
  icon,
  action,
  failureTitle,
  operation = 'confirm_action.run',
  recordId
}) => {
  const { t } = useTranslation()
  const [loading, setLoading] = useState(false)
  const [failure, setFailure] = useState<{ error: unknown } | null>(null)

  const handleCancel = useCallback(() => {
    if (loading) return
    resolve(false)
  }, [loading, resolve])

  const handleConfirm = useCallback(async () => {
    setLoading(true)
    setFailure(null)
    try {
      await action()
    } catch (error) {
      // In the dialog, not a toast: the focus trap keeps a toast's Details out of keyboard reach.
      setFailure({ error })
      setLoading(false)
      return
    }
    resolve(true)
  }, [action, resolve])

  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (!next) {
        handleCancel()
      }
    },
    [handleCancel]
  )

  const leadingIcon = icon === null ? null : (icon ?? <AlertCircle className="mt-0.5 size-5 shrink-0 text-warning" />)
  const okLabel = okText ?? (danger ? t('common.delete') : t('common.confirm'))

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        size="compact"
        showCloseButton={false}
        closeOnOverlayClick={!loading}
        className="confirm-popup"
        onInteractOutside={(event) => {
          if (loading) {
            event.preventDefault()
          }
        }}>
        <DialogHeader>
          <div className="flex items-start gap-3">
            {leadingIcon}
            <div className="min-w-0 flex-1 space-y-1.5">
              {title ? <DialogTitle>{title}</DialogTitle> : null}
              {content ? (
                <DialogDescription asChild>
                  <div>{content}</div>
                </DialogDescription>
              ) : null}
            </div>
          </div>
        </DialogHeader>

        {failure ? (
          <ErrorNotice
            title={failureTitle || t('error.unexpected')}
            detail={
              <ErrorDetailAction
                error={failure.error}
                source="popup.confirm_action"
                operation={operation}
                {...(failureTitle ? { message: failureTitle } : {})}
                {...(recordId ? { recordId } : {})}
              />
            }
          />
        ) : null}

        <DialogFooter>
          <Button variant="outline" onClick={handleCancel} disabled={loading}>
            {cancelText ?? t('common.cancel')}
          </Button>
          <Button variant={danger ? 'destructive' : 'emphasis'} onClick={handleConfirm} loading={loading}>
            {okLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * Imperative "confirm, then run an action" dialog. Unlike the `popup.confirm` prefab —
 * which is promise-only and returns the moment the user clicks — this owns the action's
 * in-flight state: it runs `action` behind an OK-button spinner and only closes on
 * success, showing failures in the dialog while staying open for a retry. Reach for it
 * whenever a confirmation gates a fallible async action; use `popup.confirm` when the
 * confirmation only gates synchronous/local work.
 */
const ConfirmActionPopup = createPopup<ConfirmActionParams, boolean>(PopupContainer, { dismissResult: false })

export default ConfirmActionPopup
