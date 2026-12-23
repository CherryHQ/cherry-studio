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
import { ErrorDetailAction } from '@renderer/components/ErrorDetailAction'
import { ErrorNotice } from '@renderer/components/ErrorNotice'
import { useOptionalExtensionsContext } from '@renderer/components/extensions/ExtensionsContext'
import { SkillSourceBadge } from '@renderer/components/resourceCatalog/catalog'
import { settingsFlatDividerClassName } from '@renderer/components/settingsLayoutStyles'
import { SettingDescription, SettingDivider, SettingsContentBody } from '@renderer/components/SettingsPrimitives'
import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import { useSkillMutationsById } from '@renderer/hooks/resourceCatalog'
import { useSkillLauncher } from '@renderer/hooks/useSkillLauncher'
import { useTextOverflow } from '@renderer/hooks/useTextOverflow'
import { ipcApi } from '@renderer/ipc'
import { toastAppError } from '@renderer/services/AppErrorDetailService'
import { toast } from '@renderer/services/toast'
import { resolveSkillGlobalToggleDisabledReason } from '@renderer/utils/skillGlobalToggle'
import { cn } from '@renderer/utils/style'
import { isDataApiNotFoundError } from '@shared/data/api/errors'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { skillErrorCodes } from '@shared/ipc/errors/skill'
import type { SkillRemoteUpdateCheck } from '@shared/types/skill'
import { isPluginManagedSkill, resolveEffectiveSkillSource } from '@shared/utils/pluginClassification'

import { maskSkillRoot } from './maskSkillRoot'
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
  const descriptionText = skill?.description || t('library.skill_detail.no_description')
  const [descriptionRef, descriptionOverflows] = useTextOverflow<HTMLParagraphElement>(descriptionText)
  const { updateGlobalEnabled, setMirrorEnabled, uninstallSkill, isUpdating } = useSkillMutationsById(skillId)
  const [appExternalExportEnabled] = usePreference('agent.skills.external_export.enabled')
  const mirrorToggleId = useId()
  const [isUpdatingMirror, setIsUpdatingMirror] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  // The confirmation traps focus, so its failure stays inside it rather than in a toast.
  const [deleteFailure, setDeleteFailure] = useState<unknown>(null)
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
  const toggleDisabledReason = resolveSkillGlobalToggleDisabledReason(skill, extensionsCtx, t)

  const goBack = () => void navigate({ to: '/app/marketplace/skills', search: { scope } })

  const handleOpenFolder = async () => {
    try {
      await ipcApi.request('skill.folder.open', { skillId })
    } catch (error) {
      logger.error('Failed to open Skill folder', error as Error, { skillId })
      toastAppError(t('library.skill_detail.open_folder_failed'), error, {
        source: 'skills',
        operation: 'skill.folder.open',
        recordId: skillId
      })
    }
  }

  const handleToggle = async (checked: boolean) => {
    if (!skill || toggleDisabledReason !== undefined) return
    try {
      await updateGlobalEnabled(checked)
    } catch (error) {
      logger.error('Failed to update Skill global state', error as Error, { skillId })
      toastAppError(t('settings.skills.toggleFailed', { name: skill.name }), error, {
        source: 'skills',
        operation: 'skill.toggle',
        recordId: skillId
      })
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
    setDeleteFailure(null)
    try {
      await uninstallSkill()
      setDeleteOpen(false)
      goBack()
    } catch (error) {
      logger.error('Failed to uninstall Skill', error as Error, { skillId })
      setDeleteFailure(error)
      return false
    } finally {
      setDeleting(false)
    }
    return true
  }

  // A flush failure is a failed save of the editor's edits, so it gets the editor's summary and Skill-root mask.
  const toastRemoteFailure = (remoteSummary: string, operation: string, error: unknown) => {
    const flushFailed = operation === 'skill.files.flush'
    const rootPath = folder.data?.rootPath
    toastAppError(
      flushFailed ? t('settings.skills.editor.saveFailed') : remoteSummary,
      flushFailed && rootPath ? maskSkillRoot(error, rootPath) : error,
      { source: 'skills', operation, recordId: skillId }
    )
  }

  const checkRemoteUpdate = async () => {
    setCheckingRemote(true)
    // Pending edits are saved and synced first; a failure there never reached the remote.
    let operation = 'skill.files.flush'
    try {
      await fileBrowserRef.current?.flush()
      operation = 'skill.remote.check'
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
      toastRemoteFailure(t('settings.skills.remote.checkFailed'), operation, error)
    } finally {
      setCheckingRemote(false)
    }
  }

  const applyRemoteUpdate = async () => {
    if (!remoteCheck) return
    setApplyingRemote(true)
    let operation = 'skill.files.flush'
    try {
      await fileBrowserRef.current?.flush()
      operation = 'skill.remote.apply'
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
        toastRemoteFailure(t('settings.skills.remote.applyFailed'), operation, error)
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

  if (error && !isDataApiNotFoundError(error)) {
    const summary = t('library.skill_detail.load_failed')
    return (
      <SettingsContentBody className="min-h-0 flex-1">
        <EmptyState
          title={summary}
          actionLabel={t('common.back')}
          onAction={goBack}
          className="min-h-80"
          detail={
            <ErrorDetailAction
              error={error}
              message={summary}
              source="skills"
              operation="skill.load"
              recordId={skillId}
            />
          }
        />
      </SettingsContentBody>
    )
  }

  if (!skill || isDataApiNotFoundError(error)) {
    return (
      <SettingsContentBody width="wide" className="min-h-0 flex-1" innerClassName="px-4">
        <EmptyState
          title={t('settings.skills.notFound')}
          actionLabel={t('common.back')}
          onAction={goBack}
          className="min-h-80"
        />
      </SettingsContentBody>
    )
  }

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
              <Tooltip
                title={descriptionText}
                placement="bottom"
                isOpen={descriptionOverflows ? undefined : false}
                asChild>
                <p ref={descriptionRef} className="mt-1 truncate text-[13px] text-muted-foreground leading-5">
                  {descriptionText}
                </p>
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
                {skill.source === 'marketplace' ? (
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
        ) : folder.error ? (
          <div className="flex h-full min-h-80 flex-1 flex-col">
            <EmptyState
              title={t('library.skill_detail.file_load_failed')}
              className="h-full min-h-80"
              detail={
                <ErrorDetailAction
                  error={folder.error}
                  message={t('library.skill_detail.file_load_failed')}
                  source="skills"
                  operation="skill.folder.resolve"
                  recordId={skillId}
                />
              }
            />
          </div>
        ) : (
          <EmptyState title={t('library.skill_detail.no_files')} className="h-full min-h-80" />
        )}
      </div>

      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={(open) => {
          if (open || deleting) return
          setDeleteOpen(false)
          setDeleteFailure(null)
        }}
        title={t('library.delete.skill.title')}
        description={t('library.delete.skill.content')}
        content={
          deleteFailure != null ? (
            <ErrorNotice
              variant="inline"
              title={t('common.delete_failed')}
              detail={
                <ErrorDetailAction
                  error={deleteFailure}
                  message={t('common.delete_failed')}
                  source="skills"
                  operation="skill.delete"
                  recordId={skillId}
                />
              }
            />
          ) : null
        }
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
