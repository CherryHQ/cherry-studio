import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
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
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !pending.current) onClose()
      }}>
      <DialogContent
        className="max-h-[90vh] gap-0 rounded-3xl p-6 pb-10 sm:max-w-lg"
        showCloseButton={!busy}
        closeLabel={t('common.close')}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          onReturnFocus()
        }}>
        <DialogHeader className="text-left">
          <DialogTitle className="text-xl font-medium">{t('marketplace.subscription.add')}</DialogTitle>
          <DialogDescription className="text-xs leading-5">
            {t('marketplace.subscription.description')}
          </DialogDescription>
        </DialogHeader>
        <form
          className="mt-6"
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
          <Label htmlFor="skill-subscription-url" className="mb-1.5 block text-xs text-muted-foreground">
            {t('marketplace.subscription.url')}
          </Label>
          <Input
            id="skill-subscription-url"
            type="url"
            autoFocus
            value={url}
            disabled={busy}
            className="h-9 min-w-17 rounded-xl"
            placeholder="https://example.com/feed.json"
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
          <div className="mt-5 flex justify-end gap-2 border-t border-border-subtle pt-5">
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={onClose}
              className="h-9 min-w-17 rounded-xl">
              {t('common.cancel')}
            </Button>
            <Button
              type="submit"
              disabled={!normalizeSubscriptionUrl(url) || busy}
              loading={busy}
              className="h-9 min-w-17 rounded-xl">
              {t('common.add')}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}
