import { LoaderCircle } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Checkbox,
  ControlRow,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label
} from '@cherrystudio/ui'
import { ErrorDetailAction } from '@renderer/components/ErrorDetailAction'
import { ErrorNotice } from '@renderer/components/ErrorNotice'
import { cacheService } from '@renderer/data/CacheService'
import { ipcApi } from '@renderer/ipc'

const categories = [
  { kind: 'history', label: 'settings.browser.history', help: 'settings.browser.clearHistoryHelp' },
  { kind: 'site_data', label: 'settings.browser.site_data', help: 'settings.browser.clearSiteConfirm' },
  { kind: 'cache', label: 'settings.browser.cachedFiles', help: 'settings.browser.clearCacheHelp' }
] as const

export function BrowserClearDialog({ onDone }: { onDone: () => void }) {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)
  return (
    <DialogContent
      closeLabel={t('common.close')}
      showCloseButton={!busy}
      closeOnOverlayClick={!busy}
      onEscapeKeyDown={(event) => {
        if (busy) event.preventDefault()
      }}
      className="max-h-[85dvh] overflow-y-auto overscroll-contain">
      <BrowserClearContent onDone={onDone} busy={busy} setBusy={setBusy} />
    </DialogContent>
  )
}

function BrowserClearContent({
  onDone,
  busy,
  setBusy
}: {
  onDone: () => void
  busy: boolean
  setBusy: (value: boolean) => void
}) {
  const { t } = useTranslation()
  const [selected, setSelected] = useState({ history: false, site_data: false, cache: true })
  const [error, setError] = useState<unknown>(null)

  const clear = async () => {
    setBusy(true)
    setError(null)
    try {
      let rememberedPagesCleared = false
      for (const { kind } of categories) {
        if (!selected[kind]) continue
        await ipcApi.request('browser.data.clear', { kind })
        if (!rememberedPagesCleared && (kind === 'history' || kind === 'site_data')) {
          cacheService.setPersist('ui.browser.last_urls', {})
          rememberedPagesCleared = true
        }
        setSelected((current) => ({ ...current, [kind]: false }))
      }
      onDone()
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <DialogHeader className="text-start">
        <DialogTitle className="pe-6 leading-snug">{t('settings.browser.clear')}</DialogTitle>
        <DialogDescription>{t('settings.browser.clearConfirm')}</DialogDescription>
      </DialogHeader>
      <div className="space-y-5 py-2">
        {categories.map(({ kind, label, help }) => (
          <ControlRow
            key={kind}
            as="div"
            className="gap-3"
            control={
              <Checkbox
                id={`browser-clear-${kind}`}
                aria-describedby={`browser-clear-${kind}-help`}
                checked={selected[kind]}
                disabled={busy}
                onCheckedChange={(value) => setSelected((current) => ({ ...current, [kind]: value === true }))}
              />
            }>
            <div className="space-y-1">
              <Label htmlFor={`browser-clear-${kind}`}>{t(label)}</Label>
              <p id={`browser-clear-${kind}-help`} className="text-muted-foreground text-sm leading-relaxed">
                {t(help)}
              </p>
            </div>
          </ControlRow>
        ))}
      </div>
      {error ? (
        <ErrorNotice
          variant="inline"
          title={t('settings.browser.clearError')}
          detail={
            <ErrorDetailAction
              error={error}
              message={t('settings.browser.clearError')}
              source="settings.browser"
              operation="browser.clear"
            />
          }
        />
      ) : null}
      <DialogFooter>
        <DialogClose asChild>
          <Button variant="outline" disabled={busy}>
            {t('common.cancel')}
          </Button>
        </DialogClose>
        <Button
          variant="destructive"
          disabled={busy || !Object.values(selected).some(Boolean)}
          onClick={() => void clear()}>
          {busy && <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />}
          {t('common.clear')}
        </Button>
      </DialogFooter>
    </>
  )
}
