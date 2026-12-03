import { Folder, GitBranch, Loader2, RefreshCw, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  ConfirmDialog,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch
} from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { OpenTargetButton } from '@renderer/components/OpenTarget'
import {
  SettingDescription,
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsContentColumn,
  SettingsPageHeader,
  SettingSubtitle
} from '@renderer/components/SettingsPrimitives'
import { ipcApi } from '@renderer/ipc'
import { WorktreeCleanupDialog } from '@renderer/pages/agents/components/worktree'
import { settingsControlClasses } from '@renderer/pages/settings/settingsStyles'
import { toast } from '@renderer/services/toast'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import { cn } from '@renderer/utils/style'
import type {
  GitChangesDefaultView,
  GitDirtySwitchBehavior,
  GitWorktreeSessionDeleteBehavior
} from '@shared/data/preference/preferenceTypes'
import type { GitWorktreeManagedItem, GitWorktreeOverview } from '@shared/ipc/schemas/gitWorktree'

const logger = loggerService.withContext('GitSettings')
const DEFAULT_BRANCH_PREFIX = 'cherry/'
const IDLE_CLEAN_DAY_OPTIONS = [7, 14, 30]

function normalizeBranchPrefixDraft(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return DEFAULT_BRANCH_PREFIX

  const segments = trimmed
    .split('/')
    .map((segment) =>
      segment
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^[.-]+|[.-]+$/g, '')
        .slice(0, 24)
        .replace(/[.-]+$/g, '')
    )
    .filter(Boolean)

  if (segments.length === 0) return DEFAULT_BRANCH_PREFIX
  return `${segments.join('/')}/`
}

