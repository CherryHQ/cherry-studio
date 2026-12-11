import { Puzzle } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  ScrollArea,
  Tooltip
} from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { getErrorMessage } from '@renderer/utils/error'
import type { DeepSeekHarnessPlugin, DeepSeekHarnessPluginInventory } from '@shared/ipc/schemas/deepSeekHarness'

/** Header entry that lists DSH plugins and copies other profiles' plugins into Code Mate's `acp` profile. */
export function DeepSeekHarnessPlugins() {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [inventory, setInventory] = useState<DeepSeekHarnessPluginInventory>()
  const [syncing, setSyncing] = useState<ReadonlySet<string>>(new Set())
  const [errors, setErrors] = useState<Record<string, string>>({})

  const load = async () => {
    setLoading(true)
    try {
      setInventory(await ipcApi.request('deepseek_harness.plugin.list'))
      setOpen(true)
    } catch (error) {
      toast.error(getErrorMessage(error))
    } finally {
      setLoading(false)
    }
  }

  const sync = async (names: string[]) => {
    if (names.length === 0 || syncing.size > 0) return
    setSyncing(new Set(names))
    setErrors((current) => Object.fromEntries(Object.entries(current).filter(([name]) => !names.includes(name))))
    try {
      const results = await ipcApi.request('deepseek_harness.plugin.sync', { names })
      const failed = Object.fromEntries(
        results.flatMap((result) => (result.success ? [] : [[result.name, result.message]]))
      )
      setErrors((current) => ({ ...current, ...failed }))
      const synced = results.filter((result) => result.success).length
      if (synced > 0) toast.success(t('code.deepseek_harness.plugins.synced', { count: synced }))
      setInventory(await ipcApi.request('deepseek_harness.plugin.list'))
    } catch (error) {
      toast.error(getErrorMessage(error))
    } finally {
      setSyncing(new Set())
    }
  }

  const available = inventory?.available ?? []
  const installed = inventory?.installed ?? []
  const busy = syncing.size > 0

  return (
    <>
      <Tooltip content={t('code.deepseek_harness.plugins.title')} asChild>
        <Button
          variant="ghost"
          size="icon"
          className="size-7 shrink-0 rounded-lg text-foreground-tertiary hover:text-foreground"
          aria-label={t('code.deepseek_harness.plugins.title')}
          loading={loading}
          onClick={() => void load()}>
          <Puzzle className="lucide-custom size-3.5 text-muted-foreground" />
        </Button>
      </Tooltip>
      <Dialog open={open} onOpenChange={(next) => !busy && setOpen(next)}>
        <DialogContent size="lg" className="flex max-h-[85vh] flex-col">
          <DialogHeader>
            <DialogTitle>{t('code.deepseek_harness.plugins.title')}</DialogTitle>
            <DialogDescription>{t('code.deepseek_harness.plugins.description')}</DialogDescription>
          </DialogHeader>
          <ScrollArea className="min-h-0 flex-1">
            <div className="space-y-5">
              <section className="space-y-2" aria-labelledby="dsh-plugins-available">
                <div className="flex items-center justify-between gap-3">
                  <h2 id="dsh-plugins-available" className="text-sm font-semibold">
                    {t('code.deepseek_harness.plugins.available')}
                  </h2>
                  {available.length > 1 && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      loading={busy && syncing.size === available.length}
                      onClick={() => void sync(available.map(({ name }) => name))}>
                      {t('code.deepseek_harness.plugins.sync_all')}
                    </Button>
                  )}
                </div>
                {available.length === 0 ? (
                  <p className="text-xs text-muted-foreground">{t('code.deepseek_harness.plugins.none_available')}</p>
                ) : (
                  <ul className="divide-y divide-border-subtle rounded-lg border border-border-subtle">
                    {available.map((plugin) => (
                      <PluginRow
                        key={plugin.name}
                        plugin={plugin}
                        detail={t('code.deepseek_harness.plugins.from_profile', {
                          profile: plugin.profile,
                          spec: plugin.spec
                        })}
                        error={errors[plugin.name]}>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={busy}
                          loading={syncing.has(plugin.name) && syncing.size === 1}
                          onClick={() => void sync([plugin.name])}>
                          {t('code.deepseek_harness.plugins.sync')}
                        </Button>
                      </PluginRow>
                    ))}
                  </ul>
                )}
              </section>
              <section className="space-y-2" aria-labelledby="dsh-plugins-installed">
                <h2 id="dsh-plugins-installed" className="text-sm font-semibold">
                  {t('code.deepseek_harness.plugins.installed')}
                </h2>
                {installed.length === 0 ? (
                  <p className="text-xs text-muted-foreground">{t('code.deepseek_harness.plugins.none_installed')}</p>
                ) : (
                  <ul className="divide-y divide-border-subtle rounded-lg border border-border-subtle">
                    {installed.map((plugin) => (
                      <PluginRow key={plugin.name} plugin={plugin} detail={plugin.spec} />
                    ))}
                  </ul>
                )}
              </section>
              <p className="text-xs text-muted-foreground">{t('code.deepseek_harness.plugins.restart_hint')}</p>
            </div>
          </ScrollArea>
        </DialogContent>
      </Dialog>
    </>
  )
}

function PluginRow({
  plugin,
  detail,
  error,
  children
}: {
  plugin: DeepSeekHarnessPlugin
  detail: string
  error?: string
  children?: ReactNode
}) {
  return (
    <li className="space-y-2 px-3 py-2">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="truncate font-mono text-sm">{plugin.name}</p>
          <p className="truncate text-xs text-muted-foreground">{detail}</p>
        </div>
        {children}
      </div>
      {error && (
        <p
          role="alert"
          className="rounded-md border border-error-border bg-error-subtle p-2 font-mono text-xs break-words whitespace-pre-wrap text-error-subtle-foreground">
          {error}
        </p>
      )}
    </li>
  )
}
