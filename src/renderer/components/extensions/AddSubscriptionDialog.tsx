import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label
} from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { skillErrorCodes } from '@shared/ipc/errors/skill'
import { normalizeSubscriptionUrl } from '@shared/utils/skillSubscription'

export function AddSubscriptionDialog({
  open,
  onClose,
  onAdded,
  onReturnFocus
}: {
  open: boolean
  onClose: () => void
  onAdded: (id: string) => void
  onReturnFocus: () => void
}) {
  const { t } = useTranslation()
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const pending = useRef(false)

  useLayoutEffect(() => {
    if (!open) return
    setUrl('')
    setError('')
  }, [open])

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !pending.current) onClose()
      }}>
      <DialogContent
        size="compact"
        className="max-h-[90vh]"
        showCloseButton={!busy}
        closeLabel={t('common.close')}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          onReturnFocus()
        }}>
        <DialogHeader>
          <DialogTitle>{t('marketplace.subscription.add')}</DialogTitle>
          <DialogDescription>{t('marketplace.subscription.description')}</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={async (event) => {
            event.preventDefault()
            if (pending.current || !normalizeSubscriptionUrl(url)) return
            pending.current = true
            setBusy(true)
            setError('')
            try {
              const source = await ipcApi.request('skill.subscription.add', { url })
              onAdded(source.id)
              onClose()
            } catch (cause) {
              const key =
                cause instanceof IpcError && cause.code === skillErrorCodes.SUBSCRIPTION_EMPTY
                  ? 'marketplace.subscription.empty_source'
                  : cause instanceof IpcError && cause.code === skillErrorCodes.SUBSCRIPTION_INVALID
                    ? 'marketplace.subscription.invalid_url'
                    : 'marketplace.subscription.load_failed'
              setError(t(key))
            } finally {
              pending.current = false
              setBusy(false)
            }
          }}>
          <div>
            <Label htmlFor="skill-subscription-url" className="mb-1.5 block text-xs text-muted-foreground">
              {t('marketplace.subscription.url')}
            </Label>
            <Input
              id="skill-subscription-url"
              type="text"
              autoFocus
              value={url}
              disabled={busy}
              className="h-8"
              placeholder="anthropics/claude-plugins-official"
              aria-invalid={Boolean(error)}
              aria-describedby={error ? 'skill-subscription-error' : undefined}
              onChange={(event) => {
                setUrl(event.target.value)
                setError('')
              }}
            />
            {error ? (
              <p id="skill-subscription-error" role="alert" className="mt-2 text-xs text-error">
                {error}
              </p>
            ) : null}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" className="h-8" disabled={busy} onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button
              type="submit"
              size="sm"
              className="h-8"
              disabled={!normalizeSubscriptionUrl(url) || busy}
              loading={busy}>
              {t('common.add')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
