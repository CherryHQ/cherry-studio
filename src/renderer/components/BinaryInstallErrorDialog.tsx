import { Check, Copy, TriangleAlert } from 'lucide-react'
import type { FC } from 'react'
import { useEffect, useRef, useState } from 'react'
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
import { toast } from '@renderer/services/toast'
import type { BinaryInstallStage, BinaryOperation } from '@shared/types/binary'

/**
 * Persistent first-level notification for a failed install, rendered inside
 * the tool's card — the transient toast it replaces was gone before anyone
 * looked. Shows the first line of the mise error; the full output opens in
 * BinaryInstallErrorDialog via onShowError.
 */
/** Static key map: oxlint forbids template-literal t() keys, and each stage key stays greppable. */
const STAGE_LABEL_KEYS: Record<BinaryInstallStage, string> = {
  queued: 'settings.dependencies.stage.queued',
  downloading: 'settings.dependencies.stage.downloading',
  verifying: 'settings.dependencies.stage.verifying',
  installing: 'settings.dependencies.stage.installing',
  migrating: 'settings.dependencies.stage.migrating'
}

export const BinaryInstallFailureRow: FC<{
  error: string
  onShowError: () => void
  /** Stage the install died in; lets users tell a failed download from a failed install. */
  stage?: BinaryInstallStage
}> = ({ error, onShowError, stage }) => {
  const { t } = useTranslation()
  return (
    <button
      type="button"
      onClick={onShowError}
      title={error}
      className="mt-3 flex w-full min-w-0 items-center gap-1.5 rounded-lg border border-error-border bg-error-subtle px-2.5 py-1.5 text-left text-[11px] text-error-subtle-foreground transition-colors hover:bg-error-subtle">
      <TriangleAlert className="size-3 shrink-0" />
      <span className="min-w-0 flex-1 truncate">
        {stage && `${t('settings.dependencies.stageFailed', { stage: t(STAGE_LABEL_KEYS[stage]) })} · `}
        {error.split(/\r?\n/)[0]}
      </span>
      <span className="shrink-0 underline underline-offset-2">{t('settings.dependencies.viewErrorDetails')}</span>
    </button>
  )
}

/**
 * Installs can take minutes (runtime downloads) — show the current stage and
 * version transition when main published them, otherwise the generic hint.
 */
export const BinaryInstallingHint: FC<{ operation?: BinaryOperation }> = ({ operation }) => {
  const { t } = useTranslation()
  const progress = operation?.status === 'installing' ? operation : undefined
  if (!progress?.stage) {
    return (
      <p className="mt-1.5 text-[11px] leading-4 text-muted-foreground">{t('settings.dependencies.installingHint')}</p>
    )
  }
  const versions =
    progress.currentVersion && progress.targetVersion
      ? t('settings.dependencies.versionTransition', { from: progress.currentVersion, to: progress.targetVersion })
      : (progress.targetVersion ?? progress.currentVersion)
  return (
    <p className="mt-1.5 text-[11px] leading-4 text-muted-foreground" role="status">
      {t(STAGE_LABEL_KEYS[progress.stage])}
      {versions && ` · ${versions}`}
    </p>
  )
}

export interface BinaryOperationError {
  name: string
  message: string
  action: 'install' | 'remove'
}

/**
 * Detail view for a failed binary operation: full mise output, copyable for bug
 * reports. Opened on demand from a card's failed state (Dependencies settings
 * and the Code CLI page) — never auto-popped, the persistent card state is the
 * first-level notification.
 */
export const BinaryInstallErrorDialog: FC<{
  error: BinaryOperationError | null
  onOpenChange: (open: boolean) => void
}> = ({ error, onOpenChange }) => {
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)
  const copyRequestId = useRef(0)
  const copiedResetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  // Retain the last error so the dialog keeps its content during the close animation.
  const lastError = useRef<BinaryOperationError>({ name: '', message: '', action: 'install' })
  if (error) lastError.current = error

  useEffect(() => {
    copyRequestId.current++
    setCopied(false)
    return () => {
      if (copiedResetTimer.current) clearTimeout(copiedResetTimer.current)
      copiedResetTimer.current = undefined
    }
  }, [error?.action, error?.message, error?.name])

  const copyError = () => {
    const requestId = ++copyRequestId.current
    if (copiedResetTimer.current) clearTimeout(copiedResetTimer.current)
    copiedResetTimer.current = undefined
    navigator.clipboard.writeText(lastError.current.message).then(
      () => {
        if (requestId !== copyRequestId.current) return
        if (copiedResetTimer.current) clearTimeout(copiedResetTimer.current)
        setCopied(true)
        copiedResetTimer.current = setTimeout(() => setCopied(false), 2000)
      },
      // A denied clipboard permission rejects the write — surface it instead of
      // leaving an unhandled rejection and a silently-uncopied error.
      () => {
        if (requestId === copyRequestId.current) toast.error(t('common.copy_failed'))
      }
    )
  }

  return (
    <Dialog open={!!error} onOpenChange={onOpenChange}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>{`${t(
            lastError.current.action === 'remove'
              ? 'settings.dependencies.removeError'
              : 'settings.dependencies.installError'
          )}: ${lastError.current.name}`}</DialogTitle>
          <DialogDescription>
            {t(
              lastError.current.action === 'remove'
                ? 'settings.dependencies.removeErrorHint'
                : 'settings.dependencies.installErrorHint'
            )}
          </DialogDescription>
        </DialogHeader>
        <pre className="max-h-72 overflow-auto rounded-lg bg-muted p-3 font-mono text-xs leading-5 break-all whitespace-pre-wrap text-muted-foreground select-text">
          {lastError.current.message}
        </pre>
        <DialogFooter>
          <Button variant="outline" onClick={copyError}>
            {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
            {copied ? t('common.copied') : t('common.copy')}
          </Button>
          <Button variant="emphasis" onClick={() => onOpenChange(false)}>
            {t('common.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
