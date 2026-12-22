import { useNavigate, useSearch } from '@tanstack/react-router'
import { ArrowLeft, ExternalLink, FolderOpen, MoreHorizontal, Play, RefreshCw, Trash2 } from 'lucide-react'
import { useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import {
  Badge,
  Button,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  Skeleton,
  Switch,
  Tooltip
} from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { useOptionalExtensionsContext } from '@renderer/components/extensions/ExtensionsContext'
import { SkillSourceBadge } from '@renderer/components/resourceCatalog/catalog'
import { settingsFlatDividerClassName } from '@renderer/components/settingsLayoutStyles'
import { SettingDescription, SettingDivider, SettingsContentBody } from '@renderer/components/SettingsPrimitives'
import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import { useSkillMutationsById } from '@renderer/hooks/resourceCatalog'
import { useSkillLauncher } from '@renderer/hooks/useSkillLauncher'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { skillErrorCodes } from '@shared/ipc/errors/skill'
import type { SkillRemoteUpdateCheck } from '@shared/types/skill'
import { isPluginManagedSkill, resolveEffectiveSkillSource } from '@shared/utils/pluginClassification'
import { hasSkillLocalUpdateProvenance } from '@shared/utils/skillMarketplace'

import { SkillFileBrowser, type SkillFileBrowserHandles } from './SkillFileBrowser'

const logger = loggerService.withContext('SkillDetails')

export function SkillDetails({ skillId }: { skillId: string }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const launchSkill = useSkillLauncher()
  const extensionsCtx = useOptionalExtensionsContext()
  // Received from the list route; handed back on return so the list restores the active tab.
  const { scope }: { scope?: 'all' | 'marketplace' | 'system' | 'builtin' } = useSearch({ strict: false })
  const { data: skill, isLoading, error, refetch } = useQuery('/skills/:skillId', { params: { skillId } })
  const { updateGlobalEnabled, setMirrorEnabled, uninstallSkill, isUpdating } = useSkillMutationsById(skillId)
  const [appExternalExportEnabled] = usePreference('agent.skills.external_export.enabled')
  const mirrorToggleId = useId()
  const [isUpdatingMirror, setIsUpdatingMirror] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [remoteCheck, setRemoteCheck] = useState<Extract<SkillRemoteUpdateCheck, { state: 'available' }> | null>(null)
  const [checkingRemote, setCheckingRemote] = useState(false)
  const [applyingRemote, setApplyingRemote] = useState(false)
  const [browserRevision, setBrowserRevision] = useState(0)
  const fileBrowserRef = useRef<SkillFileBrowserHandles>(null)
  const folder = useSWR(['skill.folder.resolve', skillId], () => ipcApi.request('skill.folder.resolve', { skillId }))

  useDataChange('/skills/:skillId', () => void refetch())

  const ownershipContext = extensionsCtx
    ? {
        truePluginIds: extensionsCtx.truePluginIds,
        standaloneWrapperIds: extensionsCtx.standaloneSkillWrapperIds,
        localStandaloneWrapperIds: extensionsCtx.localStandaloneSkillWrapperIds
      }
    : undefined
  const isPluginManaged = Boolean(skill && isPluginManagedSkill(skill, ownershipContext))
  const effectiveSkillSource = skill ? resolveEffectiveSkillSource(skill, ownershipContext) : undefined
  const parentPlugin = extensionsCtx?.pluginsCatalog.find((plugin) => plugin.id === skill?.sourcePluginId)
  let toggleDisabledReason: string | undefined
  if (parentPlugin?.installState === 'installed-disabled') {
    toggleDisabledReason = `${parentPlugin.display.displayName} · ${t('common.disabled')}. ${t('settings.skills.manageInPlugins')}`
  } else if (skill?.sourcePluginId && extensionsCtx?.pluginsCatalogStatus === 'loading') {
    toggleDisabledReason = t('common.loading')
  } else if (skill?.sourcePluginId && extensionsCtx?.pluginsCatalogStatus === 'error') {
    toggleDisabledReason = t('marketplace.catalog_load_failed')
  }

  const goBack = () => void navigate({ to: '/app/marketplace/skills', search: { scope } })

  const handleOpenFolder = async () => {
    try {
      await ipcApi.request('skill.folder.open', { skillId })
    } catch (error) {
      logger.error('Failed to open Skill folder', error as Error, { skillId })
      toast.error(t('library.skill_detail.open_folder_failed'))
    }
  }

  const handleToggle = async (checked: boolean) => {
    if (!skill) return
    try {
      await updateGlobalEnabled(checked)
    } catch (error) {
      logger.error('Failed to update Skill global state', error as Error, { skillId })
      toast.error(t('settings.skills.toggleFailed', { name: skill.name }))
    }
  }

  const handleMirrorToggle = async (checked: boolean) => {
    if (!skill || !appExternalExportEnabled) return
    setIsUpdatingMirror(true)
    try {
      await setMirrorEnabled(checked)
      await refetch()
    } catch (error) {
      logger.error('Failed to update Skill export', error as Error, { skillId })
      toast.error(t('settings.skills.mirrorToggleFailed', { name: skill.name }))
    } finally {
      setIsUpdatingMirror(false)
    }
  }

  const handleDelete = async () => {
    setDeleting(true)
    try {
      await uninstallSkill()
      setDeleteOpen(false)
      goBack()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('common.delete_failed'))
    } finally {
      setDeleting(false)
    }
  }

  const checkRemoteUpdate = async () => {
    setCheckingRemote(true)
    try {
      await fileBrowserRef.current?.flush()
      const result = await ipcApi.request('skill.remote.check', { skillId })
      if (result.state === 'unsupported') {
        toast.info({
          title: t('settings.skills.remote.unsupportedTitle'),
          description:
            result.reason === 'missing_provenance'
              ? t('settings.skills.remote.unsupported.missing_provenance')
              : t('settings.skills.remote.unsupported.not_remote')
        })
        return
      }
      if (result.state === 'up_to_date') {
        toast.success(
          result.localChanges
            ? t('settings.skills.remote.upToDateWithLocalChanges')
            : t('settings.skills.remote.upToDate')
        )
        return
      }
      setRemoteCheck(result)
    } catch (error) {
      logger.error('Failed to check Skill update', error as Error, { skillId })
      toast.error(t('settings.skills.remote.checkFailed'))
    } finally {
      setCheckingRemote(false)
    }
  }

  const applyRemoteUpdate = async () => {
    if (!remoteCheck) return
    setApplyingRemote(true)
    try {
      await fileBrowserRef.current?.flush()
      await ipcApi.request('skill.remote.apply', {
        skillId,
        revision: remoteCheck.revision,
        overwriteLocalChanges: remoteCheck.localChanges
      })
      setRemoteCheck(null)
      setBrowserRevision((current) => current + 1)
      await refetch()
      toast.success(t('settings.skills.remote.updated'))
    } catch (error) {
      if (error instanceof IpcError && error.code === skillErrorCodes.REMOTE_STALE) {
        setRemoteCheck(null)
        toast.info({
          title: t('settings.skills.remote.staleTitle'),
          description: t('settings.skills.remote.staleDescription')
        })
        setTimeout(() => void checkRemoteUpdate(), 0)
      } else {
        logger.error('Failed to apply Skill update', error as Error, { skillId })
        toast.error(t('settings.skills.remote.applyFailed'))
      }
    } finally {
      setApplyingRemote(false)
    }
  }

  if (isLoading) {
    return (
      <SettingsContentBody
        width="wide"
        className="min-h-0 flex-1 overflow-hidden"
        innerClassName="flex min-h-0 flex-1 flex-col gap-4 px-4">
        <Skeleton className="h-24 rounded-xl" />
        <Skeleton className="min-h-80 flex-1 rounded-xl" />
      </SettingsContentBody>
    )
  }

  if (!skill || error) {
    return (
      <SettingsContentBody width="wide" className="min-h-0 flex-1" innerClassName="px-4">
        <EmptyState
          title={t('settings.skills.notFound')}
          description={error?.message}
          actionLabel={t('common.back')}
          onAction={goBack}
          className="min-h-80"
        />
      </SettingsContentBody>
    )
  }

  const descriptionText = skill.description || t('library.skill_detail.no_description')

  return (
    <SettingsContentBody
      width="wide"
      className="min-h-0 flex-1 overflow-hidden pt-6"
      innerClassName="flex min-h-0 flex-1 flex-col gap-4 px-4">
      <div data-ui="skill-detail-header" className="shrink-0">
        <div className="flex items-start justify-between gap-4 pb-4">
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t('common.back')}
              onClick={goBack}
              className="-ml-1.5 mt-0.5 size-8 shrink-0 text-muted-foreground hover:text-foreground">
              <ArrowLeft className="size-4" />
            </Button>
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <h1 className="truncate font-semibold text-[22px] text-foreground leading-7 tracking-tight">
                  {skill.name}
                </h1>
                {skill.version && skill.version !== '0.0.0' ? (
                  <span className="shrink-0 text-muted-foreground text-xs tabular-nums">{skill.version}</span>
                ) : null}
                <SkillSourceBadge source={effectiveSkillSource ?? skill.source} sourceUrl={skill.sourceUrl} />
                {folder.data?.access === 'read_only' ? (
                  <Badge
                    variant="secondary"
                    className="shrink-0 border-0 bg-secondary px-1.5 py-px font-normal text-muted-foreground text-xs">
                    {t('settings.skills.readOnly')}
                  </Badge>
                ) : null}
              </div>
              <Tooltip title={descriptionText} placement="bottom" asChild>
                <p className="mt-1 truncate text-[13px] text-muted-foreground leading-5">{descriptionText}</p>
              </Tooltip>
            </div>
          </div>
          <div data-ui="skill-detail-actions" className="flex shrink-0 items-center gap-2">
            <Tooltip title={toggleDisabledReason ?? t('settings.skills.globalEnabled')} placement="bottom" asChild>
              <span>
                <Switch
                  size="sm"
                  checked={skill.isGlobalEnabled}
                  disabled={isUpdating || toggleDisabledReason !== undefined}
                  aria-description={toggleDisabledReason}
                  aria-label={t('settings.skills.globalToggle', { name: skill.name })}
                  onCheckedChange={(checked) => void handleToggle(checked)}
                />
              </span>
            </Tooltip>
            <Button variant="outline" size="sm" onClick={() => void launchSkill(skill)} className="h-8 gap-1.5">
              <Play size={13} />
              {t('settings.skills.tryNow')}
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('common.more')}
                  className="size-8 text-muted-foreground hover:text-foreground">
                  <MoreHorizontal className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => void handleOpenFolder()}>
                  <FolderOpen size={14} />
                  {t('library.skill_detail.open_folder')}
                </DropdownMenuItem>
                {(skill.source === 'marketplace' && !skill.sourcePluginId) || hasSkillLocalUpdateProvenance(skill) ? (
                  <DropdownMenuItem
                    disabled={checkingRemote || applyingRemote}
                    onSelect={() => void checkRemoteUpdate()}>
                    <RefreshCw className={checkingRemote ? 'animate-spin' : undefined} size={14} />
                    {checkingRemote ? t('settings.skills.remote.checking') : t('settings.skills.remote.check')}
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuSeparator />
                <Tooltip
                  title={t('settings.skills.externalAgentsDescription', { path: '~/.agents/skills' })}
                  placement="right"
                  asChild>
                  <DropdownMenuCheckboxItem
                    checked={appExternalExportEnabled && skill.mirrorEnabled}
                    disabled={!appExternalExportEnabled || isUpdating || isUpdatingMirror}
                    aria-label={t('settings.skills.externalAgents')}
                    aria-describedby={`${mirrorToggleId}-description`}
                    onSelect={(event) => event.preventDefault()}
                    onCheckedChange={(checked) => void handleMirrorToggle(checked)}>
                    {t('settings.skills.externalAgents')}
                    <span id={`${mirrorToggleId}-description`} className="sr-only">
                      {t('settings.skills.externalAgentsDescription', { path: '~/.agents/skills' })}
                    </span>
                  </DropdownMenuCheckboxItem>
                </Tooltip>
                {!appExternalExportEnabled && (
                  <SettingDescription>{t('settings.skills.externalExportOverridden')}</SettingDescription>
                )}
                <DropdownMenuSeparator />
                {isPluginManaged ? (
                  <DropdownMenuItem
                    onSelect={() =>
                      void navigate(
                        skill?.sourcePluginId
                          ? { to: '/app/marketplace/plugins/$pluginId', params: { pluginId: skill.sourcePluginId } }
                          : { to: '/app/marketplace/plugins' }
                      )
                    }>
                    <ExternalLink size={14} />
                    {t('settings.skills.manageInPlugins')}
                  </DropdownMenuItem>
                ) : (
                  <DropdownMenuItem variant="destructive" onSelect={() => setDeleteOpen(true)}>
                    <Trash2 size={14} />
                    {t('library.action.uninstall')}
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
        <SettingDivider className={cn(settingsFlatDividerClassName, 'my-0')} />
      </div>

      <div className="flex min-h-0 flex-1">
        {folder.isLoading ? (
          <Skeleton className="h-full min-h-80 rounded-xl" />
        ) : folder.data ? (
          <SkillFileBrowser
            key={browserRevision}
            ref={fileBrowserRef}
            rootPath={folder.data.rootPath}
            skillId={skill.id}
            access={folder.data.access}
            disabled={applyingRemote}
          />
        ) : (
          <EmptyState
            title={t('library.skill_detail.no_files')}
            description={folder.error?.message}
            className="h-full min-h-80"
          />
        )}
      </div>

      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeleteOpen(false)
        }}
        title={t('library.delete.skill.title')}
        description={t('library.delete.skill.content')}
        confirmText={t('library.action.uninstall')}
        cancelText={t('common.cancel')}
        destructive
        confirmLoading={deleting}
        onConfirm={handleDelete}
      />

      <ConfirmDialog
        open={remoteCheck !== null}
        onOpenChange={(open) => {
          if (!open && !applyingRemote) setRemoteCheck(null)
        }}
        title={t('settings.skills.remote.updateAvailableTitle')}
        description={
          remoteCheck?.localChanges
            ? t('settings.skills.remote.overwriteWarning')
            : t('settings.skills.remote.updateAvailableDescription', {
                version: remoteCheck?.remoteVersion ?? t('settings.skills.remote.unknownVersion')
              })
        }
        confirmText={t('settings.skills.remote.update')}
        cancelText={t('common.cancel')}
        destructive={remoteCheck?.localChanges ?? false}
        confirmLoading={applyingRemote}
        onConfirm={applyRemoteUpdate}
      />
    </SettingsContentBody>
  )
}
