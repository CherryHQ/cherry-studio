import { BookOpen, Check, ChevronRight, Folder, MessageSquare, Plug, Plus, SlidersHorizontal } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ScrollArea } from '@cherrystudio/ui'
import { WorkspaceCreateDialog } from '@renderer/components/resourceCatalog/dialogs/workspace'
import { dataApiService } from '@renderer/data/DataApiService'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import type { AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'
import type { ProjectScope } from '@shared/data/api/schemas/personalAssistant'

const STARTER_SUGGESTIONS = [
  {
    labelKey: 'personal_assistant.suggestion.research_project.label',
    promptKey: 'personal_assistant.suggestion.research_project.prompt'
  },
  {
    labelKey: 'personal_assistant.suggestion.plan_routine.label',
    promptKey: 'personal_assistant.suggestion.plan_routine.prompt'
  },
  {
    labelKey: 'personal_assistant.suggestion.draft_document.label',
    promptKey: 'personal_assistant.suggestion.draft_document.prompt'
  },
  {
    labelKey: 'personal_assistant.suggestion.weekly_summary.label',
    promptKey: 'personal_assistant.suggestion.weekly_summary.prompt'
  }
] as const

export interface PersonalAssistantWelcomeBubbleProps {
  scopes?: readonly ProjectScope[]
  userWorkspaces: readonly AgentWorkspaceEntity[]
  showProjectOnboarding: boolean
  selectedWorkspaceIds: readonly string[]
  enablingProjects: boolean
  onToggleWorkspace: (workspaceId: string) => void
  onEnableSelectedProjects: () => void
  onSkipProjectOnboarding: () => void
  onProjectCreated: () => Promise<void>
  mcpCount: number
  knowledgeCount: number
  channelCount: number
  quietHoursEnabled: boolean
  onOpenSettings: (tab: string) => void
  onSelectPrompt: (prompt: string) => void
}

export function PersonalAssistantWelcomeBubble({
  scopes,
  userWorkspaces,
  showProjectOnboarding,
  selectedWorkspaceIds,
  enablingProjects,
  onToggleWorkspace,
  onEnableSelectedProjects,
  onSkipProjectOnboarding,
  onProjectCreated,
  mcpCount,
  knowledgeCount,
  channelCount,
  quietHoursEnabled,
  onOpenSettings,
  onSelectPrompt
}: PersonalAssistantWelcomeBubbleProps) {
  const { t } = useTranslation()
  const [createFolderOpen, setCreateFolderOpen] = useState(false)
  const activeScopes = (scopes ?? []).filter((scope) => scope.state === 'active')

  const connectorRows = [
    {
      tab: 'channels',
      icon: MessageSquare,
      title: t('personal_assistant.onboarding.connector.channels.title'),
      connected: channelCount > 0,
      status:
        channelCount > 0
          ? t('personal_assistant.onboarding.connector.channels.connected', { count: channelCount })
          : t('personal_assistant.onboarding.connector.channels.hint')
    },
    {
      tab: 'mcp',
      icon: Plug,
      title: t('personal_assistant.onboarding.connector.mcp.title'),
      connected: mcpCount > 0,
      status:
        mcpCount > 0
          ? t('personal_assistant.onboarding.connector.mcp.connected', { count: mcpCount })
          : t('personal_assistant.onboarding.connector.mcp.hint')
    },
    {
      tab: 'knowledge',
      icon: BookOpen,
      title: t('personal_assistant.onboarding.connector.knowledge.title'),
      connected: knowledgeCount > 0,
      status:
        knowledgeCount > 0
          ? t('personal_assistant.onboarding.connector.knowledge.connected', { count: knowledgeCount })
          : t('personal_assistant.onboarding.connector.knowledge.hint')
    },
    {
      tab: quietHoursEnabled ? 'quiet-hours' : 'memory',
      icon: SlidersHorizontal,
      title: t('personal_assistant.onboarding.connector.preferences.title'),
      connected: quietHoursEnabled,
      status: quietHoursEnabled
        ? t('personal_assistant.onboarding.connector.preferences.quiet_active')
        : t('personal_assistant.onboarding.connector.preferences.hint')
    }
  ] as const

  const scopeSummary =
    activeScopes.length > 0
      ? activeScopes
          .slice(0, 3)
          .map((scope) => scope.name)
          .join(' · ')
      : t('personal_assistant.onboarding.projects_empty_hint')

  return (
    <ScrollArea className="min-h-0 flex-1" viewportProps={{ className: 'overscroll-contain' }}>
      <div className="mx-auto flex w-full max-w-[var(--chat-narrow-width,42rem)] flex-col px-4 pt-8 pb-6">
        <div data-pa-welcome-bubble className="space-y-5 text-left">
          <div className="space-y-1">
            <h2 className="text-lg font-medium tracking-tight text-foreground">{t('personal_assistant.welcome')}</h2>
            <p className="text-sm text-muted-foreground">{t('personal_assistant.welcome_hint')}</p>
          </div>

          {showProjectOnboarding ? (
            <section
              aria-label={t('personal_assistant.onboarding.projects_title')}
              className="rounded-xl border border-border-subtle bg-card p-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="space-y-0.5">
                  <h3 className="text-sm font-medium text-foreground">
                    {t('personal_assistant.onboarding.projects_title')}
                  </h3>
                  <p className="text-xs leading-5 text-muted-foreground">
                    {t('personal_assistant.onboarding.projects_hint')}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={enablingProjects}
                  onClick={() => setCreateFolderOpen(true)}
                  className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground">
                  <Plus aria-hidden className="size-3.5 shrink-0" />
                  <span>{t('personal_assistant.onboarding.add_folder')}</span>
                </Button>
              </div>
              <div className="mt-3 flex flex-wrap gap-1.5">
                {userWorkspaces.map((workspace) => {
                  const isSelected = selectedWorkspaceIds.includes(workspace.id)
                  return (
                    <button
                      key={workspace.id}
                      type="button"
                      aria-pressed={isSelected}
                      disabled={enablingProjects}
                      onClick={() => onToggleWorkspace(workspace.id)}
                      className={cn(
                        'inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs transition-colors',
                        isSelected
                          ? 'border-border-selected bg-muted font-medium text-foreground'
                          : 'border-border-subtle bg-background text-muted-foreground hover:border-border hover:text-foreground'
                      )}>
                      {isSelected ? <Check aria-hidden className="size-3 shrink-0 text-foreground" /> : null}
                      <span className="max-w-44 truncate">{workspace.name}</span>
                    </button>
                  )
                })}
              </div>
              <div className="mt-3 flex items-center justify-end gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={enablingProjects}
                  onClick={onSkipProjectOnboarding}>
                  {t('personal_assistant.onboarding.skip')}
                </Button>
                <Button
                  type="button"
                  variant="emphasis"
                  size="sm"
                  disabled={enablingProjects || selectedWorkspaceIds.length === 0}
                  loading={enablingProjects}
                  onClick={onEnableSelectedProjects}>
                  {t('personal_assistant.onboarding.enable_selected')}
                </Button>
              </div>
            </section>
          ) : null}

          <div className="divide-y divide-border-subtle overflow-hidden rounded-xl border border-border-subtle bg-card">
            {!showProjectOnboarding ? (
              <div className="flex min-h-10 flex-wrap items-center justify-between gap-2 px-3.5 py-2">
                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                  <Folder aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                  <span className="shrink-0 text-sm font-medium text-foreground">
                    {activeScopes.length > 0
                      ? t('personal_assistant.onboarding.projects_connected', { count: activeScopes.length })
                      : t('personal_assistant.onboarding.projects_title')}
                  </span>
                  <span className="min-w-0 truncate text-xs text-muted-foreground">{scopeSummary}</span>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {activeScopes.length > 0 ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => onOpenSettings('projects')}
                      className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground">
                      {t('title.projects')}
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setCreateFolderOpen(true)}
                    className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground">
                    <Plus aria-hidden className="size-3.5 shrink-0" />
                    <span>{t('personal_assistant.onboarding.add_folder')}</span>
                  </Button>
                </div>
              </div>
            ) : null}

            {connectorRows.map((row) => {
              const Icon = row.icon
              return (
                <button
                  key={row.tab}
                  type="button"
                  onClick={() => onOpenSettings(row.tab)}
                  className="flex min-h-10 w-full items-center justify-between gap-3 px-3.5 py-2 text-left transition-colors hover:bg-muted/50">
                  <span className="flex min-w-0 items-center gap-2.5">
                    <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                    <span className="truncate text-sm font-medium text-foreground">{row.title}</span>
                  </span>
                  <span className="flex min-w-0 shrink items-center gap-2 text-xs text-muted-foreground">
                    {row.connected ? <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-success" /> : null}
                    <span className="truncate">{row.status}</span>
                    <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                  </span>
                </button>
              )
            })}
          </div>

          <div className="flex flex-wrap gap-2">
            {STARTER_SUGGESTIONS.map((item) => (
              <button
                key={item.labelKey}
                type="button"
                onClick={() => onSelectPrompt(t(item.promptKey))}
                className="rounded-lg border border-border-subtle px-3 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:border-border hover:bg-muted/50 hover:text-foreground">
                {t(item.labelKey)}
              </button>
            ))}
          </div>
        </div>
      </div>

      {createFolderOpen ? (
        <WorkspaceCreateDialog
          open={createFolderOpen}
          onOpenChange={setCreateFolderOpen}
          onCreated={async (workspace) => {
            try {
              await dataApiService.post('/pa/projects', { body: { workspaceId: workspace.id } })
              await onProjectCreated()
            } catch {
              toast.error(t('personal_assistant.project.save_error'))
            }
          }}
        />
      ) : null}
    </ScrollArea>
  )
}
