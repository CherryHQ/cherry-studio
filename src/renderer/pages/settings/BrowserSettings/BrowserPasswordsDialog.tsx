import { Copy, Eye, EyeOff, KeyRound, Plus, Search, ShieldAlert, Sparkles, Trash2, Upload } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
  ScrollArea
} from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { BrowserCredentialSummary } from '@shared/ipc/schemas/browser'

const REVEAL_TTL_MS = 15_000

function formatOriginLabel(origin: string): string {
  try {
    return new URL(origin).host || origin
  } catch {
    return origin
  }
}

export function BrowserPasswordsDialog() {
  const { t } = useTranslation()
  return (
    <DialogContent
      size="xl"
      closeLabel={t('common.close')}
      className="flex h-[min(40rem,85dvh)] flex-col gap-0 overflow-hidden border border-border bg-popover p-0 text-popover-foreground">
      <BrowserPasswordsContent />
    </DialogContent>
  )
}

function BrowserPasswordsContent() {
  const { t } = useTranslation()
  const [search, setSearch] = useState('')
  const [supported, setSupported] = useState(true)
  const [loading, setLoading] = useState(true)
  const [credentials, setCredentials] = useState<BrowserCredentialSummary[]>([])
  const [revealedSecrets, setRevealedSecrets] = useState<Record<string, string>>({})
  const revealTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  const [busyId, setBusyId] = useState<string | null>(null)
  const [importing, setImporting] = useState(false)
  const [adding, setAdding] = useState(false)
  const [newOrigin, setNewOrigin] = useState('')
  const [newUsername, setNewUsername] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [savingNew, setSavingNew] = useState(false)

  const clearRevealTimer = useCallback((id: string) => {
    const timer = revealTimers.current.get(id)
    if (timer) {
      clearTimeout(timer)
      revealTimers.current.delete(id)
    }
  }, [])

  useEffect(() => {
    const timers = revealTimers.current
    return () => {
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
    }
  }, [])

  const loadPasswords = useCallback(async () => {
    setLoading(true)
    try {
      const res = await ipcApi.request('browser.passwords.list', {})
      setSupported(res.supported)
      setCredentials(res.credentials)
    } catch {
      toast.error(t('settings.browser.error'))
    } finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => {
    void loadPasswords()
  }, [loadPasswords])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return credentials
    return credentials.filter(
      (item) =>
        item.origin.toLowerCase().includes(q) ||
        item.username.toLowerCase().includes(q) ||
        (item.displayName?.toLowerCase().includes(q) ?? false)
    )
  }, [credentials, search])

  const savedEntries = useMemo(() => filtered.filter((item) => !item.blockedByUser), [filtered])
  const blockedEntries = useMemo(() => filtered.filter((item) => item.blockedByUser), [filtered])

  const handleToggleReveal = async (id: string) => {
    if (id in revealedSecrets) {
      clearRevealTimer(id)
      setRevealedSecrets((current) => {
        const next = { ...current }
        delete next[id]
        return next
      })
      return
    }
    setBusyId(id)
    try {
      const res = await ipcApi.request('browser.passwords.reveal', { id })
      if (res.reauthUnavailable) {
        toast.info(t('settings.browser.passwordsReauthUnavailable'))
        return
      }
      if (res.denied) {
        toast.info(t('settings.browser.passwordsAuthCancelled'))
        return
      }
      if (res.password === null) {
        toast.error(t('settings.browser.error'))
        return
      }
      setRevealedSecrets((current) => ({ ...current, [id]: res.password as string }))
      clearRevealTimer(id)
      const timer = setTimeout(() => {
        setRevealedSecrets((current) => {
          const next = { ...current }
          delete next[id]
          return next
        })
        revealTimers.current.delete(id)
      }, REVEAL_TTL_MS)
      revealTimers.current.set(id, timer)
    } catch {
      toast.error(t('settings.browser.error'))
    } finally {
      setBusyId(null)
    }
  }

  const handleCopyPassword = async (id: string) => {
    setBusyId(id)
    try {
      const existing = revealedSecrets[id]
      let secret: string | undefined = existing
      if (secret === undefined) {
        const res = await ipcApi.request('browser.passwords.reveal', { id })
        if (res.reauthUnavailable) {
          toast.info(t('settings.browser.passwordsReauthUnavailable'))
          return
        }
        if (res.denied) {
          toast.info(t('settings.browser.passwordsAuthCancelled'))
          return
        }
        secret = res.password ?? undefined
      }
      if (!secret) {
        toast.error(t('settings.browser.error'))
        return
      }
      await navigator.clipboard.writeText(secret)
      toast.success(t('settings.browser.passwordsCopied'))
    } catch {
      toast.error(t('settings.browser.error'))
    } finally {
      setBusyId(null)
    }
  }

  const handleRemove = async (id: string) => {
    setBusyId(id)
    try {
      const res = await ipcApi.request('browser.passwords.remove', { id })
      if (res.removed) {
        clearRevealTimer(id)
        setRevealedSecrets((current) => {
          const next = { ...current }
          delete next[id]
          return next
        })
        setCredentials((current) => current.filter((item) => item.id !== id))
      }
    } catch {
      toast.error(t('settings.browser.error'))
    } finally {
      setBusyId(null)
    }
  }

  const handleGenerate = async () => {
    try {
      const res = await ipcApi.request('browser.passwords.generate', { length: 20 })
      setNewPassword(res.password)
    } catch {
      toast.error(t('settings.browser.error'))
    }
  }

  const handleSaveNew = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!newOrigin.trim() || !newPassword || savingNew) return
    setSavingNew(true)
    try {
      await ipcApi.request('browser.passwords.save', {
        origin: newOrigin.trim(),
        username: newUsername.trim(),
        password: newPassword
      })
      setNewOrigin('')
      setNewUsername('')
      setNewPassword('')
      setAdding(false)
      await loadPasswords()
    } catch {
      toast.error(t('settings.browser.passwordsSaveError'))
    } finally {
      setSavingNew(false)
    }
  }

  const handleImportCsv = async () => {
    if (importing) return
    setImporting(true)
    try {
      const res = await ipcApi.request('browser.passwords.import_csv', {})
      if (res.cancelled) return
      toast.success(
        t('settings.browser.passwordsImportDone', {
          imported: res.imported,
          skipped: res.skipped,
          failed: res.failed
        })
      )
      await loadPasswords()
    } catch {
      toast.error(t('settings.browser.passwordsImportError'))
    } finally {
      setImporting(false)
    }
  }

  return (
    <>
      <DialogHeader className="shrink-0 gap-1 border-border-subtle border-b px-6 pt-5 pb-4">
        <DialogTitle className="flex items-center gap-2 text-base">
          <KeyRound size={17} className="text-muted-foreground" />
          <span>{t('settings.browser.passwords')}</span>
        </DialogTitle>
        <DialogDescription className="text-muted-foreground text-xs">
          {t('settings.browser.passwordsHelp')}
        </DialogDescription>
      </DialogHeader>

      <div className="flex shrink-0 flex-wrap items-center gap-2 border-border-subtle border-b px-6 py-3">
        <div className="relative min-w-[200px] flex-1">
          <Search
            size={14}
            className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={t('settings.browser.passwordsSearch')}
            aria-label={t('settings.browser.passwordsSearch')}
            className="h-8 ps-8 text-xs shadow-none"
          />
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!supported || importing}
          onClick={() => void handleImportCsv()}>
          <Upload size={14} />
          <span>{t('settings.browser.passwordsImportCsv')}</span>
        </Button>
        <Button
          type="button"
          variant="default"
          size="sm"
          disabled={!supported}
          onClick={() => setAdding((open) => !open)}>
          <Plus size={14} />
          <span>{t('settings.browser.passwordsAdd')}</span>
        </Button>
      </div>

      {adding && (
        <form
          onSubmit={(e) => void handleSaveNew(e)}
          className="shrink-0 space-y-2.5 border-border-subtle border-b bg-muted/30 px-6 py-3">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <Input
              value={newOrigin}
              onChange={(event) => setNewOrigin(event.target.value)}
              placeholder={t('settings.browser.passwordsOriginPlaceholder')}
              aria-label={t('settings.browser.passwordsOriginLabel')}
              dir="ltr"
              className="h-8 text-xs shadow-none"
            />
            <Input
              value={newUsername}
              onChange={(event) => setNewUsername(event.target.value)}
              placeholder={t('settings.browser.passwordsUsernamePlaceholder')}
              aria-label={t('webview.passwords.username')}
              dir="ltr"
              className="h-8 text-xs shadow-none"
            />
            <div className="flex items-center gap-1.5">
              <Input
                type="password"
                value={newPassword}
                onChange={(event) => setNewPassword(event.target.value)}
                placeholder={t('settings.browser.passwordsPasswordPlaceholder')}
                aria-label={t('webview.passwords.password')}
                className="h-8 flex-1 text-xs shadow-none"
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 shrink-0 px-2.5 text-xs shadow-none"
                title={t('settings.browser.passwordsGenerate')}
                onClick={() => void handleGenerate()}>
                <Sparkles size={13} />
              </Button>
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 text-xs shadow-none"
              onClick={() => setAdding(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              type="submit"
              variant="default"
              size="sm"
              disabled={!newOrigin.trim() || !newPassword || savingNew}
              className="h-7 text-xs shadow-none">
              {t('common.save')}
            </Button>
          </div>
        </form>
      )}

      <ScrollArea className="min-h-0 flex-1">
        <div className="px-6 py-2">
          {!supported ? (
            <div className="flex items-center gap-2.5 py-10 text-muted-foreground text-sm">
              <ShieldAlert size={16} className="shrink-0" />
              <span>{t('settings.browser.passwordsUnsupported')}</span>
            </div>
          ) : loading ? (
            <p className="py-10 text-center text-muted-foreground text-sm">{t('common.loading')}</p>
          ) : savedEntries.length === 0 && blockedEntries.length === 0 ? (
            <p className="py-10 text-center text-muted-foreground text-sm">
              {search.trim() ? t('settings.browser.noResults') : t('settings.browser.passwordsEmpty')}
            </p>
          ) : (
            <div className="space-y-5 py-2">
              {savedEntries.length > 0 && (
                <div className="divide-y divide-border-subtle">
                  {savedEntries.map((item) => {
                    const secret = revealedSecrets[item.id]
                    const isBusy = busyId === item.id
                    return (
                      <div key={item.id} className="flex items-center justify-between gap-4 py-2.5">
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <p className="truncate font-medium text-foreground text-sm" dir="ltr">
                            {item.displayName
                              ? `${item.displayName} (${formatOriginLabel(item.origin)})`
                              : formatOriginLabel(item.origin)}
                          </p>
                          <div className="flex flex-wrap items-center gap-3 text-muted-foreground text-xs">
                            <span className="truncate" dir="ltr">
                              {item.username || t('webview.passwords.no_username')}
                            </span>
                            <span className="font-mono text-foreground/80" dir="ltr">
                              {secret ?? '••••••••'}
                            </span>
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            disabled={isBusy}
                            aria-label={t(
                              secret !== undefined
                                ? 'settings.browser.passwordsHide'
                                : 'settings.browser.passwordsReveal'
                            )}
                            onClick={() => void handleToggleReveal(item.id)}>
                            {secret !== undefined ? <EyeOff size={14} /> : <Eye size={14} />}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            disabled={isBusy}
                            aria-label={t('settings.browser.passwordsCopy')}
                            onClick={() => void handleCopyPassword(item.id)}>
                            <Copy size={14} />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            disabled={isBusy}
                            aria-label={t('common.delete')}
                            onClick={() => void handleRemove(item.id)}>
                            <Trash2 size={14} className="lucide-custom text-destructive" />
                          </Button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}

              {blockedEntries.length > 0 && (
                <div className="space-y-1.5 border-border-subtle border-t pt-3">
                  <p className="font-medium text-muted-foreground text-xs">
                    {t('settings.browser.passwordsNeverSaved')}
                  </p>
                  <div className="divide-y divide-border-subtle">
                    {blockedEntries.map((item) => (
                      <div key={item.id} className="flex items-center justify-between gap-4 py-2">
                        <span className="truncate text-foreground text-xs" dir="ltr">
                          {item.origin}
                        </span>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          disabled={busyId === item.id}
                          aria-label={t('common.delete')}
                          onClick={() => void handleRemove(item.id)}>
                          <Trash2 size={14} className="lucide-custom text-destructive" />
                        </Button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </ScrollArea>
    </>
  )
}
