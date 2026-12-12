import { Check, Info, Loader2, Settings, Settings2, Upload } from 'lucide-react'
import { useCallback, useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Popover,
  PopoverContent,
  PopoverTrigger,
  ScrollArea,
  Switch,
  Tooltip
} from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import EnvironmentDependencies from '@renderer/components/dependencies/EnvironmentDependencies'
import { useMcpServers } from '@renderer/hooks/useMcpServer'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { isExportableMcpServer, serializeMcpServersForExport } from '@renderer/utils/mcpTransfer'
import type { BinaryToolSnapshot } from '@shared/types/binary'

const RUNTIME_TOOL_NAMES = ['uv', 'bun'] as const

export function ExtensionsSettingsPopover() {
  const { t } = useTranslation()
  const { mcpServers } = useMcpServers()
  const [popoverOpen, setPopoverOpen] = useState(false)
  const [depsDialogOpen, setDepsDialogOpen] = useState(false)
  const [exportingMcp, setExportingMcp] = useState(false)

  const [exportEnabled, setExportEnabled] = usePreference('agent.skills.external_export.enabled', { optimistic: false })
  const [savingExport, setSavingExport] = useState(false)
  const exportLabelId = useId()
  const exportPathId = useId()

  const [runtimeSnapshots, setRuntimeSnapshots] = useState<Record<string, BinaryToolSnapshot>>({})
  const [installingTool, setInstallingTool] = useState<string | null>(null)

  const refreshRuntimeSnapshots = useCallback(async () => {
    try {
      const next = await ipcApi.request('binary.get_tool_snapshots', [...RUNTIME_TOOL_NAMES])
      if (next && typeof next === 'object') {
        setRuntimeSnapshots(next)
      }
    } catch {
      // Ignore transient binary probe failures inside the settings popover.
    }
  }, [])

  useEffect(() => {
    if (!popoverOpen) return
    void refreshRuntimeSnapshots()
  }, [popoverOpen, refreshRuntimeSnapshots])

  useIpcOn('binary.availability_changed', () => {
    if (popoverOpen) void refreshRuntimeSnapshots()
  })

  const handleInstallRuntime = async (name: string) => {
    setInstallingTool(name)
    try {
      await ipcApi.request('binary.install_tool', { name })
    } catch {
      toast.error(t('common.error'))
    } finally {
      setInstallingTool(null)
      await refreshRuntimeSnapshots()
    }
  }

  const syncExports = async () => {
    setSavingExport(true)
    try {
      await ipcApi.request('skill.reconcile', { externalExportsOnly: true })
    } catch {
      toast.error({
        title: t('settings.skills.externalExportSyncFailed'),
        timeout: 0,
        action: { label: t('settings.skills.externalExportRetry'), onClick: syncExports }
      })
    } finally {
      setSavingExport(false)
    }
  }

  const handleToggleExternalExport = async (next: boolean) => {
    setSavingExport(true)
    try {
      await setExportEnabled(next)
    } catch {
      toast.error(t('settings.skills.toggleFailed', { name: t('settings.skills.externalExportLabel') }))
      setSavingExport(false)
      return
    }
    await syncExports()
  }

  const handleExportMcp = async () => {
    if (exportingMcp) return
    setExportingMcp(true)
    try {
      const content = serializeMcpServersForExport(mcpServers)
      await window.api.file.save('mcp-servers.json', new TextEncoder().encode(content), {
        filters: [{ name: t('assistants.presets.import.file_filter'), extensions: ['json'] }]
      })
    } catch {
      toast.error(t('settings.mcp.exportFailed'))
    } finally {
      setExportingMcp(false)
    }
  }

  return (
    <>
      <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
        <Tooltip content={t('extensions.settings.title')} asChild>
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label={t('extensions.settings.title')}
              data-testid="extensions-settings-trigger"
              className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent/40 hover:text-foreground">
              <Settings className="size-4" aria-hidden />
            </button>
          </PopoverTrigger>
        </Tooltip>
        <PopoverContent
          align="start"
          collisionPadding={16}
          className="flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-3.5 p-3.5">
          <div className="text-xs font-semibold text-foreground">{t('extensions.settings.title')}</div>

          <div className="flex flex-col gap-2 border-t border-border-subtle pt-3">
            <span className="text-xs font-medium text-foreground">{t('extensions.settings.runtime_dependencies')}</span>
            <div className="flex flex-wrap items-center gap-1.5">
              {RUNTIME_TOOL_NAMES.map((name) => {
                const snap = runtimeSnapshots[name]
                const available = Boolean(snap && snap.availability.source !== 'none')
                const busy = installingTool === name
                return (
                  <div
                    key={name}
                    className="flex items-center gap-1 rounded-md border border-border-subtle bg-background-subtle px-2 py-1 text-xs">
                    <span className="font-mono text-[11px]">{name}</span>
                    {available ? (
                      <Check className="size-3 text-success" aria-hidden />
                    ) : (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        className="h-5 px-1 text-[11px]"
                        onClick={() => void handleInstallRuntime(name)}>
                        {busy ? <Loader2 className="size-3 animate-spin" /> : t('settings.mcp.install')}
                      </Button>
                    )}
                  </div>
                )
              })}
              <Badge variant="secondary" className="border-0 px-1.5 py-0.5 font-mono text-[11px] font-normal">
                npx
              </Badge>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 justify-start gap-1.5 text-xs"
              onClick={() => {
                setPopoverOpen(false)
                setDepsDialogOpen(true)
              }}>
              <Settings2 className="size-3.5" aria-hidden />
              <span>{t('extensions.settings.manage_dependencies')}</span>
            </Button>
          </div>

          <div className="flex items-center justify-between gap-3 border-t border-border-subtle pt-3">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1">
                <span id={exportLabelId} className="truncate text-xs font-medium text-foreground">
                  {t('settings.skills.externalExportLabel')}
                </span>
                <Tooltip content={t('settings.skills.externalExportDescription')} asChild>
                  <button
                    type="button"
                    className="inline-flex text-muted-foreground hover:text-foreground"
                    aria-label={t('common.help')}>
                    <Info className="size-3.5" aria-hidden />
                  </button>
                </Tooltip>
              </div>
              <div id={exportPathId} className="mt-0.5 font-mono text-[11px] text-muted-foreground">
                ~/.agents/skills
              </div>
            </div>
            <Switch
              checked={exportEnabled}
              disabled={savingExport}
              aria-labelledby={exportLabelId}
              aria-describedby={exportPathId}
              onCheckedChange={(next) => void handleToggleExternalExport(next)}
            />
          </div>

          <div className="border-t border-border-subtle pt-3">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 w-full justify-center gap-1.5 text-xs"
              disabled={exportingMcp || !mcpServers.some(isExportableMcpServer)}
              onClick={() => void handleExportMcp()}
              data-testid="extensions-export-mcp-json">
              <Upload className="size-3.5" aria-hidden />
              <span>{t('settings.mcp.exportAsJson')}</span>
            </Button>
          </div>
        </PopoverContent>
      </Popover>

      <Dialog open={depsDialogOpen} onOpenChange={setDepsDialogOpen}>
        <DialogContent size="xl" className="flex max-h-[82vh] flex-col gap-0 overflow-hidden p-0">
          <DialogHeader className="shrink-0 border-b border-border-subtle px-6 py-4 text-left">
            <DialogTitle>{t('settings.dependencies.title')}</DialogTitle>
            <DialogDescription className="text-xs">{t('settings.dependencies.description')}</DialogDescription>
          </DialogHeader>
          <ScrollArea className="min-h-0 flex-1" contentProps={{ className: 'p-6' }}>
            <EnvironmentDependencies layout="grid" />
          </ScrollArea>
        </DialogContent>
      </Dialog>
    </>
  )
}
