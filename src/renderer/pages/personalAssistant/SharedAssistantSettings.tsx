import dayjs from 'dayjs'
import { ChevronDown, ChevronLeft, ChevronRight, Folder, Plus } from 'lucide-react'
import { type MutableRefObject, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Alert,
  Badge,
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  ScrollArea,
  Separator,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger
} from '@cherrystudio/ui'
import { AgentChannels } from '@renderer/components/channel/AgentChannels'
import { PermissionModeSelect } from '@renderer/components/PermissionModeOption'
import { BuiltinToolsField } from '@renderer/components/resourceCatalog/dialogs/components/BuiltinToolsField'
import { KnowledgeCapabilityList } from '@renderer/components/resourceCatalog/dialogs/components/KnowledgeCapabilityList'
import { McpCapabilityList } from '@renderer/components/resourceCatalog/dialogs/components/McpCapabilityList'
import { AgentMemoryPanel, type AgentMemoryPanelHandle } from '@renderer/components/resourceCatalog/dialogs/edit'
import { SkillCatalogPicker } from '@renderer/components/resourceCatalog/dialogs/skill'
import {
  useWorkspaceProject,
  WorkspaceCreateDialog,
  WorkspaceProjectSettings
} from '@renderer/components/resourceCatalog/dialogs/workspace'
import { dataApiService } from '@renderer/data/DataApiService'
import { useDataChange, useMutation, useQuery } from '@renderer/data/hooks/useDataApi'
import { useReconcileSkillsOnOpen } from '@renderer/hooks/useSkills'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { getPermissionModeCards } from '@renderer/utils/agent'
import { cn } from '@renderer/utils/style'
import {
  DEFAULT_PA_QUIET_HOURS,
  type PaPermissionMode,
  type PaQuietHours,
  PaQuietHoursSchema,
  type PaSettings,
  type UpdatePaSettings
} from '@shared/data/api/schemas/paSettings'
import type { PaEventSubscriptionItem } from '@shared/data/api/schemas/personalAssistant'
import type { AgentMemoryFileKey } from '@shared/ipc/schemas/agent'

import { useSharedAssistantSettings } from './usePaComposerSettings'

type ChoiceChanges = Record<string, boolean>
type Draft = {
  mcps?: ChoiceChanges
  knowledgeBaseIds?: ChoiceChanges
  disabledTools?: ChoiceChanges
  skills?: ChoiceChanges
  permissionMode?: PaPermissionMode
  quietHours?: PaQuietHours
}

function quietHoursEqual(a?: PaQuietHours, b?: PaQuietHours) {
  return a?.enabled === b?.enabled && a?.start === b?.start && a?.end === b?.end
}

function applyChoices(base: readonly string[], changes: ChoiceChanges = {}) {
  const next = new Set(base)
  for (const [id, enabled] of Object.entries(changes)) {
    if (enabled) next.add(id)
    else next.delete(id)
  }
  return [...next]
}

function choiceChanges(base: readonly string[], next: readonly string[]): ChoiceChanges {
  const baseline = new Set(base)
  const selection = new Set(next)
  return Object.fromEntries(
    [...new Set([...base, ...next])]
      .filter((id) => baseline.has(id) !== selection.has(id))
      .map((id) => [id, selection.has(id)])
  )
}

function unsavedChoices(current: ChoiceChanges = {}, saved: ChoiceChanges = {}) {
  return Object.fromEntries(Object.entries(current).filter(([id, selected]) => selected !== saved[id]))
}

function enabledSkillIds(settings: PaSettings) {
  return settings.skills.filter(({ isEnabled }) => isEnabled).map(({ id }) => id)
}

const permissionCards = getPermissionModeCards('pi-durable').filter(({ mode }) => mode !== 'plan')

