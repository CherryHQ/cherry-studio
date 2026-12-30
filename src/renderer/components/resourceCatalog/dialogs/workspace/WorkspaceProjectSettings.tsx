import { useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Button, Input, Label, Textarea } from '@cherrystudio/ui'
import { BindingRecovery } from '@renderer/components/personalAssistant/BindingRecovery'
import { useMutation, useQuery } from '@renderer/data/hooks/useDataApi'
import { toast } from '@renderer/services/toast'
import type { PermissionModeCard } from '@renderer/types/agent'
import { getPermissionModeCards } from '@renderer/utils/agent'
import { cn } from '@renderer/utils/style'
import { ErrorCode, isDataApiError } from '@shared/data/api/errors'
import type { PaPermissionMode } from '@shared/data/api/schemas/paSettings'
import type {
  ProjectPolicyOverride,
  ProjectScope,
  ResolveProjectRuleProposal,
  UpdateProject
} from '@shared/data/api/schemas/personalAssistant'

type ProjectPermissionMode = PaPermissionMode | 'inherit'

const PROJECT_PERMISSION_MODES = new Set<PaPermissionMode>(['default', 'acceptEdits', 'auto'])
const projectPermissionCards = getPermissionModeCards('pi-durable').filter(
  (card): card is PermissionModeCard & { mode: PaPermissionMode } =>
    card.mode !== 'plan' && PROJECT_PERMISSION_MODES.has(card.mode)
)

function buildNextPolicyOverride(
  baseOverride: ProjectPolicyOverride | null | undefined,
  permissionMode: ProjectPermissionMode
): ProjectPolicyOverride | null {
  if (permissionMode === 'inherit') {
    const rest: ProjectPolicyOverride = {}
    if (baseOverride?.mcps !== undefined) rest.mcps = baseOverride.mcps
    if (baseOverride?.disabledTools !== undefined) rest.disabledTools = baseOverride.disabledTools
    return Object.keys(rest).length > 0 ? rest : null
  }
  return { ...baseOverride, permissionMode }
}

/** Merge an accepted rule bullet into unsaved draft instructions so a subsequent Save keeps both. */
export function mergeAcceptedRuleIntoDraftInstructions(draftInstructions: string, acceptedRuleRaw: string): string {
  const normalized = acceptedRuleRaw.replace(/\s+/g, ' ').trim().slice(0, 500)
  if (!normalized) return draftInstructions
  const bullet = normalized.startsWith('- ') ? normalized : `- ${normalized}`
  const existingLines = draftInstructions
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (existingLines.includes(bullet) || existingLines.includes(normalized)) return draftInstructions
  const base = draftInstructions.trimEnd()
  return base ? `${base}\n${bullet}` : bullet
}

type ProjectDraft = {
  base?: ProjectScope
  instructions: string
  state?: ProjectScope['state']
  permissionMode: ProjectPermissionMode
}

