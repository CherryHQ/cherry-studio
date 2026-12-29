import { type Dispatch, type SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useForm, type UseFormReturn, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'

import { Button, FormField, FormItem, Switch, Textarea } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { loggerService } from '@logger'
import { AgentChannels } from '@renderer/components/channel/AgentChannels'
import { DiscardChangesDialog } from '@renderer/components/DiscardChangesDialog'
import type { ModelSelectorFilter } from '@renderer/components/ModelSelector'
import { PermissionModeSelect } from '@renderer/components/PermissionModeOption'
import { SkillCatalogPicker } from '@renderer/components/resourceCatalog/dialogs/skill'
import { useInvalidateCache } from '@renderer/data/hooks/useDataApi'
import { useChannels } from '@renderer/hooks/agent/useChannels'
import { useAgentTasks } from '@renderer/hooks/agent/useTasks'
import { useAgentMutationsById } from '@renderer/hooks/resourceCatalog'
import { useCloseConversationTabs } from '@renderer/hooks/tab'
import { useCloseBeforeAction } from '@renderer/hooks/useCloseBeforeAction'
import { useKnowledgeBases } from '@renderer/hooks/useKnowledgeBase'
import { useMcpServers } from '@renderer/hooks/useMcpServer'
import { useProviders } from '@renderer/hooks/useProvider'
import { useInstalledSkills, useReconcileSkillsOnOpen } from '@renderer/hooks/useSkills'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { AgentDetail } from '@renderer/types/resourceCatalog'
import { getAgentAvatarFromConfiguration, getPermissionModeCards } from '@renderer/utils/agent'
import {
  type AgentFormState,
  type AgentLanguageMode,
  applyAgentFormPatch,
  buildInitialAgentFormState,
  diffAgentSaveIntent
} from '@shared/ai/agentForm'
import type { AgentPromptOverrides } from '@shared/ai/agentPromptSections'
import { AGENT_RUNTIME_CAPABILITIES } from '@shared/ai/agentRuntimeCapabilities'
import { BUILTIN_AGENT_ROLE, isSealedBuiltinAgentRole } from '@shared/ai/builtinAgent'
import { LEGACY_DSH_TOOL_PREFIX } from '@shared/ai/retiredAgentRuntime'
import type { AgentPermissionMode, UpdateAgentDto } from '@shared/data/api/schemas/agents'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import { isUniqueModelId, parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'
import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import type { AgentMemoryFileKey } from '@shared/ipc/schemas/agent'
import type { InstalledSkill } from '@shared/types/skill'
import { isBrowserMcpServer } from '@shared/utils/mcp'
import { isExternalCliProvider } from '@shared/utils/provider'

import { AgentAvatarPicker } from '../components/AgentAvatarPicker'
import { getPromptBlockTitleKey, AgentPromptField } from '../components/AgentPromptField'
import { getAgentBuiltinTools } from '../components/builtinTools'
import { BuiltinToolsField } from '../components/BuiltinToolsField'
import {
  EditDialogPageShell,
  EditIdentityHeader,
  SettingsLinkButton,
  settingsPillClassName,
  SettingsRow,
  SettingsSection
} from '../components/EditDialogPages'
import {
  CompactModelField,
  type EditDialogBaseProps,
  type ModelLabels,
  useDebouncedAutoSave
} from '../components/EditDialogShared'
import { KnowledgeCapabilityList } from '../components/KnowledgeCapabilityList'
import { McpCapabilityList } from '../components/McpCapabilityList'
import { ReplyLanguageSelect } from '../components/ReplyLanguageSelect'
import { AgentMemoryPanel, type AgentMemoryPanelHandle, MEMORY_FILE_LABEL_KEYS } from './AgentMemoryPanel'
import { AgentTasksPage } from './AgentTasksPage'
import { countSummary, type EditPage, type EditSubPage, resolveInitialEditPage } from './editPages'

export type AgentEditDialogProps = EditDialogBaseProps & {
  resource: AgentDetail | null
  isModelDisabled?: ModelSelectorFilter
  sessionId?: string
}

type AgentEditFormValues = {
  avatar: string
  name: string
  description: string
  modelId: UniqueModelId | null
  planModelId: UniqueModelId | ''
  smallModelId: UniqueModelId | ''
  instructions: string
  mcps: string[]
  knowledgeBaseIds: string[]
  skillIds: string[]
  disabledTools: string[]
  permissionMode: string
  bootstrapDisabled: boolean
  envVarsText: string
  languageMode: AgentLanguageMode
  languageCustom: string
  claudeCodeNativePromptEnabled: boolean
  promptOverrides: AgentPromptOverrides
}

const logger = loggerService.withContext('AgentEditDialog')

/** Sub-pages this Agent offers; capabilities its runtime lacks (or a sealed role locks) have none. */
function agentSubPages(resource: AgentDetail): Set<EditSubPage> {
  const caps = AGENT_RUNTIME_CAPABILITIES[resource.type]
  const sealedSkills = isSealedBuiltinAgentRole(resource.configuration?.builtin_role)
  return new Set<EditSubPage>([
    'prompt',
    'tools',
    'memory',
    'channels',
    'tasks',
    ...(caps.skills && !sealedSkills ? (['skills'] as const) : []),
    ...(caps.knowledgeBases ? (['knowledge'] as const) : []),
    ...(caps.mcp ? (['mcp'] as const) : [])
  ])
}

function defaultValuesForAgent(resource: AgentDetail): AgentEditFormValues {
  const form = buildInitialAgentFormState(resource)
  return {
    avatar: form.avatar || '🤖',
    name: form.name,
    description: form.description,
    modelId: form.model || null,
    planModelId: form.planModel,
    smallModelId: form.smallModel,
    instructions: form.instructions,
    mcps: [...form.mcps],
    knowledgeBaseIds: [...form.knowledgeBaseIds],
    skillIds: [...form.skillIds],
    disabledTools: [...form.disabledTools],
    permissionMode: form.permissionMode,
    bootstrapDisabled: form.bootstrapDisabled,
    envVarsText: form.envVarsText,
    languageMode: form.languageMode,
    languageCustom: form.languageCustom,
    claudeCodeNativePromptEnabled: form.claudeCodeNativePromptEnabled,
    promptOverrides: form.promptOverrides
  }
}

function modelLabelsForAgent(resource: AgentDetail): ModelLabels {
  return {
    modelId: resource.modelName ?? null,
    planModelId: resource.planModel ?? null,
    smallModelId: resource.smallModel ?? null,
    contextCompressModelId: null
  }
}

function buildAgentFormState(baseline: AgentFormState, values: AgentEditFormValues): AgentFormState {
  return {
    ...baseline,
    avatar: values.avatar,
    name: values.name,
    description: values.description,
    model: values.modelId ?? '',
    planModel: values.planModelId || '',
    smallModel: values.smallModelId || '',
    instructions: values.instructions,
    mcps: [...values.mcps],
    knowledgeBaseIds: [...values.knowledgeBaseIds],
    skillIds: [...values.skillIds],
    disabledTools: [...values.disabledTools],
    permissionMode: values.permissionMode,
    bootstrapDisabled: values.bootstrapDisabled,
    envVarsText: values.envVarsText,
    languageMode: values.languageMode,
    languageCustom: values.languageCustom,
    claudeCodeNativePromptEnabled: values.claudeCodeNativePromptEnabled,
    promptOverrides: values.promptOverrides
  }
}

function serializeAgentSaveAttempt(values: AgentEditFormValues, payload: UpdateAgentDto): string {
  return JSON.stringify({ values, payload })
}

function advanceAgentFormBaseline(
  latest: AgentFormState,
  submitted: AgentFormState,
  payload: UpdateAgentDto
): AgentFormState {
  const next = { ...latest }
  const hasOwn = (value: object, key: PropertyKey) => Object.prototype.hasOwnProperty.call(value, key)

  if (hasOwn(payload, 'name')) next.name = submitted.name
  if (hasOwn(payload, 'description')) next.description = submitted.description
  if (hasOwn(payload, 'model')) next.model = submitted.model
  if (hasOwn(payload, 'planModel')) next.planModel = submitted.planModel
  if (hasOwn(payload, 'smallModel')) next.smallModel = submitted.smallModel
  if (hasOwn(payload, 'instructions')) next.instructions = submitted.instructions
  if (hasOwn(payload, 'mcps')) next.mcps = [...submitted.mcps]
  if (hasOwn(payload, 'knowledgeBaseIds')) next.knowledgeBaseIds = [...submitted.knowledgeBaseIds]
  if (hasOwn(payload, 'skillUpdates')) next.skillIds = [...submitted.skillIds]
  if (hasOwn(payload, 'disabledTools')) next.disabledTools = [...submitted.disabledTools]

  const configuration = payload.configuration
  if (configuration) {
    if (hasOwn(configuration, 'avatar')) next.avatar = submitted.avatar
    if (hasOwn(configuration, 'permission_mode')) next.permissionMode = submitted.permissionMode
    if (hasOwn(configuration, 'bootstrap_disabled')) next.bootstrapDisabled = submitted.bootstrapDisabled
    if (hasOwn(configuration, 'env_vars')) next.envVarsText = submitted.envVarsText
    if (hasOwn(configuration, 'language')) {
      next.languageMode = submitted.languageMode
      next.languageCustom = submitted.languageCustom
    }
    if (hasOwn(configuration, 'claude_code_native_prompt_enabled'))
      next.claudeCodeNativePromptEnabled = submitted.claudeCodeNativePromptEnabled
    if (hasOwn(configuration, 'prompt_overrides')) next.promptOverrides = { ...submitted.promptOverrides }
  }

  return next
}

function syncAgentFormState(form: UseFormReturn<AgentEditFormValues>, next: AgentFormState) {
  form.setValue('modelId', next.model || null, { shouldDirty: true })
  form.setValue('planModelId', next.planModel, { shouldDirty: true })
  form.setValue('smallModelId', next.smallModel, { shouldDirty: true })
  form.setValue('mcps', next.mcps, { shouldDirty: true })
  form.setValue('knowledgeBaseIds', next.knowledgeBaseIds, { shouldDirty: true })
  form.setValue('skillIds', next.skillIds, { shouldDirty: true })
  form.setValue('disabledTools', next.disabledTools, { shouldDirty: true })
  form.setValue('permissionMode', next.permissionMode, { shouldDirty: true })
  form.setValue('bootstrapDisabled', next.bootstrapDisabled, { shouldDirty: true })
  form.setValue('languageMode', next.languageMode, { shouldDirty: true })
  form.setValue('languageCustom', next.languageCustom, { shouldDirty: true })
}

export function AgentEditDialog({
  resource,
  open,
  onOpenChange,
  modelFilter,
  isModelDisabled,
  sessionId,
  initialTab
}: AgentEditDialogProps) {
  if (!resource) return null

  return (
    <AgentEditDialogContent
      resource={resource}
      open={open}
      onOpenChange={onOpenChange}
      modelFilter={modelFilter}
      isModelDisabled={isModelDisabled}
      initialTab={initialTab}
      sessionId={sessionId}
    />
  )
}

function AgentEditDialogContent({
  resource,
  open,
  onOpenChange,
  modelFilter,
  isModelDisabled,
  sessionId,
  initialTab
}: Omit<AgentEditDialogProps, 'resource'> & { resource: AgentDetail }) {
  const { t } = useTranslation()
  const subPages = useMemo(() => agentSubPages(resource), [resource])
  const [page, setPage] = useState<EditPage>(() => resolveInitialEditPage('agent', initialTab, subPages))
  // The System Prompt page opens one block of the prompt as a page of its own.
  const [promptSection, setPromptSection] = useState<string | null>(null)
  const [memoryFile, setMemoryFile] = useState<AgentMemoryFileKey | null>(null)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const memoryPanelRef = useRef<AgentMemoryPanelHandle>(null)
  const [avatarSrc, setAvatarSrc] = useState(resource.avatarSrc)
  const [dialogContentElement, setDialogContentElement] = useState<HTMLDivElement | null>(null)
  const [modelLabels, setModelLabels] = useState<ModelLabels>(() => modelLabelsForAgent(resource))
  const [formBaseline, setFormBaseline] = useState<AgentFormState>(() => buildInitialAgentFormState(resource))
  const formBaselineRef = useRef(formBaseline)
  // Tiers auto-cleared by a temporary cross-route primary switch, kept so
  // switching back to a compatible primary before the autosave flushes
  // restores the tier instead of persisting an unintended clear. The stash is
  // the user's latest tier selection at detour time, so it stays valid when an
  // in-flight save submitted *before* the detour lands during it and advances
  // the baseline to some other tier — baseline equality cannot tell that from
  // a flushed clear. Instead `persist` invalidates the stash only when a save
  // submitted *while the stash existed* actually flushes the tier clear.
  const autoClearedTiersRef = useRef<
    Partial<Record<'planModel' | 'smallModel', { id: UniqueModelId; label: string | null }>>
  >({})
  const failedSaveKeyRef = useRef<string | null>(null)
  const [baselineSkillAgentId, setBaselineSkillAgentId] = useState<string | null>(null)
  const defaultValues = useMemo(() => defaultValuesForAgent(resource), [resource])
  // Validate as the user types so an emptied name shows its required message.
  const form = useForm<AgentEditFormValues>({ defaultValues, mode: 'onChange' })
  const values = form.watch()
  const replaceFormBaseline = useCallback((next: AgentFormState) => {
    formBaselineRef.current = next
    setFormBaseline(next)
  }, [])
  const { providers: providerList } = useProviders(undefined, { enabled: open })
  const providers = useMemo(() => (Array.isArray(providerList) ? providerList : []), [providerList])
  const providerById = useMemo(() => new Map(providers.map((p) => [p.id, p])), [providers])
  const tierFilter = useCallback(
    (model: Model, provider?: Provider) => {
      if (modelFilter && !modelFilter(model, provider)) return false
      if (!provider) return true
      const primaryId = form.getValues('modelId') ?? ''
      if (!primaryId || !isUniqueModelId(primaryId)) return true
      const primaryProvider = providerById.get(parseUniqueModelId(primaryId).providerId)
      if (!primaryProvider) return true
      // Subscription (external-cli) primaries pin off-provider tiers to the
      // primary; gateway primaries cannot route subscription tiers (400).
      if (isExternalCliProvider(primaryProvider)) return provider.id === primaryProvider.id
      return !isExternalCliProvider(provider)
    },
    [form, modelFilter, providerById]
  )
  const patchAgentForm = useCallback(
    (patch: Partial<AgentFormState>) => {
      const baseline = formBaselineRef.current
      const current = buildAgentFormState(baseline, form.getValues())
      const next = applyAgentFormPatch(current, patch)
      const hasOwn = (value: object, key: PropertyKey) => Object.prototype.hasOwnProperty.call(value, key)
      const restoredLabels: Partial<Record<'planModelId' | 'smallModelId', string | null>> = {}
      // An explicit tier edit takes ownership of that tier: a stash left by an
      // earlier auto-clear must not resurrect over the user's choice.
      if (hasOwn(patch, 'planModel')) delete autoClearedTiersRef.current.planModel
      if (hasOwn(patch, 'smallModel')) delete autoClearedTiersRef.current.smallModel
      // Clear tiers the Claude Code runtime cannot honor after a primary change.
      // Valid gateway-to-gateway and same-provider subscription combinations stay.
      // An auto-cleared tier is stashed and restored when a later primary is
      // compatible again. A clear an autosave already flushed invalidates the
      // stash in `persist` (see above), so it stays cleared; in-flight saves
      // submitted before the detour landing meanwhile do not discard the
      // not-yet-saved selection the detour stashed.
      if (patch.model !== undefined && patch.model !== current.model) {
        const newPrimary = next.model
        if (newPrimary && isUniqueModelId(newPrimary)) {
          const newPrimaryProvider = providerById.get(parseUniqueModelId(newPrimary).providerId)
          if (newPrimaryProvider) {
            const compatible = (tier: UniqueModelId | '') => {
              if (!tier || !isUniqueModelId(tier)) return true
              const tierProvider = providerById.get(parseUniqueModelId(tier).providerId)
              if (!tierProvider) return true
              if (isExternalCliProvider(newPrimaryProvider)) {
                return parseUniqueModelId(tier).providerId === newPrimaryProvider.id
              }
              return !isExternalCliProvider(tierProvider)
            }
            const reconcileTier = (field: 'planModel' | 'smallModel', labelKey: 'planModelId' | 'smallModelId') => {
              if (hasOwn(patch, field)) return
              const tier = next[field]
              if (tier) {
                if (!compatible(tier)) {
                  autoClearedTiersRef.current[field] = {
                    id: tier,
                    label: modelLabels[labelKey]
                  }
                  next[field] = ''
                }
                return
              }
              const stashed = autoClearedTiersRef.current[field]
              if (!stashed) return
              if (compatible(stashed.id)) {
                next[field] = stashed.id
                restoredLabels[labelKey] = stashed.label
                delete autoClearedTiersRef.current[field]
              }
            }
            reconcileTier('planModel', 'planModelId')
            reconcileTier('smallModel', 'smallModelId')
          }
        }
      }
      syncAgentFormState(form, next)
      // Drop cached tier labels when a tier emptied so the empty fallback
      // returns, and restore the stashed label when a tier came back.
      setModelLabels((prev) => {
        let changed = false
        const updated = { ...prev }
        if (!next.planModel && prev.planModelId !== null) {
          updated.planModelId = null
          changed = true
        }
        if (!next.smallModel && prev.smallModelId !== null) {
          updated.smallModelId = null
          changed = true
        }
        for (const [labelKey, label] of Object.entries(restoredLabels) as [
          keyof typeof restoredLabels,
          string | null
        ][]) {
          if (updated[labelKey] !== label) {
            updated[labelKey] = label
            changed = true
          }
        }
        return changed ? updated : prev
      })
    },
    [form, modelLabels, providerById]
  )
  const { updateAgent } = useAgentMutationsById(resource.id)
  const { bases: knowledgeBases, isLoading: knowledgeBasesLoading } = useKnowledgeBases()
  const availableKnowledgeBaseIds = useMemo(() => new Set(knowledgeBases.map((base) => base.id)), [knowledgeBases])
  const {
    skills,
    loading: skillsLoading,
    refreshing: skillsRefreshing
  } = useInstalledSkills(resource.id || undefined, {
    enabled: open && Boolean(resource.id)
  })
  useReconcileSkillsOnOpen(open && page === 'skills')
  const skillIdsFromQueryKey = useMemo(
    () =>
      skills
        .filter((skill) => skill.isEnabled)
        .map((skill) => skill.id)
        .join('\0'),
    [skills]
  )
  const skillIdsFromQuery = useMemo(
    () => (skillIdsFromQueryKey ? skillIdsFromQueryKey.split('\0') : []),
    [skillIdsFromQueryKey]
  )
  const currentFormState = useMemo(() => buildAgentFormState(formBaseline, values), [formBaseline, values])
  const saveIntent = useMemo(() => {
    return diffAgentSaveIntent(currentFormState, formBaseline)
  }, [currentFormState, formBaseline])
  const wasOpenRef = useRef(false)
  useEffect(() => {
    const justOpened = open && !wasOpenRef.current
    wasOpenRef.current = open
    if (!justOpened) return

    form.reset(defaultValues)
    form.clearErrors()
    setPage(resolveInitialEditPage('agent', initialTab, subPages))
    setConfirmDiscard(false)
    setPromptSection(null)
    setMemoryFile(null)
    setAvatarSrc(resource.avatarSrc)
    setModelLabels(modelLabelsForAgent(resource))
    replaceFormBaseline(buildInitialAgentFormState(resource))
    setBaselineSkillAgentId(null)
    autoClearedTiersRef.current = {}
    failedSaveKeyRef.current = null
  }, [defaultValues, form, initialTab, open, replaceFormBaseline, resource, subPages])

  // Cached skill rows may render during revalidation, but the editable skill
  // baseline must come from the authoritative projection so later toggles diff
  // correctly.
  useEffect(() => {
    if (!open || skillsLoading || skillsRefreshing || baselineSkillAgentId === resource.id) return
    replaceFormBaseline({ ...formBaselineRef.current, skillIds: [...skillIdsFromQuery] })
    form.setValue('skillIds', skillIdsFromQuery, { shouldDirty: false })
    setBaselineSkillAgentId(resource.id)
  }, [
    baselineSkillAgentId,
    form,
    open,
    replaceFormBaseline,
    resource.id,
    skillIdsFromQuery,
    skillsLoading,
    skillsRefreshing
  ])

  useEffect(() => {
    if (!open || skillsLoading || skillsRefreshing || baselineSkillAgentId !== resource.id) return

    // A globally disabled skill is absent from the agent projection. If it is
    // re-enabled after this dialog initialized, restore the still-persisted
    // agent preference without overwriting local edits or hidden selections.
    const baselineSkillIds = formBaselineRef.current.skillIds
    const baselineSkillIdSet = new Set(baselineSkillIds)
    const newlyVisibleEnabledIds = skillIdsFromQuery.filter((id) => !baselineSkillIdSet.has(id))
    if (newlyVisibleEnabledIds.length === 0) return

    replaceFormBaseline({
      ...formBaselineRef.current,
      skillIds: [...baselineSkillIds, ...newlyVisibleEnabledIds]
    })
    const currentSkillIds = form.getValues('skillIds')
    const currentSkillIdSet = new Set(currentSkillIds)
    form.setValue(
      'skillIds',
      [...currentSkillIds, ...newlyVisibleEnabledIds.filter((id) => !currentSkillIdSet.has(id))],
      { shouldDirty: false }
    )
  }, [
    baselineSkillAgentId,
    form,
    open,
    replaceFormBaseline,
    resource.id,
    skillIdsFromQuery,
    skillsLoading,
    skillsRefreshing
  ])

  useEffect(() => {
    if (!open || knowledgeBasesLoading) return

    // Keep unrelated local edits while removing bindings that disappeared from
    // the knowledge-base directory after a delete. Agent projection refreshes
    // caused by this dialog's own saves must not overwrite newer form edits.
    const currentIds = form.getValues('knowledgeBaseIds')
    const convergedIds = currentIds.filter((id) => availableKnowledgeBaseIds.has(id))
    if (convergedIds.length !== currentIds.length) {
      replaceFormBaseline({
        ...formBaselineRef.current,
        knowledgeBaseIds: formBaselineRef.current.knowledgeBaseIds.filter((id) => availableKnowledgeBaseIds.has(id))
      })
      form.setValue('knowledgeBaseIds', convergedIds, { shouldDirty: false })
    }
  }, [availableKnowledgeBaseIds, form, knowledgeBasesLoading, open, replaceFormBaseline])

  const rootError = form.formState.errors.root?.message
  const autoSaveChangeKey =
    saveIntent && values.name.trim().length > 0 ? serializeAgentSaveAttempt(values, saveIntent.payload) : null
  const saveFailedMessage = t('library.config.dialogs.edit.save_failed')

  const getCurrentSaveIntent = () =>
    diffAgentSaveIntent(buildAgentFormState(formBaselineRef.current, form.getValues()), formBaselineRef.current)

  const persist = async () => {
    // Recompute from refs at execution time: the serialized autosave queue may
    // start its follow-up pass before React has rendered the baseline state
    // advanced by the previous pass.
    const submittedValues = form.getValues()
    if (!submittedValues.name.trim()) return
    const submittedFormState = buildAgentFormState(formBaselineRef.current, submittedValues)
    const pending = diffAgentSaveIntent(submittedFormState, formBaselineRef.current)
    if (!pending) return
    // Stashes that exist at submit time: only a save submitted while a detour
    // stash existed can flush the auto-clear (and thus invalidate it). Saves
    // submitted before the stash was taken that land during the detour keep
    // the stash — it holds the user's newer tier selection.
    const stashedAtSubmit = { ...autoClearedTiersRef.current }
    // A derived auto-clear (stashed tier, form shows empty) is encoded as an
    // *omitted* tier, not `planModel: null`: the shared AgentService write
    // boundary then decides clear-vs-preserve by routability (a tier another
    // session still uses survives), while an explicit `null` stays reserved
    // for a deliberate clear batched into the same PATCH. The baseline still
    // advances past the derived clear below, so a flushed detour stays cleared
    // in this dialog even when the service preserved the stored tier.
    const payload: UpdateAgentDto = { ...pending.payload }
    const derivedTierClears: Array<'planModel' | 'smallModel'> = []
    for (const field of ['planModel', 'smallModel'] as const) {
      if (stashedAtSubmit[field] && submittedFormState[field] === '' && payload[field] === null) {
        delete payload[field]
        derivedTierClears.push(field)
      }
    }
    const attemptedKey = serializeAgentSaveAttempt(submittedValues, payload)

    // A close-triggered flush does not cancel the already scheduled debounce.
    // Keep both paths from resending an unchanged payload that already failed.
    if (failedSaveKeyRef.current === attemptedKey) return

    form.clearErrors('root')
    failedSaveKeyRef.current = null

    try {
      await updateAgent(payload)
    } catch (error) {
      logger.error('Failed to auto-save agent edit dialog', error as Error, { agentId: resource.id })
      failedSaveKeyRef.current = attemptedKey
      form.setError('root', { message: saveFailedMessage })
      toast.error(saveFailedMessage)
      return
    }

    // Commit only fields this request actually submitted. Baseline updates that
    // landed while it was in flight (such as authoritative skill initialization)
    // must survive so queued edits still diff against the persisted state.
    // Derived tier clears omitted from the payload still advance the baseline
    // to the empty form state this save flushed.
    const baselinePayload: UpdateAgentDto = { ...payload }
    for (const field of derivedTierClears) baselinePayload[field] = null
    replaceFormBaseline(advanceAgentFormBaseline(formBaselineRef.current, submittedFormState, baselinePayload))

    // A tier clear flushed by a save submitted while its detour stash existed
    // is committed: drop the stash so switching back cannot resurrect it. The
    // identity check leaves a newer stash taken during the flight untouched.
    for (const field of ['planModel', 'smallModel'] as const) {
      const stashed = stashedAtSubmit[field]
      if (
        stashed &&
        submittedFormState[field] === '' &&
        (derivedTierClears.includes(field) || Object.prototype.hasOwnProperty.call(pending.payload, field)) &&
        autoClearedTiersRef.current[field] === stashed
      ) {
        delete autoClearedTiersRef.current[field]
      }
    }
  }

  // Include the pending payload so a baseline update during an in-flight save
  // can queue a newly meaningful diff even when form values return to the
  // snapshot that save captured. Values remain in the key to distinguish DTO
  // clears represented by explicit `undefined`.
  const { flush, getPendingSave } = useDebouncedAutoSave({
    enabled: open,
    changeKey: autoSaveChangeKey,
    onSave: persist
  })

  // Keep failed saves visible and gate settings navigation on successful closure.
  const handleOpenChange = async (next: boolean, allowDiscard = true): Promise<boolean> => {
    if (next) {
      onOpenChange(next)
      return true
    }
    if (memoryPanelRef.current && !(await memoryPanelRef.current.confirmLeave())) return false
    const valuesBeforeSave = JSON.stringify(form.getValues())
    const pendingSave = getPendingSave()
    if (pendingSave) await pendingSave
    if (JSON.stringify(form.getValues()) !== valuesBeforeSave) return false

    const currentValues = form.getValues()
    const pending = getCurrentSaveIntent()
    if (!pending) {
      onOpenChange(false)
      return true
    }
    if (!currentValues.name.trim()) {
      if (allowDiscard) setConfirmDiscard(true)
      return false
    }
    if (failedSaveKeyRef.current === serializeAgentSaveAttempt(currentValues, pending.payload)) {
      toast.error(saveFailedMessage)
      if (!allowDiscard || pendingSave) return false
      setConfirmDiscard(true)
      return false
    }
    await flush()
    if (
      failedSaveKeyRef.current !== null ||
      JSON.stringify(form.getValues()) !== valuesBeforeSave ||
      getCurrentSaveIntent()
    )
      return false
    onOpenChange(false)
    return true
  }
  const closeBeforeAction = useCloseBeforeAction((next) => handleOpenChange(next, false))
  const closeConversationTabs = useCloseConversationTabs()
  const invalidateCache = useInvalidateCache()
  // Opens an empty conversation with this Agent and leaves the request in its composer, unsent. Main hands the
  // draft over, so it also lands when this dialog runs in a detached window.
  const createTaskWithAgent = () =>
    closeBeforeAction(() => {
      void ipcApi
        .request('ai.agent.session.reuse_or_create', {
          agentId: resource.id,
          workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM }
        })
        .then(({ session, deletedDuplicateSessionIds }) => {
          closeConversationTabs('agents', deletedDuplicateSessionIds)
          void invalidateCache(['/agent-sessions', `/agent-sessions/${session.id}`])
          return ipcApi.request('navigation.focus_or_open_conversation', {
            target: { conversationType: 'agent', conversationId: session.id },
            title: session.name || resource.name,
            draft: { text: t('chat.profile_pane.tasks.new_prompt'), tokens: [], files: [], knowledgeBaseIds: [] }
          })
        })
        .catch((error) => {
          logger.error('Failed to open a conversation to create a task', error as Error)
          toast.error(t('agent.session.create.error.failed'))
        })
    })

  const pageTitles: Record<EditPage, string> = {
    settings: t('library.config.dialogs.edit.agent_title'),
    prompt: t('library.config.prompt.label'),
    tools: t('library.config.agent.section.tools.tab.tools'),
    skills: t('library.config.agent.section.tools.tab.skills'),
    knowledge: t('library.config.dialogs.edit.knowledge_tab'),
    mcp: t('library.config.dialogs.edit.page.mcp'),
    channels: t('library.config.dialogs.edit.page.channels'),
    tasks: t('settings.scheduledTasks.title'),
    memory: t('agent.memory.button'),
    context: ''
  }

  // Leaving Memory with an unsaved edit asks first, as switching tabs did.
  const goTo = async (next: EditPage) => {
    if (page === 'memory' && memoryPanelRef.current && !(await memoryPanelRef.current.confirmLeave())) return
    setPromptSection(null)
    setMemoryFile(null)
    setPage(next)
  }
  const promptSectionTitle = page === 'prompt' && promptSection ? getPromptBlockTitleKey(promptSection) : undefined
  const memoryFileTitle = page === 'memory' && memoryFile ? MEMORY_FILE_LABEL_KEYS[memoryFile] : undefined
  const leaveMemoryFile = async () => {
    if (memoryPanelRef.current && !(await memoryPanelRef.current.confirmLeave())) return
    setMemoryFile(null)
  }

  return (
    <EditDialogPageShell
      form={form}
      open={open}
      onOpenChange={handleOpenChange}
      guardDismiss={Boolean(saveIntent)}
      page={promptSectionTitle ? `prompt.${promptSection}` : memoryFileTitle ? `memory.${memoryFile}` : page}
      title={promptSectionTitle ? t(promptSectionTitle) : memoryFileTitle ? t(memoryFileTitle) : pageTitles[page]}
      onBack={
        promptSectionTitle
          ? () => setPromptSection(null)
          : memoryFileTitle
            ? () => void leaveMemoryFile()
            : page === 'settings'
              ? undefined
              : () => void goTo('settings')
      }
      fill={page === 'prompt' || page === 'memory'}
      rootError={rootError}
      setDialogContentElement={setDialogContentElement}>
      {page === 'settings' ? (
        <div className="flex flex-col gap-5">
          <EditIdentityHeader
            form={form}
            avatar={
              open ? (
                <AgentAvatarPicker
                  agentId={resource.id}
                  emoji={getAgentAvatarFromConfiguration(
                    { ...resource.configuration, avatar: values.avatar },
                    undefined,
                    resource.id
                  )}
                  avatarSrc={avatarSrc}
                  onChanged={(next) => {
                    setAvatarSrc(next.avatarSrc)
                    form.setValue('avatar', next.emoji)
                    replaceFormBaseline({ ...formBaselineRef.current, avatar: next.emoji })
                  }}
                  ariaLabel={t('library.config.dialogs.create.avatar_aria')}
                  portalContainer={dialogContentElement}
                  size="lg"
                  eyeTrackMouse
                />
              ) : null
            }
            namePlaceholder={t('library.config.agent.field.name.placeholder')}
            descriptionPlaceholder={t('library.config.agent.field.description.placeholder')}
            model={
              <CompactModelField
                form={form}
                name="modelId"
                includeAgentOnlyModels
                label={t('library.config.agent.field.model.label')}
                filter={modelFilter}
                isModelDisabled={isModelDisabled}
                portalContainer={dialogContentElement}
                modelLabels={modelLabels}
                setModelLabels={setModelLabels}
                onModelChange={(modelId) => patchAgentForm({ model: modelId ?? '' })}
                onSettingsNavigate={closeBeforeAction}
                layout="chip"
                triggerClassName="w-auto max-w-56"
              />
            }
          />
          <AgentSettingsCards
            agent={resource}
            form={form}
            portalContainer={dialogContentElement}
            skills={skills}
            subPages={subPages}
            patchAgentForm={patchAgentForm}
            permissionAuthorityKey={`${resource.id}:${resource.configuration?.permission_mode ?? 'default'}`}
            onOpen={setPage}
            modelFilter={tierFilter}
            isModelDisabled={isModelDisabled}
            modelLabels={modelLabels}
            setModelLabels={setModelLabels}
            onSettingsNavigate={closeBeforeAction}
          />
        </div>
      ) : null}
      {open ? (
        <AgentPromptField
          visible={page === 'prompt'}
          value={values.instructions}
          onChange={(next) => form.setValue('instructions', next, { shouldDirty: true, shouldTouch: true })}
          name={values.name}
          modelId={values.modelId}
          portalContainer={dialogContentElement}
          onNativePromptEnabledChange={(enabled) =>
            form.setValue('claudeCodeNativePromptEnabled', enabled, { shouldDirty: true })
          }
          overrides={values.promptOverrides}
          onOverridesChange={(next) => form.setValue('promptOverrides', next, { shouldDirty: true, shouldTouch: true })}
          section={promptSection}
          onSectionChange={setPromptSection}
          onEditIdentity={() => void goTo('memory')}
          draft={{
            agentId: resource.id,
            sessionId,
            agentType: resource.type,
            claudeCodeNativePromptEnabled: values.claudeCodeNativePromptEnabled,
            skillIds: values.skillIds,
            disabledTools: values.disabledTools,
            knowledgeBaseIds: values.knowledgeBaseIds,
            languageMode: values.languageMode,
            languageCustom: values.languageCustom
          }}
        />
      ) : null}
      {page === 'tools' ? (
        <BuiltinToolsField
          agentType={resource.type}
          disabledTools={values.disabledTools}
          onDisabledToolsChange={(next) => form.setValue('disabledTools', next, { shouldDirty: true })}
          hasKnowledgeScope={values.knowledgeBaseIds.length > 0}
        />
      ) : null}
      {page === 'skills' ? (
        <SkillCatalogPicker
          mode="edit"
          skills={skills}
          loading={skillsLoading}
          selectedIds={values.skillIds}
          disabled={!resource.id || baselineSkillAgentId !== resource.id}
          onSelectedIdsChange={(ids) => form.setValue('skillIds', ids, { shouldDirty: true })}
          emptyLabel={
            resource.id
              ? t('library.config.agent.section.tools.no_skills_enabled')
              : t('library.config.agent.section.tools.skills_require_save')
          }
          portalContainer={dialogContentElement}
        />
      ) : null}
      {page === 'knowledge' ? (
        <KnowledgeCapabilityList
          selectedIds={values.knowledgeBaseIds}
          onSelectedIdsChange={(ids) => form.setValue('knowledgeBaseIds', ids, { shouldDirty: true })}
          portalContainer={dialogContentElement}
        />
      ) : null}
      {page === 'mcp' ? <AgentMcpPage form={form} portalContainer={dialogContentElement} /> : null}
      {page === 'channels' ? (
        <AgentChannels
          agentId={resource.id}
          agentType={resource.type}
          permissionMode={values.permissionMode as AgentPermissionMode}
          portalContainer={dialogContentElement}
        />
      ) : null}
      {page === 'tasks' ? (
        <AgentTasksPage
          agentId={resource.id}
          agentName={values.name.trim() || resource.name}
          agentType={resource.type}
          onCreateWithAgent={createTaskWithAgent}
        />
      ) : null}
      {open && page === 'memory' ? (
        <AgentMemoryPanel
          key={resource.id}
          ref={memoryPanelRef}
          agent={resource}
          file={memoryFile}
          onFileChange={setMemoryFile}
        />
      ) : null}
      {confirmDiscard && (
        <DiscardChangesDialog onCancel={() => setConfirmDiscard(false)} onDiscard={() => onOpenChange(false)} />
      )}
    </EditDialogPageShell>
  )
}

function AgentSettingsCards({
  agent,
  form,
  portalContainer,
  skills,
  subPages,
  patchAgentForm,
  permissionAuthorityKey,
  onOpen,
  modelFilter,
  isModelDisabled,
  modelLabels,
  setModelLabels,
  onSettingsNavigate
}: {
  agent: AgentDetail
  form: UseFormReturn<AgentEditFormValues>
  portalContainer: HTMLElement | null
  skills: InstalledSkill[]
  subPages: ReadonlySet<EditSubPage>
  patchAgentForm: (patch: Partial<AgentFormState>) => void
  permissionAuthorityKey: string
  onOpen: (page: EditPage) => void
  modelFilter?: ModelSelectorFilter
  isModelDisabled?: ModelSelectorFilter
  modelLabels: ModelLabels
  setModelLabels: Dispatch<SetStateAction<ModelLabels>>
  onSettingsNavigate?: (navigate: () => void) => void
}) {
  const { t } = useTranslation()
  const caps = AGENT_RUNTIME_CAPABILITIES[agent.type]
  const [disabledTools, knowledgeBaseIds, skillIds, mcps, instructions] = useWatch({
    control: form.control,
    name: ['disabledTools', 'knowledgeBaseIds', 'skillIds', 'mcps', 'instructions']
  })
  const { bases } = useKnowledgeBases()
  const { mcpServers } = useMcpServers()
  const { channels } = useChannels({ agentId: agent.id })
  const { total: taskTotal = 0, activeTotal: activeTaskTotal = 0 } = useAgentTasks(agent.id)

  const tools = getAgentBuiltinTools(agent.type, knowledgeBaseIds.length > 0).filter((tool) => tool.kind !== 'group')
  const availableSkills = skills.filter((skill) => skill.isGlobalEnabled)
  const servers = mcpServers.filter((server) => !isBrowserMcpServer(server))
  const rows: { page: EditSubPage; label: string; summary: string; hint?: string }[] = [
    {
      page: 'tools',
      label: t('library.config.agent.section.tools.tab.tools'),
      summary: countSummary(t, 'enabled', tools.filter((tool) => !disabledTools.includes(tool.id)).length, tools.length)
    },
    {
      page: 'skills',
      label: t('library.config.agent.section.tools.tab.skills'),
      summary: countSummary(
        t,
        'enabled',
        availableSkills.filter((skill) => skillIds.includes(skill.id)).length,
        availableSkills.length
      )
    },
    {
      page: 'knowledge',
      label: t('library.config.dialogs.edit.knowledge_tab'),
      summary: countSummary(
        t,
        'linked',
        bases.filter((base) => knowledgeBaseIds.includes(base.id)).length,
        bases.length
      )
    },
    {
      page: 'mcp',
      label: t('library.config.dialogs.edit.page.mcp'),
      summary: countSummary(t, 'enabled', servers.filter((server) => mcps.includes(server.id)).length, servers.length)
    },
    {
      page: 'channels',
      label: t('library.config.dialogs.edit.page.channels'),
      hint: t('library.config.dialogs.edit.channels_hint'),
      summary: countSummary(t, 'enabled', channels.filter((channel) => channel.isActive).length, channels.length)
    },
    {
      page: 'tasks',
      label: t('settings.scheduledTasks.title'),
      summary: countSummary(t, 'enabled', activeTaskTotal, taskTotal)
    }
  ]
  const bootstrapLabel = t('library.config.agent.field.bootstrap_disabled.label')
  const promptLabel = t('library.config.prompt.label')
  const memoryLabel = t('agent.memory.button')

  return (
    <div className="flex flex-col gap-5">
      <SettingsSection title={t('library.config.dialogs.edit.section.capabilities')}>
        {rows
          .filter((row) => subPages.has(row.page))
          .map((row) => (
            <SettingsRow key={row.page} label={row.label} hint={row.hint}>
              <SettingsLinkButton label={row.label} summary={row.summary} onClick={() => onOpen(row.page)} />
            </SettingsRow>
          ))}
        {isSealedBuiltinAgentRole(agent.configuration?.builtin_role) ? (
          <SettingsRow
            label={t('library.config.agent.section.tools.tab.skills')}
            hint={t('library.config.dialogs.edit.skills_fixed_hint')}
          />
        ) : null}
      </SettingsSection>

      <SettingsSection title={t('library.config.dialogs.edit.section.run')}>
        {/* Invalidate only the pending permission dialog when authoritative identity/mode changes. */}
        <PermissionModeRow
          key={permissionAuthorityKey}
          form={form}
          portalContainer={portalContainer}
          patchAgentForm={patchAgentForm}
          permissionModeCards={getPermissionModeCards(agent.type)}
        />
        {agent.configuration?.builtin_role === BUILTIN_AGENT_ROLE.SUPPORT ? (
          <p className="text-muted-foreground text-xs">
            {t(
              'library.config.agent.field.permission_mode.support_headless_hint',
              "Cherry Support can't run shell commands in scheduled tasks or headless channels, whatever the permission mode. Use another agent for that."
            )}
          </p>
        ) : null}
        <ReplyLanguageRow form={form} portalContainer={portalContainer} patchAgentForm={patchAgentForm} />
        <SettingsRow label={bootstrapLabel} hint={t('library.config.agent.field.bootstrap_disabled.hint')}>
          <FormField
            control={form.control}
            name="bootstrapDisabled"
            render={({ field }) => (
              <Switch size="sm" checked={field.value} onCheckedChange={field.onChange} aria-label={bootstrapLabel} />
            )}
          />
        </SettingsRow>
      </SettingsSection>

      <SettingsSection title={t('library.config.dialogs.edit.advanced_tab')}>
        {caps.modelTiers ? (
          <>
            <ModelTierRow
              form={form}
              name="planModelId"
              label={t('library.config.agent.field.plan_model.label', 'Sonnet model')}
              description={t(
                'library.config.agent.field.plan_model.hint',
                "Pins what Claude Code's `sonnet` alias resolves to (ANTHROPIC_DEFAULT_SONNET_MODEL). Subagents use the primary model unless they request `sonnet`, another alias, or a full model ID. Assigning a model from another provider, or one that cannot speak Anthropic Messages, routes the whole session through Cherry's built-in gateway."
              )}
              emptyLabel={t('library.config.agent.field.plan_model.empty', 'Not set — follows primary model')}
              portalContainer={portalContainer}
              modelFilter={modelFilter}
              isModelDisabled={isModelDisabled}
              modelLabels={modelLabels}
              setModelLabels={setModelLabels}
              onSettingsNavigate={onSettingsNavigate}
              onModelChange={(modelId) => patchAgentForm({ planModel: modelId ?? '' })}
            />
            <ModelTierRow
              form={form}
              name="smallModelId"
              label={t('library.config.agent.field.small_model.label', 'Haiku model')}
              description={t(
                'library.config.agent.field.small_model.hint',
                "Pins what Claude Code's `haiku` alias resolves to (ANTHROPIC_DEFAULT_HAIKU_MODEL). Assigning a model from another provider, or one that cannot speak Anthropic Messages, routes the whole session through Cherry's built-in gateway."
              )}
              emptyLabel={t('library.config.agent.field.small_model.empty', 'Not set — follows primary model')}
              portalContainer={portalContainer}
              modelFilter={modelFilter}
              isModelDisabled={isModelDisabled}
              modelLabels={modelLabels}
              setModelLabels={setModelLabels}
              onSettingsNavigate={onSettingsNavigate}
              onModelChange={(modelId) => patchAgentForm({ smallModel: modelId ?? '' })}
            />
          </>
        ) : null}
        <SettingsRow label={promptLabel}>
          <SettingsLinkButton
            label={promptLabel}
            summary={
              instructions.trim()
                ? t('library.config.dialogs.edit.prompt_filled')
                : t('library.config.dialogs.edit.prompt_empty')
            }
            onClick={() => onOpen('prompt')}
          />
        </SettingsRow>
        <SettingsRow label={memoryLabel}>
          <SettingsLinkButton label={memoryLabel} onClick={() => onOpen('memory')} />
        </SettingsRow>
        <EnvVarsRow form={form} />
      </SettingsSection>
    </div>
  )
}

function PermissionModeRow({
  form,
  portalContainer,
  patchAgentForm,
  permissionModeCards
}: {
  form: UseFormReturn<AgentEditFormValues>
  portalContainer: HTMLElement | null
  patchAgentForm: (patch: Partial<AgentFormState>) => void
  permissionModeCards: ReturnType<typeof getPermissionModeCards>
}) {
  const { t } = useTranslation()
  const permissionMode = useWatch({ control: form.control, name: 'permissionMode' }) || 'default'
  const agentName = useWatch({ control: form.control, name: 'name' })
  const selectedPermissionModeCard = permissionModeCards.find((card) => card.mode === permissionMode)
  const label = t('library.config.agent.field.permission_mode.label')

  return (
    <SettingsRow label={label}>
      <FormField
        control={form.control}
        name="permissionMode"
        render={() => (
          <FormItem>
            <PermissionModeSelect
              cards={permissionModeCards}
              value={selectedPermissionModeCard?.mode ?? 'default'}
              onValueChange={(value) => patchAgentForm({ permissionMode: value })}
              portalContainer={portalContainer}
              ariaLabel={label}
              scopeName={agentName.trim() || undefined}
              compact
              triggerClassName={cn(settingsPillClassName, 'w-auto')}
              t={t}
            />
          </FormItem>
        )}
      />
    </SettingsRow>
  )
}

function ReplyLanguageRow({
  form,
  portalContainer,
  patchAgentForm
}: {
  form: UseFormReturn<AgentEditFormValues>
  portalContainer: HTMLElement | null
  patchAgentForm: (patch: Partial<AgentFormState>) => void
}) {
  const { t } = useTranslation()
  const [languageMode, languageCustom] = useWatch({ control: form.control, name: ['languageMode', 'languageCustom'] })

  return (
    // The "Other language…" input spans the next grid row, under the name and the select.
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 py-1.5 [&>input]:col-span-2 [&>input]:mt-2">
      <span className="text-foreground text-sm">{t('library.config.agent.field.language.label')}</span>
      <ReplyLanguageSelect
        value={{ languageMode, languageCustom }}
        onChange={patchAgentForm}
        portalContainer={portalContainer}
        triggerClassName={cn(settingsPillClassName, 'w-auto')}
      />
    </div>
  )
}

function ModelTierRow({
  form,
  name,
  label,
  description,
  emptyLabel,
  portalContainer,
  modelFilter,
  isModelDisabled,
  modelLabels,
  setModelLabels,
  onSettingsNavigate,
  onModelChange
}: {
  form: UseFormReturn<AgentEditFormValues>
  name: 'planModelId' | 'smallModelId'
  label: string
  description: string
  emptyLabel: string
  portalContainer: HTMLElement | null
  modelFilter?: ModelSelectorFilter
  isModelDisabled?: ModelSelectorFilter
  modelLabels: ModelLabels
  setModelLabels: Dispatch<SetStateAction<ModelLabels>>
  onSettingsNavigate?: (navigate: () => void) => void
  onModelChange: (modelId: UniqueModelId | null) => void
}) {
  return (
    <SettingsRow label={label} hint={description}>
      <CompactModelField
        form={form}
        name={name}
        label={label}
        allowClear
        emptyLabel={emptyLabel}
        filter={modelFilter}
        isModelDisabled={isModelDisabled}
        includeAgentOnlyModels
        portalContainer={portalContainer}
        modelLabels={modelLabels}
        setModelLabels={setModelLabels}
        onModelChange={onModelChange}
        onSettingsNavigate={onSettingsNavigate}
        layout="chip"
        triggerClassName={cn(settingsPillClassName, 'w-auto max-w-56')}
      />
    </SettingsRow>
  )
}

function EnvVarsRow({ form }: { form: UseFormReturn<AgentEditFormValues> }) {
  const { t } = useTranslation()
  const label = t('library.config.agent.field.env_vars.label')

  return (
    <FormField
      control={form.control}
      name="envVarsText"
      render={({ field }) => (
        <SettingsRow
          label={label}
          hint={t('library.config.agent.field.env_vars.help')}
          below={
            <Textarea.Input
              value={field.value}
              onValueChange={field.onChange}
              aria-label={label}
              placeholder={t('library.config.agent.field.env_vars.placeholder')}
              rows={3}
              className="min-h-20 font-mono text-xs md:text-xs"
            />
          }
        />
      )}
    />
  )
}

/** MCP servers, after any restrictions left by the retired runtime until the user clears them. */
function AgentMcpPage({
  form,
  portalContainer
}: {
  form: UseFormReturn<AgentEditFormValues>
  portalContainer: HTMLElement | null
}) {
  const { t } = useTranslation()
  const [disabledTools, mcps] = useWatch({ control: form.control, name: ['disabledTools', 'mcps'] })
  const legacyRestrictions = disabledTools.filter((name) => name.startsWith(LEGACY_DSH_TOOL_PREFIX))

  return (
    <div className="grid gap-4">
      {legacyRestrictions.length > 0 ? (
        <div className="grid gap-2">
          <p className="text-muted-foreground text-xs">{t('library.config.tools.legacy_restrictions.description')}</p>
          <ul className="grid gap-1 text-xs">
            {legacyRestrictions.map((name) => (
              <li key={name}>{name.slice(LEGACY_DSH_TOOL_PREFIX.length)}</li>
            ))}
          </ul>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="justify-self-start"
            onClick={() =>
              form.setValue(
                'disabledTools',
                disabledTools.filter((name) => !name.startsWith(LEGACY_DSH_TOOL_PREFIX)),
                { shouldDirty: true }
              )
            }>
            {t('library.config.tools.legacy_restrictions.remove')}
          </Button>
        </div>
      ) : null}
      <McpCapabilityList
        selectedIds={mcps}
        onSelectedIdsChange={(ids) => form.setValue('mcps', ids, { shouldDirty: true })}
        emptyLabel={t('library.config.agent.section.tools.no_mcp_bound')}
        portalContainer={portalContainer}
      />
    </div>
  )
}
