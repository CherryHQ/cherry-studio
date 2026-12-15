import { FolderOpen, Globe, Package } from 'lucide-react'
import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { PluginGrantPermission } from '@cherrystudio/plugin-sdk'
import {
  Alert,
  Badge,
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  ScrollArea,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger
} from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import type { PluginCatalogItem, PluginInstallPreview } from '@shared/ipc/schemas/plugin'

import { getPluginPermissionLabelKey } from './pluginGrantLabels'

type SourceTab = 'url' | 'local_dir' | 'zip'

interface InstallPluginDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onInstalled: (item: PluginCatalogItem) => void
}

function getTransportLabel(type: 'stdio' | 'sse' | 'streamableHttp'): string {
  if (type === 'streamableHttp') return 'Streamable HTTP'
  if (type === 'sse') return 'SSE'
  return 'stdio'
}

function getTransportBadgeClass(type: 'stdio' | 'sse' | 'streamableHttp'): string {
  if (type === 'sse') return 'border border-success-border bg-success-subtle text-success-subtle-foreground'
  if (type === 'streamableHttp') return 'border border-info-border bg-info-subtle text-info-subtle-foreground'
  return 'border-0 bg-muted text-muted-foreground'
}

export function InstallPluginDialog({ open, onOpenChange, onInstalled }: InstallPluginDialogProps) {
  const { t } = useTranslation()
  const [sourceTab, setSourceTab] = useState<SourceTab>('url')
  const [target, setTarget] = useState('')
  const [loading, setLoading] = useState(false)
  const [installing, setInstalling] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [preview, setPreview] = useState<PluginInstallPreview | null>(null)
  const [selectedPermissions, setSelectedPermissions] = useState<ReadonlySet<PluginGrantPermission>>(() => new Set())
  const [selectedNetworkHosts, setSelectedNetworkHosts] = useState<ReadonlySet<string>>(() => new Set())

  const cancelActivePreview = useCallback(async (activePreview: PluginInstallPreview | null) => {
    if (!activePreview) return
    await ipcApi.request('plugin.install.cancel', { previewId: activePreview.previewId }).catch(() => {})
  }, [])

  const resetState = useCallback(() => {
    setTarget('')
    setErrorMessage(null)
    setPreview(null)
    setSelectedPermissions(new Set())
    setSelectedNetworkHosts(new Set())
    setLoading(false)
    setInstalling(false)
  }, [])

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      if (installing) return
      void cancelActivePreview(preview)
      resetState()
    }
    onOpenChange(nextOpen)
  }

  const handleTabChange = (value: string) => {
    const next = value as SourceTab
    setSourceTab(next)
    setTarget('')
    setErrorMessage(null)
  }

  const handlePickFolder = async () => {
    try {
      const selected = await ipcApi.request('file.select_folder', {})
      if (selected) {
        setTarget(selected)
        setErrorMessage(null)
      }
    } catch {
      // Ignore user cancellation
    }
  }

  const handlePickZip = async () => {
    try {
      const selected = await window.api.file.select({
        filters: [{ name: 'Plugin Archive', extensions: ['zip', 'dxt', 'mcpb'] }]
      })
      const filePath = selected?.[0]?.path
      if (filePath) {
        setTarget(filePath)
        setErrorMessage(null)
      }
    } catch {
      // Ignore user cancellation
    }
  }

  const handlePreview = async () => {
    const trimmed = target.trim()
    if (!trimmed) return
    setLoading(true)
    setErrorMessage(null)
    try {
      const result = await ipcApi.request('plugin.install.preview', {
        kind: sourceTab,
        target: trimmed
      })
      if (result.serverGrants) {
        if (result.isUpgrade) {
          const addedPermSet = new Set(result.serverGrants.addedPermissions)
          const addedHostSet = new Set(result.serverGrants.addedNetworkHosts)
          setSelectedPermissions(new Set(result.serverGrants.requestedPermissions.filter((p) => !addedPermSet.has(p))))
          setSelectedNetworkHosts(
            new Set(result.serverGrants.requestedNetworkHosts.filter((h) => !addedHostSet.has(h)))
          )
        } else {
          setSelectedPermissions(new Set(result.serverGrants.requestedPermissions))
          setSelectedNetworkHosts(new Set(result.serverGrants.requestedNetworkHosts))
        }
      } else {
        setSelectedPermissions(new Set())
        setSelectedNetworkHosts(new Set())
      }
      setPreview(result)
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : t('settings.plugins.installPreviewFailed'))
    } finally {
      setLoading(false)
    }
  }

  const handleBackToSource = () => {
    const active = preview
    setPreview(null)
    setSelectedPermissions(new Set())
    setSelectedNetworkHosts(new Set())
    setErrorMessage(null)
    void cancelActivePreview(active)
  }

  const toggleSetEntry = <T,>(
    setter: React.Dispatch<React.SetStateAction<ReadonlySet<T>>>,
    item: T,
    checked: boolean
  ) => {
    setter((prev) => {
      const next = new Set(prev)
      if (checked) next.add(item)
      else next.delete(item)
      return next
    })
  }

  const handleTogglePermission = (permission: PluginGrantPermission, checked: boolean) => {
    toggleSetEntry(setSelectedPermissions, permission, checked)
  }

  const handleToggleNetworkHost = (host: string, checked: boolean) => {
    toggleSetEntry(setSelectedNetworkHosts, host, checked)
  }

  const handleConfirm = async () => {
    if (!preview) return
    setInstalling(true)
    setErrorMessage(null)
    try {
      const installed = await ipcApi.request(
        'plugin.install.confirm',
        preview.serverGrants
          ? {
              previewId: preview.previewId,
              approvedPermissions: preview.serverGrants.requestedPermissions.filter((p) => selectedPermissions.has(p)),
              approvedNetworkHosts: preview.serverGrants.requestedNetworkHosts.filter((h) =>
                selectedNetworkHosts.has(h)
              )
            }
          : { previewId: preview.previewId }
      )
      toast.success({ title: t('settings.plugins.installSuccess', { name: installed.display.displayName }) })
      resetState()
      onOpenChange(false)
      onInstalled(installed)
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : t('settings.plugins.installFailed'))
    } finally {
      setInstalling(false)
    }
  }

  const hasStdioServer = Boolean(preview?.mcpServers.some((server) => server.type === 'stdio'))
  const serverGrants = preview?.serverGrants
  const addedPermSet = new Set(serverGrants?.addedPermissions ?? [])
  const addedHostSet = new Set(serverGrants?.addedNetworkHosts ?? [])
  const hasPermissionExpansion = Boolean(
    preview?.isUpgrade &&
    serverGrants &&
    (serverGrants.addedPermissions.length > 0 || serverGrants.addedNetworkHosts.length > 0)
  )

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent size="lg" closeLabel={t('common.close')} closeOnOverlayClick={!installing}>
        <DialogHeader>
          <DialogTitle>
            {preview ? t('settings.plugins.installReviewTitle') : t('settings.plugins.installDialogTitle')}
          </DialogTitle>
          <DialogDescription>
            {preview ? t('settings.plugins.installReviewDescription') : t('settings.plugins.installDialogDescription')}
          </DialogDescription>
        </DialogHeader>

        {!preview ? (
          <div className="flex flex-col gap-4">
            <Tabs variant="line" value={sourceTab} onValueChange={handleTabChange}>
              <TabsList className="w-full border-b border-border-subtle">
                <TabsTrigger value="url" className="gap-1.5">
                  <Globe className="size-3.5" />
                  <span>{t('settings.plugins.sourceUrl')}</span>
                </TabsTrigger>
                <TabsTrigger value="local_dir" className="gap-1.5">
                  <FolderOpen className="size-3.5" />
                  <span>{t('settings.plugins.sourceLocalFolder')}</span>
                </TabsTrigger>
                <TabsTrigger value="zip" className="gap-1.5">
                  <Package className="size-3.5" />
                  <span>{t('settings.plugins.sourceZip')}</span>
                </TabsTrigger>
              </TabsList>

              <TabsContent value="url" className="mt-3 flex flex-col gap-2">
                <Input
                  className="h-8 text-sm"
                  placeholder={t('settings.plugins.sourceUrlPlaceholder')}
                  value={target}
                  disabled={loading}
                  onChange={(event) => {
                    setTarget(event.target.value)
                    setErrorMessage(null)
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && target.trim() && !loading) {
                      void handlePreview()
                    }
                  }}
                />
                <p className="text-xs text-muted-foreground">{t('settings.plugins.sourceUrlHint')}</p>
              </TabsContent>

              <TabsContent value="local_dir" className="mt-3 flex flex-col gap-2">
                <div className="flex items-center gap-2">
                  <Input
                    className="h-8 text-sm"
                    placeholder={t('settings.plugins.sourceLocalFolderPlaceholder')}
                    value={target}
                    disabled={loading}
                    onChange={(event) => {
                      setTarget(event.target.value)
                      setErrorMessage(null)
                    }}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-8"
                    disabled={loading}
                    onClick={() => void handlePickFolder()}>
                    {t('settings.plugins.browse')}
                  </Button>
                </div>
              </TabsContent>

              <TabsContent value="zip" className="mt-3 flex flex-col gap-2">
                <div className="flex items-center gap-2">
                  <Input
                    className="h-8 text-sm"
                    placeholder={t('settings.plugins.sourceZipPlaceholder')}
                    value={target}
                    disabled={loading}
                    onChange={(event) => {
                      setTarget(event.target.value)
                      setErrorMessage(null)
                    }}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-8"
                    disabled={loading}
                    onClick={() => void handlePickZip()}>
                    {t('settings.plugins.browse')}
                  </Button>
                </div>
              </TabsContent>
            </Tabs>

            {errorMessage && <Alert type="error" showIcon description={errorMessage} />}
          </div>
        ) : (
          <ScrollArea className="-mx-1 max-h-[55vh]" contentProps={{ className: 'flex flex-col gap-4 px-1 py-0.5' }}>
            <div className="flex items-start gap-3">
              {preview.display.logoDataUrl && (
                <img
                  src={preview.display.logoDataUrl}
                  alt={preview.display.displayName}
                  className="size-9 shrink-0 rounded-lg border border-border-subtle object-contain p-1"
                />
              )}
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="truncate text-sm font-semibold text-foreground">{preview.display.displayName}</span>
                  <span className="text-xs text-muted-foreground tabular-nums">v{preview.version}</span>
                  {preview.isUpgrade && (
                    <Badge
                      variant="secondary"
                      className="border-0 bg-secondary px-1.5 py-px text-xs font-normal text-muted-foreground">
                      {t('settings.plugins.upgradeBadge', {
                        version: preview.existingVersion ?? '0.0.0'
                      })}
                    </Badge>
                  )}
                  {preview.display.developerName && (
                    <span className="truncate text-xs text-muted-foreground">
                      <span aria-hidden="true">· </span>
                      <span>{preview.display.developerName}</span>
                    </span>
                  )}
                </div>
                {(preview.display.shortDescription || preview.display.longDescription) && (
                  <p className="mt-1 text-xs leading-4 text-muted-foreground">
                    {preview.display.shortDescription ?? preview.display.longDescription}
                  </p>
                )}
              </div>
            </div>

            {hasStdioServer && (
              <Alert type="warning" showIcon description={t('settings.plugins.stdioCommandWarning')} />
            )}

            {hasPermissionExpansion && (
              <Alert type="warning" showIcon description={t('settings.plugins.grants.upgradeExpansionWarning')} />
            )}

            {serverGrants && (
              <div className="flex flex-col gap-2">
                <div className="text-xs font-semibold text-foreground">
                  {t('settings.plugins.grants.permissionsSection')}
                </div>
                {serverGrants.requestedPermissions.length === 0 && serverGrants.requestedNetworkHosts.length === 0 ? (
                  <p className="py-1 text-xs text-muted-foreground">{t('settings.plugins.grants.noneRequested')}</p>
                ) : (
                  <div className="divide-y divide-border-subtle border-y border-border-subtle">
                    {serverGrants.requestedPermissions.map((permission) => {
                      const label = t(getPluginPermissionLabelKey(permission))
                      const checkboxId = `plugin-preview-perm-${permission}`
                      return (
                        <div key={permission} className="flex items-center justify-between gap-3 py-2">
                          <div className="flex min-w-0 flex-1 items-center gap-2.5">
                            <Checkbox
                              id={checkboxId}
                              aria-label={label}
                              checked={selectedPermissions.has(permission)}
                              disabled={installing}
                              onCheckedChange={(checked) => handleTogglePermission(permission, Boolean(checked))}
                            />
                            <label htmlFor={checkboxId} className="min-w-0 flex-1 cursor-pointer">
                              <div className="text-xs font-medium text-foreground">{label}</div>
                              <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                                {permission}
                              </div>
                            </label>
                          </div>
                          {preview.isUpgrade && addedPermSet.has(permission) && (
                            <Badge
                              variant="secondary"
                              className="shrink-0 border border-warning-border bg-warning-subtle px-1.5 py-px text-[11px] font-normal text-warning-subtle-foreground">
                              {t('settings.plugins.grants.newBadge')}
                            </Badge>
                          )}
                        </div>
                      )
                    })}

                    {serverGrants.requestedNetworkHosts.length > 0 && (
                      <div className="py-2">
                        <div className="mb-1.5 text-[11px] font-medium text-muted-foreground">
                          {t('settings.plugins.grants.networkHostsTitle')}
                        </div>
                        <div className="flex flex-col gap-1.5">
                          {serverGrants.requestedNetworkHosts.map((host) => {
                            const checkboxId = `plugin-preview-host-${host}`
                            return (
                              <div key={host} className="flex items-center justify-between gap-3">
                                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                                  <Checkbox
                                    id={checkboxId}
                                    aria-label={host}
                                    checked={selectedNetworkHosts.has(host)}
                                    disabled={installing}
                                    className="shrink-0"
                                    onCheckedChange={(checked) => handleToggleNetworkHost(host, Boolean(checked))}
                                  />
                                  <label
                                    htmlFor={checkboxId}
                                    className="min-w-0 flex-1 cursor-pointer truncate font-mono text-xs text-foreground">
                                    {host}
                                  </label>
                                </div>
                                {preview.isUpgrade && addedHostSet.has(host) && (
                                  <Badge
                                    variant="secondary"
                                    className="shrink-0 border border-warning-border bg-warning-subtle px-1.5 py-px text-[11px] font-normal text-warning-subtle-foreground">
                                    {t('settings.plugins.grants.newBadge')}
                                  </Badge>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {preview.skills.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <div className="text-xs font-semibold text-foreground">
                  {t('settings.plugins.skillsSection', { count: preview.skills.length })}
                </div>
                <div className="divide-y divide-border-subtle border-y border-border-subtle">
                  {preview.skills.slice(0, 8).map((skill) => (
                    <div key={skill.id} className="min-w-0 py-2">
                      <div className="truncate text-xs font-medium text-foreground">{skill.name}</div>
                      {skill.description && (
                        <div className="mt-0.5 truncate text-xs text-muted-foreground">{skill.description}</div>
                      )}
                    </div>
                  ))}
                  {preview.skills.length > 8 && (
                    <div className="py-2 text-xs text-muted-foreground">
                      {t('settings.plugins.moreItemsCount', { count: preview.skills.length - 8 })}
                    </div>
                  )}
                </div>
              </div>
            )}

            {preview.mcpServers.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <div className="text-xs font-semibold text-foreground">
                  {t('settings.plugins.mcpServersSection', { count: preview.mcpServers.length })}
                </div>
                <div className="divide-y divide-border-subtle border-y border-border-subtle">
                  {preview.mcpServers.map((server) => (
                    <div key={server.key} className="flex items-center justify-between gap-3 py-2">
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-xs font-medium text-foreground">{server.name}</div>
                        <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                          {server.baseUrl ?? [server.command, ...(server.args ?? [])].filter(Boolean).join(' ')}
                        </div>
                      </div>
                      <Badge
                        variant="secondary"
                        className={cn(
                          'shrink-0 px-1.5 py-px text-[11px] font-normal',
                          getTransportBadgeClass(server.type)
                        )}>
                        {getTransportLabel(server.type)}
                      </Badge>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {preview.diagnostics.length > 0 && (
              <div className="flex flex-col gap-1 border-t border-border-subtle pt-3">
                <div className="text-xs font-semibold text-muted-foreground">
                  {t('settings.plugins.diagnosticsTitle')}
                </div>
                {preview.diagnostics.map((diag, index) => (
                  <div key={`${diag.code}-${index}`} className="text-xs text-muted-foreground">
                    {diag.message}
                  </div>
                ))}
              </div>
            )}

            {errorMessage && <Alert type="error" showIcon description={errorMessage} />}
          </ScrollArea>
        )}

        <DialogFooter>
          {!preview ? (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8"
                disabled={loading}
                onClick={() => handleOpenChange(false)}>
                {t('common.cancel')}
              </Button>
              <Button
                type="button"
                size="sm"
                className="h-8"
                disabled={loading || !target.trim()}
                onClick={() => void handlePreview()}>
                {loading ? t('settings.plugins.loadingPreview') : t('settings.plugins.previewInstall')}
              </Button>
            </>
          ) : (
            <>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="mr-auto h-8"
                disabled={installing}
                onClick={handleBackToSource}>
                {t('common.back')}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8"
                disabled={installing}
                onClick={() => handleOpenChange(false)}>
                {t('common.cancel')}
              </Button>
              <Button
                type="button"
                size="sm"
                className="h-8"
                disabled={installing}
                onClick={() => void handleConfirm()}>
                {installing
                  ? t('settings.plugins.installing')
                  : preview.isUpgrade
                    ? t('settings.plugins.confirmUpdate')
                    : t('settings.plugins.confirmInstall')}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