export function useWorkspaceProject(workspaceId: string | undefined) {
  const { t } = useTranslation()
  const { data, error, isRefreshing, refetch } = useQuery('/pa/scopes', {
    enabled: !!workspaceId,
    swrOptions: { dedupingInterval: 0, keepPreviousData: false }
  })
  const { trigger: update } = useMutation('PUT', '/pa/projects/:workspaceId', {
    refresh: ['/pa/scopes', '/agent-workspaces', '/agent-sessions']
  })
  const { trigger: resolveProposalTrigger } = useMutation('POST', '/pa/projects/:workspaceId/proposals/:proposalId', {
    refresh: ['/pa/scopes']
  })
  const [draft, setDraft] = useState<ProjectDraft>()
  const [conflict, setConflict] = useState(false)
  const [resolvingProposalId, setResolvingProposalId] = useState<string | null>(null)
  useEffect(() => {
    setDraft(undefined)
    setConflict(false)
    setResolvingProposalId(null)
  }, [workspaceId])

  const latest = data?.find((scope) => scope.workspaceId === workspaceId)
  // Keep the revision the user edited, even when another window refreshes the shared cache.
  const { base, instructions, state, permissionMode } = draft ?? {
    base: latest,
    instructions: latest?.instructions ?? '',
    state: latest?.state,
    permissionMode: latest?.policyOverride?.permissionMode ?? 'inherit'
  }
  const instructionsChanged = base ? instructions !== base.instructions : !!instructions.trim()
  const stateChanged = state !== base?.state
  const policyChanged = permissionMode !== (base?.policyOverride?.permissionMode ?? 'inherit')
  const dirty = base ? instructionsChanged || stateChanged || policyChanged : instructionsChanged
  const stale = conflict || (dirty && base?.revision !== latest?.revision)
  const edit = (patch: Partial<Pick<ProjectDraft, 'instructions' | 'state' | 'permissionMode'>>) =>
    setDraft({ base, instructions, state, permissionMode, ...patch })

  const save = async (name?: string) => {
    if (!workspaceId || !dirty || stale) return false
    const body: UpdateProject = { expectedRevision: base?.revision ?? 0 }
    if (instructionsChanged) body.instructions = instructions
    if (stateChanged) body.state = state
    if (policyChanged) body.policyOverride = buildNextPolicyOverride(base?.policyOverride, permissionMode)
    if (name) body.name = name

    try {
      const saved = await update({ params: { workspaceId }, body })
      setDraft({
        base: saved,
        instructions: saved.instructions,
        state: saved.state,
        permissionMode: saved.policyOverride?.permissionMode ?? 'inherit'
      })
      return true
    } catch (err) {
      if (isDataApiError(err) && err.code === ErrorCode.CONFLICT) {
        setConflict(true)
        await refetch()
      } else {
        toast.error(t('personal_assistant.project.save_error'))
      }
      return false
    }
  }

  const resolve = (keepEdits: boolean) => {
    if (!latest) return
    setDraft({
      base: latest,
      instructions: keepEdits && instructionsChanged ? instructions : latest.instructions,
      state: keepEdits && stateChanged ? state : latest.state,
      permissionMode: keepEdits && policyChanged ? permissionMode : (latest.policyOverride?.permissionMode ?? 'inherit')
    })
    setConflict(false)
  }

  const resolveProposal = async (proposalId: string, body: ResolveProjectRuleProposal) => {
    if (!workspaceId || resolvingProposalId) return false
    setResolvingProposalId(proposalId)
    try {
      const saved = await resolveProposalTrigger({ params: { workspaceId, proposalId }, body })
      setDraft((current) => {
        if (!current) {
          return {
            base: saved,
            instructions: saved.instructions,
            state: saved.state,
            permissionMode: saved.policyOverride?.permissionMode ?? 'inherit'
          }
        }
        const prevBase = current.base
        const curInstructionsChanged = prevBase
          ? current.instructions !== prevBase.instructions
          : !!current.instructions.trim()
        const curStateChanged = current.state !== prevBase?.state
        const curPolicyChanged = current.permissionMode !== (prevBase?.policyOverride?.permissionMode ?? 'inherit')
        const acceptedRule =
          body.action === 'accept'
            ? (body.ruleText ?? prevBase?.ruleProposals?.find((item) => item.id === proposalId)?.proposedRule ?? '')
            : ''
        return {
          base: saved,
          instructions: curInstructionsChanged
            ? body.action === 'accept'
              ? mergeAcceptedRuleIntoDraftInstructions(current.instructions, acceptedRule)
              : current.instructions
            : saved.instructions,
          state: curStateChanged ? current.state : saved.state,
          permissionMode: curPolicyChanged
            ? current.permissionMode
            : (saved.policyOverride?.permissionMode ?? 'inherit')
        }
      })
      return true
    } catch (err) {
      if (isDataApiError(err) && err.code === ErrorCode.CONFLICT) {
        setConflict(true)
        await refetch()
      } else {
        toast.error(t('personal_assistant.project.save_error'))
      }
      return false
    } finally {
      setResolvingProposalId(null)
    }
  }

  return {
    latest,
    instructions,
    state,
    permissionMode,
    dirty,
    stale,
    edit,
    save,
    resolve,
    resolveProposal,
    resolvingProposalId,
    error,
    loading: !data || (isRefreshing && !draft && !resolvingProposalId),
    refetch
  }
}