export function GitSettings() {
  const { t } = useTranslation()
  const branchPrefixInputId = useId()
  const [dirtyBehavior, setDirtyBehavior] = usePreference('agent.git.branch.dirty_switch_behavior')
  const [changesDefaultView, setChangesDefaultView] = usePreference('agent.git.changes.default_view')
  const [branchPrefix, setBranchPrefix] = usePreference('agent.git.worktree.branch_prefix', { optimistic: false })
  const [sessionDeleteBehavior, setSessionDeleteBehavior] = usePreference('agent.git.worktree.session_delete_behavior')
  const [autoCleanIdleDays, setAutoCleanIdleDays] = usePreference('agent.git.worktree.auto_clean_idle_days')
  const [autoCleanDeleteBranch, setAutoCleanDeleteBranch] = usePreference('agent.git.worktree.auto_clean_delete_branch')

  const [branchPrefixDraft, setBranchPrefixDraft] = useState(
    typeof branchPrefix === 'string' && branchPrefix ? branchPrefix : DEFAULT_BRANCH_PREFIX
  )
  const [savingPrefix, setSavingPrefix] = useState(false)

  const [overview, setOverview] = useState<GitWorktreeOverview | null>(null)
  const [loadingOverview, setLoadingOverview] = useState(true)
  const [overviewError, setOverviewError] = useState<string | null>(null)
  const [cleanupTarget, setCleanupTarget] = useState<GitWorktreeManagedItem | null>(null)
  const [confirmingCleanSafe, setConfirmingCleanSafe] = useState(false)
  const [cleaningSafe, setCleaningSafe] = useState(false)

  const tRef = useRef(t)
  tRef.current = t

  useEffect(() => {
    setBranchPrefixDraft(typeof branchPrefix === 'string' && branchPrefix ? branchPrefix : DEFAULT_BRANCH_PREFIX)
  }, [branchPrefix])

  const loadOverview = useCallback(async () => {
    setLoadingOverview(true)
    setOverviewError(null)
    try {
      const next = await ipcApi.request('git.worktree.overview')
      setOverview(next)
    } catch (error) {
      logger.warn('Failed to load Git settings overview', { error })
      setOverviewError(formatErrorMessageWithPrefix(error, tRef.current('settings.git.cli.load_error')))
    } finally {
      setLoadingOverview(false)
    }
  }, [])

  useEffect(() => {
    void loadOverview()
  }, [loadOverview])

  const commitBranchPrefix = async () => {
    if (savingPrefix) return
    const normalized = normalizeBranchPrefixDraft(branchPrefixDraft)
    setBranchPrefixDraft(normalized)
    if (normalized === branchPrefix) return

    setSavingPrefix(true)
    try {
      await setBranchPrefix(normalized)
    } catch (error) {
      toast.error(formatErrorMessageWithPrefix(error, t('settings.git.worktrees.branch_prefix.save_error')))
    } finally {
      setSavingPrefix(false)
    }
  }

  const cleanSafeWorktrees = async () => {
    setCleaningSafe(true)
    try {
      const result = await ipcApi.request('git.worktree.clean_safe')
      toast.success(
        t('settings.git.worktrees.clean_safe.result', {
          removed: result.removedWorkspaceIds.length,
          kept: result.keptCount
        })
      )
    } catch (error) {
      toast.error(formatErrorMessageWithPrefix(error, t('settings.git.worktrees.clean_safe.error')))
    } finally {
      setCleaningSafe(false)
      void loadOverview()
    }
  }

  const normalizedPreview = normalizeBranchPrefixDraft(branchPrefixDraft)

  const renderCliSubtitle = () => {
    if (loadingOverview && !overview) {
      return t('common.loading')
    }
    if (overviewError && !overview) {
      return overviewError
    }
    if (!overview) return null
    if (overview.gitAvailable) {
      return [overview.gitVersion, overview.gitExecutablePath].filter(Boolean).join(' · ')
    }
    return overview.unavailableReason === 'macos_clt_missing'
      ? t('settings.git.cli.unavailable_clt')
      : t('settings.git.cli.unavailable_not_found')
  }

  return (
    <SettingsContentColumn>
      <SettingsPageHeader
        title={t('settings.git.title')}
        help={t('settings.git.description')}
        action={
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={loadingOverview}
            data-testid="settings-git-refresh"
            onClick={() => void loadOverview()}>
            {loadingOverview ? (
              <Loader2 size={14} aria-hidden className="mr-1.5 animate-spin" />
            ) : (
              <RefreshCw size={14} aria-hidden className="mr-1.5" />
            )}
            {t('settings.git.refresh')}
          </Button>
        }
      />

      <SettingGroup>
        <SettingSubtitle className="mb-3">{t('settings.git.sections.git')}</SettingSubtitle>

        <SettingRow className="flex-nowrap items-start">
          <div className="min-w-0 flex-1">
            <SettingRowTitle>{t('settings.git.cli.title')}</SettingRowTitle>
            <SettingDescription className={cn('break-all font-mono text-[11px]', overviewError && 'text-error')}>
              {renderCliSubtitle()}
            </SettingDescription>
          </div>
          {overview && (
            <span
              data-testid="settings-git-cli-status"
              className={cn(
                'inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-xs font-medium',
                overview.gitAvailable
                  ? 'border-success-border bg-success-subtle text-success-subtle-foreground'
                  : 'border-error-border bg-error-subtle text-error-subtle-foreground'
              )}>
              {overview.gitAvailable ? t('settings.git.cli.available') : t('settings.git.cli.unavailable')}
            </span>
          )}
        </SettingRow>

        <SettingDivider className="my-3.5" />

        <SettingRow className="flex-nowrap items-start">
          <div className="min-w-0 flex-1">
            <SettingRowTitle id="settings-git-dirty-switch-title">
              {t('settings.git.dirty_switch.title')}
            </SettingRowTitle>
            <SettingDescription id="settings-git-dirty-switch-desc">
              {t('settings.git.dirty_switch.description')}
            </SettingDescription>
          </div>
          <Select
            value={dirtyBehavior ?? 'ask'}
            onValueChange={(value) => {
              void setDirtyBehavior(value as GitDirtySwitchBehavior)
            }}>
            <SelectTrigger
              size="sm"
              data-testid="settings-git-dirty-switch-select"
              aria-labelledby="settings-git-dirty-switch-title"
              aria-describedby="settings-git-dirty-switch-desc"
              className={settingsControlClasses.field}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="ask">{t('settings.git.dirty_switch.options.ask')}</SelectItem>
              <SelectItem value="carry">{t('settings.git.dirty_switch.options.carry')}</SelectItem>
              <SelectItem value="stash">{t('settings.git.dirty_switch.options.stash')}</SelectItem>
            </SelectContent>
          </Select>
        </SettingRow>

        <SettingDivider className="my-3.5" />

        <SettingRow className="flex-nowrap items-start">
          <div className="min-w-0 flex-1">
            <SettingRowTitle id="settings-git-changes-view-title">
              {t('settings.git.changes_view.title')}
            </SettingRowTitle>
            <SettingDescription id="settings-git-changes-view-desc">
              {t('settings.git.changes_view.description')}
            </SettingDescription>
          </div>
          <Select
            value={changesDefaultView ?? 'tree'}
            onValueChange={(value) => {
              void setChangesDefaultView(value as GitChangesDefaultView)
            }}>
            <SelectTrigger
              size="sm"
              data-testid="settings-git-changes-view-select"
              aria-labelledby="settings-git-changes-view-title"
              aria-describedby="settings-git-changes-view-desc"
              className={settingsControlClasses.field}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="tree">{t('settings.git.changes_view.options.tree')}</SelectItem>
              <SelectItem value="flat">{t('settings.git.changes_view.options.flat')}</SelectItem>
            </SelectContent>
          </Select>
        </SettingRow>
      </SettingGroup>

      <SettingGroup>
        <SettingSubtitle className="mb-3">{t('settings.git.sections.worktrees')}</SettingSubtitle>

        <SettingRow className="flex-nowrap items-start">
          <div className="min-w-0 flex-1">
            <label htmlFor={branchPrefixInputId} className="block">
              <SettingRowTitle>{t('settings.git.worktrees.branch_prefix.title')}</SettingRowTitle>
            </label>
            <SettingDescription>
              {t('settings.git.worktrees.branch_prefix.description', {
                preview: `${normalizedPreview}worktree-a1b2c3`
              })}
            </SettingDescription>
          </div>
          <Input
            id={branchPrefixInputId}
            value={branchPrefixDraft}
            disabled={savingPrefix}
            placeholder={DEFAULT_BRANCH_PREFIX}
            data-testid="settings-git-branch-prefix-input"
            onChange={(event) => setBranchPrefixDraft(event.target.value)}
            onBlur={() => void commitBranchPrefix()}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.currentTarget.blur()
              }
            }}
            className={cn(settingsControlClasses.field, 'h-8 font-mono text-xs')}
          />
        </SettingRow>

        <SettingDivider className="my-3.5" />

        <SettingRow className="flex-nowrap items-start">
          <div className="min-w-0 flex-1">
            <SettingRowTitle>{t('settings.git.worktrees.storage_root.title')}</SettingRowTitle>
            <SettingDescription>{t('settings.git.worktrees.storage_root.description')}</SettingDescription>
            {overview?.worktreesRoot && (
              <div
                data-testid="settings-git-worktrees-root"
                className="mt-2 flex items-center gap-1.5 rounded-md border border-border-subtle bg-background-subtle px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground">
                <Folder size={13} aria-hidden className="shrink-0" />
                <span className="min-w-0 flex-1 break-all">{overview.worktreesRoot}</span>
              </div>
            )}
          </div>
          {overview?.worktreesRoot && <OpenTargetButton targetPath={overview.worktreesRoot} pathKind="directory" />}
        </SettingRow>

        <SettingDivider className="my-3.5" />

        <SettingRow className="flex-nowrap items-start">
          <div className="min-w-0 flex-1">
            <SettingRowTitle id="settings-git-session-delete-title">
              {t('settings.git.worktrees.session_delete.title')}
            </SettingRowTitle>
            <SettingDescription id="settings-git-session-delete-desc">
              {t('settings.git.worktrees.session_delete.description')}
            </SettingDescription>
          </div>
          <Select
            value={sessionDeleteBehavior ?? 'ask'}
            onValueChange={(value) => {
              void setSessionDeleteBehavior(value as GitWorktreeSessionDeleteBehavior)
            }}>
            <SelectTrigger
              size="sm"
              data-testid="settings-git-session-delete-select"
              aria-labelledby="settings-git-session-delete-title"
              aria-describedby="settings-git-session-delete-desc"
              className={settingsControlClasses.field}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="ask">{t('settings.git.worktrees.session_delete.options.ask')}</SelectItem>
              <SelectItem value="clean">{t('settings.git.worktrees.session_delete.options.clean')}</SelectItem>
              <SelectItem value="keep">{t('settings.git.worktrees.session_delete.options.keep')}</SelectItem>
            </SelectContent>
          </Select>
        </SettingRow>

        <SettingDivider className="my-3.5" />

        <SettingRow className="flex-nowrap items-start">
          <div className="min-w-0 flex-1">
            <SettingRowTitle id="settings-git-idle-clean-title">
              {t('settings.git.worktrees.idle_clean.title')}
            </SettingRowTitle>
            <SettingDescription id="settings-git-idle-clean-desc">
              {t('settings.git.worktrees.idle_clean.description')}
            </SettingDescription>
          </div>
          <Select
            value={String(autoCleanIdleDays ?? 0)}
            onValueChange={(value) => {
              void setAutoCleanIdleDays(Number(value))
            }}>
            <SelectTrigger
              size="sm"
              data-testid="settings-git-idle-clean-select"
              aria-labelledby="settings-git-idle-clean-title"
              aria-describedby="settings-git-idle-clean-desc"
              className={settingsControlClasses.field}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="0">{t('settings.git.worktrees.idle_clean.options.off')}</SelectItem>
              {IDLE_CLEAN_DAY_OPTIONS.map((days) => (
                <SelectItem key={days} value={String(days)}>
                  {t('settings.git.worktrees.idle_clean.options.days', { count: days })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>

        <SettingDivider className="my-3.5" />

        <SettingRow className="flex-nowrap items-start">
          <div className="min-w-0 flex-1">
            <SettingRowTitle id="settings-git-auto-delete-branch-title">
              {t('settings.git.worktrees.auto_delete_branch.title')}
            </SettingRowTitle>
            <SettingDescription id="settings-git-auto-delete-branch-desc">
              {t('settings.git.worktrees.auto_delete_branch.description')}
            </SettingDescription>
          </div>
          <Switch
            checked={autoCleanDeleteBranch ?? false}
            data-testid="settings-git-auto-delete-branch-switch"
            aria-labelledby="settings-git-auto-delete-branch-title"
            aria-describedby="settings-git-auto-delete-branch-desc"
            onCheckedChange={(checked) => {
              void setAutoCleanDeleteBranch(checked)
            }}
          />
        </SettingRow>

        <SettingDivider className="my-3.5" />

        <div className="space-y-3">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <SettingRowTitle>
                {t('settings.git.worktrees.list.title', { count: overview?.worktrees.length ?? 0 })}
              </SettingRowTitle>
              <SettingDescription>{t('settings.git.worktrees.list.description')}</SettingDescription>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={cleaningSafe || !overview || overview.worktrees.length === 0}
              data-testid="settings-git-clean-safe"
              onClick={() => setConfirmingCleanSafe(true)}
              className="shrink-0">
              {cleaningSafe && <Loader2 size={14} aria-hidden className="mr-1.5 animate-spin" />}
              {t('settings.git.worktrees.clean_safe.action')}
            </Button>
          </div>

          {!overview || overview.worktrees.length === 0 ? (
            <p
              data-testid="settings-git-worktrees-empty"
              className="rounded-lg border border-border-subtle bg-background-subtle px-3 py-2.5 text-xs text-muted-foreground">
              {loadingOverview ? t('common.loading') : t('settings.git.worktrees.list.empty')}
            </p>
          ) : (
            <div className="space-y-2" data-testid="settings-git-worktrees-list">
              {overview.worktrees.map((item) => (
                <div
                  key={item.workspaceId}
                  data-testid={`settings-git-worktree-item-${item.workspaceId}`}
                  className="flex items-start justify-between gap-3 rounded-lg border border-border-subtle bg-background-subtle px-3 py-2.5">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
                        <GitBranch size={13} aria-hidden className="shrink-0 text-muted-foreground" />
                        <span className="truncate">{item.branch}</span>
                      </span>
                      {item.parentWorkspaceName && (
                        <span className="rounded border border-border-subtle bg-card px-1.5 py-0.5 text-[11px] text-muted-foreground">
                          {item.parentWorkspaceName}
                        </span>
                      )}
                      {!item.existsOnDisk && (
                        <span className="rounded border border-warning-border bg-warning-subtle px-1.5 py-0.5 text-[11px] text-warning-subtle-foreground">
                          {t('settings.git.worktrees.list.missing_on_disk')}
                        </span>
                      )}
                    </div>
                    <div className="break-all font-mono text-[11px] text-muted-foreground">{item.workspacePath}</div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {item.existsOnDisk && <OpenTargetButton targetPath={item.workspacePath} pathKind="directory" />}
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={t('settings.git.worktrees.list.cleanup')}
                      title={t('settings.git.worktrees.list.cleanup')}
                      data-testid={`settings-git-cleanup-${item.workspaceId}`}
                      onClick={() => setCleanupTarget(item)}
                      className="size-8 text-muted-foreground hover:text-destructive">
                      <Trash2 size={14} aria-hidden />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </SettingGroup>

      <ConfirmDialog
        open={confirmingCleanSafe}
        title={t('settings.git.worktrees.clean_safe.confirm_title')}
        description={t('settings.git.worktrees.clean_safe.confirm_description')}
        confirmText={t('settings.git.worktrees.clean_safe.action')}
        cancelText={t('common.cancel')}
        onOpenChange={setConfirmingCleanSafe}
        onConfirm={() => {
          void cleanSafeWorktrees()
        }}
      />

      <WorktreeCleanupDialog
        open={cleanupTarget !== null}
        workspaceId={cleanupTarget?.workspaceId ?? ''}
        branch={cleanupTarget?.branch}
        onOpenChange={(open) => {
          if (!open) setCleanupTarget(null)
        }}
        onRemoved={() => {
          void loadOverview()
        }}
      />
    </SettingsContentColumn>
  )
}

export default GitSettings
