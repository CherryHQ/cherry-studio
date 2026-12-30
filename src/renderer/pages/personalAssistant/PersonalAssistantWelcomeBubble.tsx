import { ArrowUpRight, BookOpen, Check, Folder, MessageSquare, Plug, Plus, SlidersHorizontal } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ScrollArea } from '@cherrystudio/ui'
import { AgentAvatarGlyph } from '@renderer/components/Avatar/AssistantAvatarImage'
import { WorkspaceCreateDialog } from '@renderer/components/resourceCatalog/dialogs/workspace'
import { dataApiService } from '@renderer/data/DataApiService'
import { toast } from '@renderer/services/toast'
import type { getAgentAvatarFromConfiguration } from '@renderer/utils/agent'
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
  avatar: ReturnType<typeof getAgentAvatarFromConfiguration>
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
  avatar,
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

  const connectorTiles = [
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

  return (
    <ScrollArea className="min-h-0 flex-1" viewportProps={{ className: 'overscroll-contain' }}>
      <div className="mx-auto flex w-full max-w-[var(--chat-narrow-width,42rem)] flex-col px-4 pt-16 pb-6">
        <div className="mb-2 flex items-center gap-2 px-1">
          <span className="flex size-6 shrink-0 items-center justify-center overflow-hidden rounded-full bg-muted/60">
            <AgentAvatarGlyph avatar={avatar} size={20} className="shrink-0" />
          </span>
          <span className="text-xs font-medium text-muted-foreground">{t('title.personal_assistant')}</span>
        </div>

        <div
          data-pa-welcome-bubble
          className="space-y-4 rounded-2xl border border-border-subtle bg-card p-5 text-left shadow-xs">
          <div>
            <h2 className="text-base font-medium tracking-tight text-foreground">{t('personal_assistant.welcome')}</h2>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">{t('personal_assistant.welcome_hint')}</p>
          </div>

          <div className="space-y-2">
            <div className="text-xs font-medium text-muted-foreground">
              {t('personal_assistant.onboarding.connectors_title')}
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {connectorTiles.map((tile) => {
                const Icon = tile.icon
                return (
                  <button
                    key={tile.tab}
                    type="button"
                    onClick={() => onOpenSettings(tile.tab)}
                    className="group flex items-start justify-between gap-2.5 rounded-xl border border-border-subtle bg-background/60 px-3 py-2.5 text-left transition-colors hover:border-border hover:bg-muted/40">
                    <div className="flex min-w-0 items-start gap-2.5">
                      <span
                        aria-hidden
                        className={cn(
                          'mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg border',
                          tile.connected
                            ? 'border-success/30 bg-success/10 text-success'
                            : 'border-border-subtle bg-muted/50 text-muted-foreground'
                        )}>
                        {tile.connected ? <Check className="size-3.5" /> : <Icon className="size-3.5" />}
                      </span>
                      <div className="min-w-0">
                        <div className="truncate text-xs font-medium text-foreground">{tile.title}</div>
                        <div className="mt-0.5 line-clamp-2 text-[11px] leading-4 text-muted-foreground">
                          {tile.status}
                        </div>
                      </div>
                    </div>
                    <ArrowUpRight
                      aria-hidden
                      className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/60 transition-colors group-hover:text-foreground"
                    />
                  </button>
                )
              })}
            </div>
          </div>

          {showProjectOnboarding ? (
            <section
              aria-label={t('personal_assistant.onboarding.projects_title')}
              className="rounded-xl border border-border-subtle bg-background/60 p-3.5">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="space-y-0.5">
                  <h3 className="text-xs font-medium text-foreground">
                    {t('personal_assistant.onboarding.projects_title')}
                  </h3>
                  <p className="text-[11px] leading-4 text-muted-foreground">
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
              <div className="mt-2.5 flex flex-wrap gap-1.5">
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
                        'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors',
                        isSelected
                          ? 'border-primary bg-primary/10 font-medium text-foreground'
                          : 'border-border-subtle bg-card text-muted-foreground hover:border-border hover:text-foreground'
                      )}>
                      {isSelected ? <Check aria-hidden className="size-3 shrink-0 text-primary" /> : null}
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
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border-subtle bg-background/60 px-3 py-2 text-xs">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-muted-foreground">
                <Folder aria-hidden className="size-3.5 shrink-0" />
                {activeScopes.length > 0 ? (
                  <>
                    <span className="font-medium text-foreground">
                      {t('personal_assistant.onboarding.projects_connected', { count: activeScopes.length })}
                    </span>
                    {activeScopes.slice(0, 3).map((scope) => (
                      <span
                        key={scope.workspaceId}
                        className="max-w-32 truncate rounded-full border border-border-subtle bg-card px-2 py-0.5 text-[11px] text-foreground">
                        {scope.name}
                      </span>
                    ))}
                  </>
                ) : (
                  <span>{t('personal_assistant.onboarding.projects_empty_hint')}</span>
                )}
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
                  variant="outline"
                  size="sm"
                  onClick={() => setCreateFolderOpen(true)}
                  className="h-7 gap-1 px-2.5 text-xs">
                  <Plus aria-hidden className="size-3.5 shrink-0" />
                  <span>{t('personal_assistant.onboarding.add_folder')}</span>
                </Button>
              </div>
            </div>
          )}

          <div className="space-y-2">
            <div className="text-xs font-medium text-muted-foreground">
              {t('personal_assistant.onboarding.starters_title')}
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {STARTER_SUGGESTIONS.map((item) => (
                <button
                  key={item.labelKey}
                  type="button"
                  onClick={() => onSelectPrompt(t(item.promptKey))}
                  className="rounded-xl border border-border-subtle bg-background/60 px-3 py-2 text-left text-xs text-foreground transition-colors hover:border-border hover:bg-muted/50">
                  {t(item.labelKey)}
                </button>
              ))}
            </div>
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