interface WorkspaceProjectSettingsProps {
  workspaceId?: string
  project: ReturnType<typeof useWorkspaceProject>
  disabled: boolean
  onResolve: (keepEdits: boolean) => void
}

export function WorkspaceProjectSettings({ workspaceId, project, disabled, onResolve }: WorkspaceProjectSettingsProps) {
  const { t } = useTranslation()
  const inputId = useId()
  const permissionLabelId = useId()
  const proposalsLabelId = useId()
  const [proposalDrafts, setProposalDrafts] = useState<Record<string, string>>({})
  useEffect(() => {
    setProposalDrafts({})
  }, [workspaceId])
  const stateLabels = {
    active: t('personal_assistant.project.state.active'),
    paused: t('personal_assistant.project.state.paused'),
    archived: t('personal_assistant.project.state.archived')
  }
  const {
    latest,
    instructions,
    state,
    permissionMode,
    stale,
    edit,
    resolveProposal,
    resolvingProposalId,
    error,
    loading,
    refetch
  } = project

  return (
    <section className="space-y-2 border-border-subtle border-t pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-sm">{t('title.personal_assistant')}</span>
        {state && !loading && !error ? (
          <div className="flex flex-wrap items-center gap-1">
            <span className="mr-1 text-muted-foreground text-xs">{stateLabels[state]}</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled || stale}
              onClick={() => edit({ state: state === 'active' ? 'paused' : 'active' })}>
              {state === 'archived'
                ? t('personal_assistant.project.restore')
                : state === 'paused'
                  ? t('personal_assistant.project.resume')
                  : t('personal_assistant.project.pause')}
            </Button>
            {state !== 'archived' ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={disabled || stale}
                onClick={() => edit({ state: 'archived' })}>
                {t('personal_assistant.project.archive')}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      {error ? (
        <div role="alert" className="flex items-center justify-between text-error text-xs">
          {t('personal_assistant.project.load_error')}
          <Button type="button" variant="ghost" size="sm" onClick={() => void refetch()}>
            {t('common.retry')}
          </Button>
        </div>
      ) : loading ? (
        <p className="text-muted-foreground text-xs">{t('common.loading')}</p>
      ) : (
        <>
          <Label htmlFor={inputId}>{t('personal_assistant.project.instructions')}</Label>
          <Textarea.Input
            id={inputId}
            rows={3}
            className="max-h-40 min-h-20"
            disabled={disabled}
            value={instructions}
            onValueChange={(value) => edit({ instructions: value })}
          />
          {latest ? (
            <div className="space-y-1.5 pt-1">
              <Label id={permissionLabelId}>{t('personal_assistant.project.permission_mode')}</Label>
              <div role="group" aria-labelledby={permissionLabelId} className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  aria-pressed={permissionMode === 'inherit'}
                  disabled={disabled || stale}
                  onClick={() => edit({ permissionMode: 'inherit' })}
                  className={cn(
                    'rounded-lg border px-2.5 py-1 text-xs transition-colors disabled:pointer-events-none disabled:opacity-50',
                    permissionMode === 'inherit'
                      ? 'border-primary bg-primary/10 font-medium text-foreground'
                      : 'border-border-subtle bg-background text-muted-foreground hover:border-border hover:text-foreground'
                  )}>
                  {t('personal_assistant.project.permission_inherit')}
                </button>
                {projectPermissionCards.map((card) => {
                  const active = permissionMode === card.mode
                  return (
                    <button
                      key={card.mode}
                      type="button"
                      aria-pressed={active}
                      disabled={disabled || stale}
                      onClick={() => edit({ permissionMode: card.mode })}
                      className={cn(
                        'rounded-lg border px-2.5 py-1 text-xs transition-colors disabled:pointer-events-none disabled:opacity-50',
                        active
                          ? 'border-primary bg-primary/10 font-medium text-foreground'
                          : 'border-border-subtle bg-background text-muted-foreground hover:border-border hover:text-foreground'
                      )}>
                      {t(card.titleKey, card.titleFallback)}
                    </button>
                  )
                })}
              </div>
            </div>
          ) : null}
          {workspaceId && latest?.ruleProposals?.length ? (
            <div role="region" aria-labelledby={proposalsLabelId} className="space-y-2 pt-2">
              <Label id={proposalsLabelId}>{t('personal_assistant.project.proposals_title')}</Label>
              <div className="space-y-2">
                {latest.ruleProposals.map((proposal) => {
                  const value = proposalDrafts[proposal.id] ?? proposal.proposedRule
                  const sourceLabel =
                    proposal.source === 'steer'
                      ? t('personal_assistant.project.proposal_source_steer')
                      : t('personal_assistant.project.proposal_source_denied')
                  const busy = disabled || resolvingProposalId !== null
                  return (
                    <div
                      key={proposal.id}
                      className="space-y-2 rounded-lg border border-border-subtle bg-background-subtle/50 p-2.5">
                      <Badge variant="secondary" className="text-[11px]">
                        {sourceLabel}
                      </Badge>
                      <Input
                        aria-label={sourceLabel}
                        className="h-8 text-xs"
                        disabled={busy}
                        value={value}
                        onChange={(event) =>
                          setProposalDrafts((current) => ({ ...current, [proposal.id]: event.target.value }))
                        }
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') event.preventDefault()
                        }}
                      />
                      <div className="flex flex-wrap items-center justify-end gap-1.5">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          onClick={() => {
                            void resolveProposal(proposal.id, { action: 'dismiss' }).then((ok) => {
                              if (!ok) return
                              setProposalDrafts((current) => {
                                const { [proposal.id]: _, ...rest } = current
                                return rest
                              })
                            })
                          }}>
                          {t('personal_assistant.project.proposal_dismiss')}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={busy || stale || !value.trim()}
                          onClick={() => {
                            void resolveProposal(proposal.id, {
                              action: 'accept',
                              ruleText: value.trim(),
                              expectedRevision: latest.revision
                            }).then((ok) => {
                              if (!ok) return
                              setProposalDrafts((current) => {
                                const { [proposal.id]: _, ...rest } = current
                                return rest
                              })
                            })
                          }}>
                          {t('personal_assistant.project.proposal_accept')}
                        </Button>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          ) : null}
          {latest?.binding === 'needs_repair' ? (
            workspaceId ? (
              <BindingRecovery workspaceId={workspaceId} onReady={() => void refetch()} />
            ) : (
              <p className="text-warning text-xs">{t('personal_assistant.project.binding_unavailable')}</p>
            )
          ) : null}
          {state === 'archived' ? (
            <p className="text-muted-foreground text-xs">{t('personal_assistant.project.archived_help')}</p>
          ) : null}
          {stale ? (
            <div role="alert" className="space-y-1 rounded-lg bg-background-subtle p-2 text-xs">
              <p>{t('personal_assistant.project.conflict')}</p>
              {latest && !disabled ? (
                <>
                  <p className="wrap-anywhere">
                    {t('personal_assistant.project.latest_name')} · {latest.name} ({stateLabels[latest.state]})
                  </p>
                  <p className="whitespace-pre-wrap wrap-anywhere">
                    {t('personal_assistant.project.latest_instructions')} ·{' '}
                    {latest.instructions || t('personal_assistant.project.no_instructions')}
                  </p>
                  <div className="flex flex-wrap gap-1">
                    <Button type="button" variant="outline" size="sm" onClick={() => onResolve(false)}>
                      {t('personal_assistant.project.use_latest')}
                    </Button>
                    <Button type="button" variant="outline" size="sm" onClick={() => onResolve(true)}>
                      {t('personal_assistant.project.keep_edits')}
                    </Button>
                  </div>
                </>
              ) : (
                <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => void refetch()}>
                  {t('common.retry')}
                </Button>
              )}
            </div>
          ) : null}
        </>
      )}
    </section>
  )
}