function formatEventReceipt(
  receipt: PaEventSubscriptionItem['receipt'],
  t: (key: string, params?: Record<string, unknown>) => string
): string {
  const parts: string[] = []
  if (receipt.notifiedCount > 0) {
    parts.push(t('personal_assistant.events.receipt_notified_count', { count: receipt.notifiedCount }))
  }
  if (receipt.quietHoursCount > 0) {
    parts.push(t('personal_assistant.events.receipt_quiet_hours_count', { count: receipt.quietHoursCount }))
  }
  if (parts.length === 0) {
    return t('personal_assistant.events.receipt_never')
  }
  if (receipt.lastTriggeredAt) {
    const time = dayjs(receipt.lastTriggeredAt)
    parts.push(time.isSame(dayjs(), 'day') ? time.format('HH:mm') : time.format('MM/DD HH:mm'))
  }
  return parts.join(' · ')
}

function EventSubscriptionsSection() {
  const { t } = useTranslation()
  const baseId = useId()
  const {
    data: subscriptions,
    isLoading,
    refetch,
    mutate
  } = useQuery('/pa/event-subscriptions', {
    swrOptions: { revalidateOnMount: true }
  })
  useDataChange('/pa/event-subscriptions', () => void refetch())
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(() => new Set())

  const setPending = (id: string, active: boolean) => {
    setPendingIds((current) => {
      const next = new Set(current)
      if (active) next.add(id)
      else next.delete(id)
      return next
    })
  }

  const handleToggleQuietHours = async (item: PaEventSubscriptionItem, checked: boolean) => {
    if (pendingIds.has(item.id)) return
    setPending(item.id, true)
    try {
      const updated = await dataApiService.patch(`/pa/event-subscriptions/${encodeURIComponent(item.id)}`, {
        body: { notifyDuringQuietHours: checked }
      })
      await mutate((current) => current?.map((entry) => (entry.id === item.id ? updated : entry)), {
        revalidate: false
      })
    } catch {
      toast.error(t('personal_assistant.shared_settings.save_error'))
    } finally {
      setPending(item.id, false)
    }
  }

  const handleUnsubscribe = async (id: string) => {
    if (pendingIds.has(id)) return
    setPending(id, true)
    try {
      await ipcApi.request('ai.personal_assistant.event_subscriptions.unsubscribe', { subscriptionId: id })
      await mutate((current) => current?.filter((entry) => entry.id !== id), { revalidate: false })
    } catch {
      toast.error(t('personal_assistant.shared_settings.save_error'))
    } finally {
      setPending(id, false)
    }
  }

  const items = subscriptions ?? []

  return (
    <section aria-label={t('personal_assistant.events.title')} className="flex min-w-0 flex-col gap-2.5">
      <h3 className="text-sm font-medium text-foreground">{t('personal_assistant.events.title')}</h3>
      {isLoading && !subscriptions ? (
        <p role="status" className="text-xs text-muted-foreground">
          {t('common.loading')}
        </p>
      ) : items.length === 0 ? (
        <p className="rounded-md border border-dashed border-border-subtle px-4 py-4 text-center text-xs text-muted-foreground">
          {t('personal_assistant.events.empty')}
        </p>
      ) : (
        <ul className="divide-y divide-border-subtle rounded-xl border border-border-subtle bg-card">
          {items.map((item) => {
            const itemPending = pendingIds.has(item.id)
            const checkboxId = `${baseId}-${item.id}-quiet-hours`
            return (
              <li key={item.id} className="space-y-2 px-3.5 py-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-sm">
                      <span className="truncate font-medium text-foreground">{item.serverName || item.serverId}</span>
                      <span aria-hidden className="text-muted-foreground">
                        ·
                      </span>
                      <span className="truncate font-mono text-xs text-muted-foreground">{item.eventType}</span>
                    </div>
                    <p className="truncate text-xs tabular-nums text-muted-foreground">
                      {formatEventReceipt(item.receipt, t)}
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={itemPending}
                    onClick={() => void handleUnsubscribe(item.id)}
                    className="h-7 shrink-0 text-xs text-muted-foreground hover:text-destructive">
                    {t('personal_assistant.events.unsubscribe')}
                  </Button>
                </div>
                <div className="flex items-center gap-2">
                  <Checkbox
                    id={checkboxId}
                    checked={item.notifyDuringQuietHours}
                    disabled={itemPending}
                    onCheckedChange={(checked) => void handleToggleQuietHours(item, checked === true)}
                  />
                  <Label htmlFor={checkboxId} className="text-xs font-normal text-foreground">
                    {t('personal_assistant.plan.notify_during_quiet_hours')}
                  </Label>
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

function ProjectDetailEditor({ workspaceId, disabled }: { workspaceId: string; disabled: boolean }) {
  const { t } = useTranslation()
  const project = useWorkspaceProject(workspaceId)
  const [saving, setSaving] = useState(false)

  const handleSave = async () => {
    if (saving || disabled || !project.dirty || project.stale) return
    setSaving(true)
    try {
      const ok = await project.save()
      if (ok) toast.success(t('common.saved'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-3 border-t border-border-subtle bg-background-subtle/30 px-3.5 pb-3.5">
      <WorkspaceProjectSettings
        workspaceId={workspaceId}
        project={project}
        disabled={disabled || saving}
        onResolve={project.resolve}
      />
      <div className="flex justify-end">
        <Button
          type="button"
          size="sm"
          disabled={disabled || saving || !project.dirty || project.stale}
          loading={saving}
          onClick={() => void handleSave()}>
          {t('common.save')}
        </Button>
      </div>
    </div>
  )
}

function ProjectsSettingsSection({ disabled }: { disabled: boolean }) {
  const { t } = useTranslation()
  const {
    data: scopes,
    error: scopesError,
    isLoading: scopesLoading,
    refetch: refetchScopes
  } = useQuery('/pa/scopes', { swrOptions: { revalidateOnMount: true } })
  const {
    data: workspaces,
    error: workspacesError,
    isLoading: workspacesLoading,
    refetch: refetchWorkspaces
  } = useQuery('/agent-workspaces', { swrOptions: { revalidateOnMount: true } })
  useDataChange('/pa/scopes', () => void refetchScopes())
  useDataChange('/agent-workspaces', () => void refetchWorkspaces())

  const [expandedWorkspaceId, setExpandedWorkspaceId] = useState<string | null>(null)
  const [enablingWorkspaceId, setEnablingWorkspaceId] = useState<string | null>(null)
  const [createOpen, setCreateOpen] = useState(false)

  const userWorkspaces = useMemo(
    () => (workspaces ?? []).filter((workspace) => workspace.type !== 'system'),
    [workspaces]
  )
  const workspaceById = useMemo(
    () => new Map(userWorkspaces.map((workspace) => [workspace.id, workspace])),
    [userWorkspaces]
  )
  const scopeList = useMemo(() => scopes ?? [], [scopes])
  const enabledWorkspaceIds = useMemo(() => new Set(scopeList.map((scope) => scope.workspaceId)), [scopeList])
  const availableWorkspaces = useMemo(
    () => userWorkspaces.filter((workspace) => !enabledWorkspaceIds.has(workspace.id)),
    [enabledWorkspaceIds, userWorkspaces]
  )

  const stateLabels = {
    active: t('personal_assistant.project.state.active'),
    paused: t('personal_assistant.project.state.paused'),
    archived: t('personal_assistant.project.state.archived')
  }

  const handleEnable = async (workspaceId: string) => {
    if (enablingWorkspaceId || disabled) return
    setEnablingWorkspaceId(workspaceId)
    try {
      await dataApiService.post('/pa/projects', { body: { workspaceId } })
      await refetchScopes()
      setExpandedWorkspaceId(workspaceId)
    } catch {
      toast.error(t('personal_assistant.project.save_error'))
    } finally {
      setEnablingWorkspaceId(null)
    }
  }

  const loading = (scopesLoading && !scopes) || (workspacesLoading && !workspaces)
  const loadError = scopesError || workspacesError

  return (
    <section aria-label={t('title.projects')} className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs leading-5 text-muted-foreground">{t('personal_assistant.project.settings_help')}</p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled}
          onClick={() => setCreateOpen(true)}
          className="h-7 gap-1 text-xs">
          <Plus aria-hidden className="size-3.5 shrink-0" />
          <span>{t('personal_assistant.project.create')}</span>
        </Button>
      </div>

      {loadError ? (
        <Alert
          type="error"
          message={t('personal_assistant.project.load_error')}
          action={
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                void refetchScopes()
                void refetchWorkspaces()
              }}>
              {t('common.retry')}
            </Button>
          }
        />
      ) : loading ? (
        <p role="status" className="text-xs text-muted-foreground">
          {t('common.loading')}
        </p>
      ) : scopeList.length === 0 && availableWorkspaces.length === 0 ? (
        <p className="rounded-xl border border-dashed border-border-subtle px-4 py-5 text-center text-xs text-muted-foreground">
          {t('personal_assistant.project.empty')}
        </p>
      ) : (
        <div className="space-y-3">
          {scopeList.length > 0 ? (
            <ul className="divide-y divide-border-subtle overflow-hidden rounded-xl border border-border-subtle bg-card">
              {scopeList.map((scope) => {
                const expanded = expandedWorkspaceId === scope.workspaceId
                const workspace = workspaceById.get(scope.workspaceId)
                const proposalCount = scope.ruleProposals?.length ?? 0
                return (
                  <li key={scope.workspaceId} className="min-w-0">
                    <button
                      type="button"
                      aria-expanded={expanded}
                      onClick={() => setExpandedWorkspaceId(expanded ? null : scope.workspaceId)}
                      className="flex w-full min-w-0 items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-muted/40">
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        {expanded ? (
                          <ChevronDown aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                        ) : (
                          <ChevronRight aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                        )}
                        <Folder aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-sm font-medium text-foreground">{scope.name}</div>
                          {workspace?.path ? (
                            <div className="truncate font-mono text-[11px] text-muted-foreground">{workspace.path}</div>
                          ) : null}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {proposalCount > 0 ? (
                          <Badge variant="secondary" className="text-[11px] tabular-nums">
                            {proposalCount}
                          </Badge>
                        ) : null}
                        <Badge variant={scope.state === 'active' ? 'secondary' : 'outline'} className="text-[11px]">
                          {stateLabels[scope.state]}
                        </Badge>
                      </div>
                    </button>
                    {expanded ? <ProjectDetailEditor workspaceId={scope.workspaceId} disabled={disabled} /> : null}
                  </li>
                )
              })}
            </ul>
          ) : null}

          {availableWorkspaces.length > 0 ? (
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-muted-foreground">
                {t('personal_assistant.project.enable_existing')}
              </div>
              <ul className="divide-y divide-border-subtle overflow-hidden rounded-xl border border-border-subtle bg-card">
                {availableWorkspaces.map((workspace) => (
                  <li key={workspace.id} className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <Folder aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-medium text-foreground">{workspace.name}</div>
                        <div className="truncate font-mono text-[11px] text-muted-foreground">{workspace.path}</div>
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={disabled || enablingWorkspaceId !== null}
                      loading={enablingWorkspaceId === workspace.id}
                      onClick={() => void handleEnable(workspace.id)}
                      className="h-7 shrink-0 text-xs">
                      {t('personal_assistant.project.enable')}
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      )}

      {createOpen ? (
        <WorkspaceCreateDialog
          open={createOpen}
          onOpenChange={setCreateOpen}
          onCreated={async (workspace) => {
            try {
              await dataApiService.post('/pa/projects', { body: { workspaceId: workspace.id } })
              await Promise.all([refetchWorkspaces(), refetchScopes()])
              setExpandedWorkspaceId(workspace.id)
            } catch {
              toast.error(t('personal_assistant.project.save_error'))
            }
          }}
        />
      ) : null}
    </section>
  )
}

export function SharedAssistantSettings({
  busy,
  run,
  portalContainer,
  agentId,
  initialTab,
  confirmCloseRef
}: {
  busy: boolean
  run: (action: () => Promise<void>) => Promise<void>
  portalContainer: HTMLElement | null
  agentId?: string
  initialTab?: string
  confirmCloseRef?: MutableRefObject<(() => Promise<boolean>) | null>
}) {
  const { t } = useTranslation()
  const quietId = useId()
  const [tab, setTab] = useState(initialTab ?? 'mcp')
  const [memoryFile, setMemoryFile] = useState<AgentMemoryFileKey | null>(null)
  const memoryPanelRef = useRef<AgentMemoryPanelHandle>(null)
  const [draft, setDraft] = useState<Draft>({})
  const [saveFailed, setSaveFailed] = useState(false)
  const { data, error, isRefreshing, refetch, mutate } = useSharedAssistantSettings()
  const dataRef = useRef(data)
  dataRef.current = data
  useReconcileSkillsOnOpen(tab === 'skills')
  const { trigger } = useMutation('PATCH', '/pa/settings')

  useEffect(() => {
    if (initialTab) setTab(initialTab)
  }, [initialTab])

  useEffect(() => {
    if (!confirmCloseRef) return
    confirmCloseRef.current = () => {
      if (tab === 'memory' && memoryFile) {
        return memoryPanelRef.current?.confirmLeave() ?? Promise.resolve(true)
      }
      return Promise.resolve(true)
    }
    return () => {
      confirmCloseRef.current = null
    }
  }, [confirmCloseRef, memoryFile, tab])

  if (error)
    return (
      <Alert
        type="error"
        message={t('personal_assistant.shared_settings.load_error')}
        action={
          <Button size="sm" variant="outline" onClick={() => void refetch()}>
            {t('common.retry')}
          </Button>
        }
      />
    )
  if (!data)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {t('common.loading')}
      </p>
    )

  const mcps = applyChoices(data.mcps, draft.mcps)
  const baseKnowledgeBaseIds = data.knowledgeBaseIds ?? []
  const knowledgeBaseIds = applyChoices(baseKnowledgeBaseIds, draft.knowledgeBaseIds)
  const disabledTools = applyChoices(data.disabledTools, draft.disabledTools)
  const baseSkills = enabledSkillIds(data)
  const skills = applyChoices(baseSkills, draft.skills)
  const permissionMode = draft.permissionMode ?? data.permissionMode
  const baseQuietHours = data.quietHours ?? DEFAULT_PA_QUIET_HOURS
  const quietHours = draft.quietHours ?? baseQuietHours
  const quietHoursChanged = !quietHoursEqual(quietHours, baseQuietHours)
  const quietHoursValid = PaQuietHoursSchema.safeParse(quietHours).success
  const skillUpdates = Object.entries(choiceChanges(baseSkills, skills)).map(([skillId, isEnabled]) => ({
    skillId,
    isEnabled
  }))
  const patch: UpdatePaSettings = {
    ...(Object.keys(choiceChanges(data.mcps, mcps)).length > 0 && { mcps }),
    ...(Object.keys(choiceChanges(baseKnowledgeBaseIds, knowledgeBaseIds)).length > 0 && { knowledgeBaseIds }),
    ...(Object.keys(choiceChanges(data.disabledTools, disabledTools)).length > 0 && { disabledTools }),
    ...(skillUpdates.length > 0 && { skillUpdates }),
    ...(permissionMode !== data.permissionMode && { permissionMode }),
    ...(quietHoursChanged && quietHoursValid && { quietHours })
  }
  const updateSelection = (field: 'mcps' | 'knowledgeBaseIds' | 'disabledTools' | 'skills', ids: string[]) => {
    const latest = dataRef.current
    if (!latest) return
    const base =
      field === 'skills'
        ? enabledSkillIds(latest)
        : field === 'knowledgeBaseIds'
          ? (latest.knowledgeBaseIds ?? [])
          : latest[field]
    setDraft((current) => ({
      ...current,
      [field]: choiceChanges(base, ids)
    }))
  }
  const updateQuietHours = (changes: Partial<PaQuietHours>) => {
    setDraft((current) => ({
      ...current,
      quietHours: { ...(current.quietHours ?? baseQuietHours), ...changes }
    }))
  }
  const save = () => {
    if (busy || !Object.keys(patch).length || (quietHoursChanged && !quietHoursValid)) return
    const submitted = draft
    void run(async () => {
      setSaveFailed(false)
      try {
        const saved = await trigger({ body: patch })
        dataRef.current = saved
        await mutate(saved, { revalidate: false })
        // An installation can finish during the request. Keep edits made after Save was clicked.
        setDraft((current) => ({
          mcps: unsavedChoices(current.mcps, submitted.mcps),
          knowledgeBaseIds: unsavedChoices(current.knowledgeBaseIds, submitted.knowledgeBaseIds),
          disabledTools: unsavedChoices(current.disabledTools, submitted.disabledTools),
          skills: unsavedChoices(current.skills, submitted.skills),
          permissionMode: current.permissionMode === submitted.permissionMode ? undefined : current.permissionMode,
          quietHours: quietHoursEqual(current.quietHours, submitted.quietHours) ? undefined : current.quietHours
        }))
      } catch {
        setSaveFailed(true)
      }
    })
  }
  const permissionLabel = t('library.config.agent.field.permission_mode.label')

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <fieldset disabled={busy || isRefreshing} className="contents">
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3">
          <span className="font-medium text-sm">{permissionLabel}</span>
          <PermissionModeSelect
            cards={permissionCards}
            value={permissionMode}
            onValueChange={(mode) => {
              if (mode !== 'plan') setDraft((current) => ({ ...current, permissionMode: mode }))
            }}
            portalContainer={portalContainer}
            ariaLabel={permissionLabel}
            scopeName={t('personal_assistant.shared_settings.title')}
            standalone
            compact
            triggerClassName="w-auto"
            t={t}
          />
        </div>
        <Tabs
          value={tab}
          className="flex min-h-0 flex-1 flex-col"
          onValueChange={(nextTab) => {
            if (tab === 'memory' && nextTab !== 'memory' && memoryFile) {
              void (memoryPanelRef.current?.confirmLeave() ?? Promise.resolve(true)).then((leave) => {
                if (leave) {
                  setMemoryFile(null)
                  setTab(nextTab)
                }
              })
              return
            }
            setTab(nextTab)
          }}>
          <TabsList
            aria-label={t('personal_assistant.shared_settings.title')}
            className="w-fit max-w-full shrink-0 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [&>*]:shrink-0">
            <TabsTrigger value="mcp">{t('library.config.dialogs.edit.page.mcp')}</TabsTrigger>
            <TabsTrigger value="knowledge">{t('title.knowledge')}</TabsTrigger>
            <TabsTrigger value="skills">{t('library.config.agent.section.tools.tab.skills')}</TabsTrigger>
            <TabsTrigger value="tools">{t('library.config.agent.section.tools.tab.tools')}</TabsTrigger>
            {agentId ? (
              <TabsTrigger value="channels">{t('library.config.dialogs.edit.page.channels')}</TabsTrigger>
            ) : null}
            {agentId ? (
              <TabsTrigger value="memory">{t('personal_assistant.shared_settings.memory_tab')}</TabsTrigger>
            ) : null}
            <TabsTrigger value="quiet-hours">{t('personal_assistant.quiet_hours.tab')}</TabsTrigger>
            <TabsTrigger value="projects">{t('title.projects')}</TabsTrigger>
          </TabsList>
          <ScrollArea
            className="-mx-1 mt-3 min-h-0 flex-1"
            viewportProps={{ className: 'overscroll-contain' }}
            contentProps={{ className: 'px-1 pb-1' }}>
            <TabsContent value="mcp" className="mt-0 min-w-0">
              <McpCapabilityList
                selectedIds={mcps}
                onSelectedIdsChange={(ids) => updateSelection('mcps', ids)}
                emptyLabel={t('library.config.agent.section.tools.no_mcp_bound')}
                portalContainer={portalContainer}
                disabled={busy || isRefreshing}
              />
            </TabsContent>
            <TabsContent value="knowledge" className="mt-0 min-w-0 space-y-3">
              <p className="text-xs leading-5 text-muted-foreground">
                {t('personal_assistant.shared_settings.knowledge_hint')}
              </p>
              <KnowledgeCapabilityList
                selectedIds={knowledgeBaseIds}
                onSelectedIdsChange={(ids) => updateSelection('knowledgeBaseIds', ids)}
                portalContainer={portalContainer}
                disabled={busy || isRefreshing}
              />
            </TabsContent>
            <TabsContent value="skills" className="mt-0 min-w-0">
              <SkillCatalogPicker
                mode="edit"
                skills={data.skills}
                loading={false}
                selectedIds={skills}
                onSelectedIdsChange={(ids) => updateSelection('skills', ids)}
                emptyLabel={t('library.config.agent.section.tools.no_skills_enabled')}
                portalContainer={portalContainer}
                disabled={busy || isRefreshing}
              />
            </TabsContent>
            <TabsContent value="tools" className="mt-0 min-w-0">
              <BuiltinToolsField
                agentType="pi-durable"
                disabledTools={disabledTools}
                onDisabledToolsChange={(ids) => updateSelection('disabledTools', ids)}
                hasKnowledgeScope={true}
              />
            </TabsContent>
            {agentId ? (
              <TabsContent value="channels" className="mt-0 min-w-0 space-y-5">
                <p className="text-xs leading-5 text-muted-foreground">
                  {t('personal_assistant.channels.runtime_notice')}
                </p>
                <AgentChannels
                  agentId={agentId}
                  agentType="pi-durable"
                  permissionMode={permissionMode}
                  portalContainer={portalContainer}
                />
                <Separator />
                <EventSubscriptionsSection />
              </TabsContent>
            ) : null}
            {agentId ? (
              <TabsContent value="memory" className="mt-0 min-w-0 space-y-3">
                <p className="text-xs leading-5 text-muted-foreground">
                  {t('personal_assistant.shared_settings.memory_hint')}
                </p>
                {memoryFile ? (
                  <button
                    type="button"
                    onClick={() => {
                      void (memoryPanelRef.current?.confirmLeave() ?? Promise.resolve(true)).then((leave) => {
                        if (leave) setMemoryFile(null)
                      })
                    }}
                    className="-ml-1 inline-flex w-fit items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground">
                    <ChevronLeft aria-hidden className="size-3.5 shrink-0" />
                    <span>{t('common.back')}</span>
                  </button>
                ) : null}
                <div className={cn('flex flex-col', memoryFile && 'h-80 min-h-72')}>
                  <AgentMemoryPanel
                    ref={memoryPanelRef}
                    agent={{ id: agentId, name: t('title.personal_assistant') }}
                    file={memoryFile}
                    onFileChange={setMemoryFile}
                  />
                </div>
              </TabsContent>
            ) : null}
            <TabsContent value="quiet-hours" className="mt-0 min-w-0 space-y-4">
              <div className="flex items-start justify-between gap-4">
                <div className="space-y-1">
                  <Label htmlFor={`${quietId}-enabled`} className="text-sm font-medium text-foreground">
                    {t('personal_assistant.quiet_hours.title')}
                  </Label>
                  <p className="text-xs leading-5 text-muted-foreground">
                    {t('personal_assistant.quiet_hours.description')}
                  </p>
                </div>
                <Switch
                  id={`${quietId}-enabled`}
                  checked={quietHours.enabled}
                  onCheckedChange={(checked) => updateQuietHours({ enabled: checked })}
                />
              </div>
              <div
                className={cn(
                  'flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border-subtle bg-card px-3.5 py-3',
                  !quietHours.enabled && 'opacity-60'
                )}>
                <span className="text-xs font-medium text-foreground">
                  {t('personal_assistant.quiet_hours.window')}
                </span>
                <div className="flex items-center gap-2">
                  <Input
                    id={`${quietId}-start`}
                    type="time"
                    aria-label={t('trace.startTime')}
                    value={quietHours.start}
                    disabled={!quietHours.enabled || busy || isRefreshing}
                    onChange={(event) => updateQuietHours({ start: event.target.value })}
                    className="w-28 tabular-nums"
                  />
                  <span className="text-xs text-muted-foreground">{t('personal_assistant.quiet_hours.to')}</span>
                  <Input
                    id={`${quietId}-end`}
                    type="time"
                    aria-label={t('trace.endTime')}
                    value={quietHours.end}
                    disabled={!quietHours.enabled || busy || isRefreshing}
                    onChange={(event) => updateQuietHours({ end: event.target.value })}
                    className="w-28 tabular-nums"
                  />
                </div>
              </div>
              <p className="text-xs leading-5 text-muted-foreground">
                {t('personal_assistant.quiet_hours.override_hint')}
              </p>
            </TabsContent>
            <TabsContent value="projects" className="mt-0 min-w-0">
              {tab === 'projects' ? <ProjectsSettingsSection disabled={busy || isRefreshing} /> : null}
            </TabsContent>
          </ScrollArea>
        </Tabs>
      </fieldset>
      <div className="flex shrink-0 flex-col gap-2 border-t border-border-subtle pt-3">
        {saveFailed && <Alert type="error" message={t('personal_assistant.shared_settings.save_error')} />}
        <Button
          size="sm"
          className="self-end"
          disabled={busy || isRefreshing || !Object.keys(patch).length || (quietHoursChanged && !quietHoursValid)}
          onClick={save}>
          {t('common.save')}
        </Button>
      </div>
    </div>
  )
}

export function AssistantSettingsDialog({
  open,
  onOpenChange,
  agentId,
  initialTab
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  agentId?: string
  initialTab?: string
}) {
  const { t } = useTranslation()
  const [dialogContent, setDialogContent] = useState<HTMLDivElement | null>(null)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const confirmCloseRef = useRef<(() => Promise<boolean>) | null>(null)

  async function run(action: () => Promise<void>) {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    try {
      await action()
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  function handleOpenChange(nextOpen: boolean) {
    if (busyRef.current) return
    if (!nextOpen && confirmCloseRef.current) {
      void confirmCloseRef.current().then((leave) => {
        if (leave) onOpenChange(false)
      })
      return
    }
    onOpenChange(nextOpen)
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        ref={setDialogContent}
        size="lg"
        className="flex h-[min(680px,86dvh)] max-h-[calc(100dvh-2rem)] flex-col"
        guardDismiss={busy}
        showCloseButton={!busy}
        closeLabel={t('common.close')}>
        <DialogHeader className="shrink-0">
          <DialogTitle>{t('personal_assistant.shared_settings.title')}</DialogTitle>
          <DialogDescription>{t('personal_assistant.shared_settings.scope')}</DialogDescription>
        </DialogHeader>
        <div className="flex min-h-0 flex-1 flex-col">
          <SharedAssistantSettings
            busy={busy}
            run={run}
            portalContainer={dialogContent}
            agentId={agentId}
            initialTab={initialTab}
            confirmCloseRef={confirmCloseRef}
          />
        </div>
      </DialogContent>
    </Dialog>
  )
}
