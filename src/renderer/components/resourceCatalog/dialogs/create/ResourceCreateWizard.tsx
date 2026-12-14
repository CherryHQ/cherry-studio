import { ChevronRight, Loader2, Wrench } from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import { useForm, type UseFormReturn, useFormState, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'

import { Button, Dialog, DialogContent, DialogTitle, Form, MenuItem, ScrollArea } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { toAgentChannelDraft } from '@renderer/components/channel/channelDraft'
import { DiscardChangesDialog } from '@renderer/components/DiscardChangesDialog'
import { type ModelSelectorFilter } from '@renderer/components/ModelSelector'
import { useInvalidateCache } from '@renderer/data/hooks/useDataApi'
import { useAgentModelFilter } from '@renderer/hooks/agent/useAgentModelFilter'
import { useIsCherryCloudModelSelectable } from '@renderer/hooks/cherryCloud/useIsCherryCloudModelSelectable'
import { type AutoConfigProgressView, useResourceAutoConfigure } from '@renderer/hooks/resourceCatalog'
import { useCherryCloudReceipt } from '@renderer/hooks/useCherryCloudReceipt'
import { useDefaultModel, useModels } from '@renderer/hooks/useModel'
import { useProviderById, useProviders } from '@renderer/hooks/useProvider'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { ResourceEditDialogTarget } from '@renderer/types/resourceCatalog'
import { formatErrorMessageWithPrefix, getErrorMessage } from '@renderer/utils/error'
import type { AutoConfigDraft } from '@renderer/utils/resourceCatalog'
import { DEFAULT_AGENT_CREATE_AVATAR } from '@shared/ai/agentCreateCommand'
import {
  DEFAULT_HEARTBEAT_INTERVAL_MINUTES,
  DEFAULT_HEARTBEAT_ENABLED,
  DEFAULT_HEARTBEAT_TIMEOUT_MINUTES
} from '@shared/ai/agentHeartbeat'
import { AGENT_RUNTIME_CAPABILITIES } from '@shared/ai/agentRuntimeCapabilities'
import { DEFAULT_ASSISTANT_CREATE_AVATAR } from '@shared/ai/assistantCreateDto'
import type { McpServer } from '@shared/data/types/mcpServer'
import type { Model, UniqueModelId } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import {
  resourceDialogCloseButtonClassName,
  resourceDialogHeaderClassName,
  resourceDialogRailItemClassName,
  resourceDialogTitleClassName
} from '../components/EditDialogShared'
import { type CreatedResource, ResourceCreateResultView, ResourceCreateWorkingView } from './ResourceCreateResult'
import { AdvancedStep } from './steps/AdvancedStep'
import { AutoCreateEntry } from './steps/AutoCreateEntry'
import { BasicInfoStep } from './steps/BasicInfoStep'
import { CapabilityStep } from './steps/CapabilityStep'
import { ChannelsStep } from './steps/ChannelsStep'
import { KnowledgeStep } from './steps/KnowledgeStep'
import { McpStep } from './steps/McpStep'
import { SystemPromptStep } from './steps/SystemPromptStep'
import { ToolsStep } from './steps/ToolsStep'
import type { ResourceCreateWizardFormValues, ResourceCreateWizardKind, ResourceCreateWizardValues } from './types'

export type { ResourceCreateWizardKind, ResourceCreateWizardValues } from './types'

// Lazy so the edit dialog's form deps load only when "Adjust settings" is used.
const ResourceEditDialogHost = lazy(() =>
  import('../edit').then((module) => ({ default: module.ResourceEditDialogHost }))
)

type ResourceCreateWizardProps = {
  kind: ResourceCreateWizardKind
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Creates the resource and resolves to its ID, which the result page acts on. */
  onSubmit: (values: ResourceCreateWizardValues) => Promise<string> | string
  /**
   * The caller's "Start conversation" action; the wizard has already closed when it runs. A picker
   * leaves it out because it picks the new resource itself, so the result page offers Close instead.
   */
  onStartConversation?: (id: string) => void
  modelFilter?: ModelSelectorFilter
  isSubmitting?: boolean
  /** Seeds the name field when the caller already knows it (e.g. the picker's search query). */
  initialName?: string
  initialValues?: Partial<Pick<ResourceCreateWizardFormValues, 'name' | 'description' | 'avatar' | 'prompt'>>
}

type StepId = 'basic' | 'system-prompt' | 'tools' | 'capability' | 'knowledge' | 'mcp' | 'channels' | 'advanced'
type WizardView = 'entry' | 'steps' | 'working' | 'result'

const AUTO_CREATE_TIMEOUT_MS = 60_000
const DEFAULT_AGENT_CREATE_NAME = '李加加'

function isDeepSeekModel(model: Pick<Model, 'id' | 'name'>): boolean {
  return model.id.toLowerCase().includes('deepseek') || model.name.toLowerCase().includes('deepseek')
}

/** The avatar a brand-new resource starts with — exported so callers can preview what they'd create. */
export function getResourceCreateDefaultAvatar(kind: ResourceCreateWizardKind) {
  return kind === 'assistant' ? DEFAULT_ASSISTANT_CREATE_AVATAR : DEFAULT_AGENT_CREATE_AVATAR
}

function getDefaultValues(
  kind: ResourceCreateWizardKind,
  initialName = '',
  initialValues: ResourceCreateWizardProps['initialValues'] = {}
): ResourceCreateWizardFormValues {
  const agentType = kind === 'agent' ? 'pi-durable' : 'claude-code'
  return {
    avatar: getResourceCreateDefaultAvatar(kind),
    avatarImage: null,
    name: initialName || (kind === 'agent' ? DEFAULT_AGENT_CREATE_NAME : ''),
    description: '',
    agentType,
    permissionMode: AGENT_RUNTIME_CAPABILITIES[agentType].createDefaults.permissionMode,
    modelId: null,
    prompt: '',
    knowledgeBaseIds: [],
    skillIds: [],
    mcpServerIds: [],
    enableWebSearch: false,
    disabledTools: [],
    channels: [],
    languageMode: 'inherit',
    languageCustom: '',
    claudeCodeNativePromptEnabled: true,
    heartbeatEnabled: DEFAULT_HEARTBEAT_ENABLED,
    heartbeatInterval: DEFAULT_HEARTBEAT_INTERVAL_MINUTES,
    heartbeatTimeoutMinutes: DEFAULT_HEARTBEAT_TIMEOUT_MINUTES,
    envVarsText: '',
    ...initialValues
  }
}

/** Callers that seed a prompt (catalog templates) are already configured, so they skip the entry. */
function getInitialView(initialValues: ResourceCreateWizardProps['initialValues']): WizardView {
  return initialValues?.prompt ? 'steps' : 'entry'
}

/** A name the user typed or an avatar they picked wins over the generated one. */
function applyAutoConfigDraft(
  values: ResourceCreateWizardFormValues,
  draft: AutoConfigDraft,
  avatarPicked: boolean
): Partial<ResourceCreateWizardFormValues> {
  return {
    name: values.name.trim() || draft.name,
    avatar: avatarPicked ? values.avatar : (draft.emoji ?? values.avatar),
    description: draft.description || values.description,
    prompt: draft.prompt,
    knowledgeBaseIds: draft.knowledgeBaseIds,
    mcpServerIds: draft.mcpServerIds,
    skillIds: draft.skillIds,
    enableWebSearch: draft.enableWebSearch,
    ...(draft.permissionMode ? { permissionMode: draft.permissionMode } : {})
  }
}

type AutoConfigure = Pick<ReturnType<typeof useResourceAutoConfigure>, 'generate' | 'installFeaturedMcpServers'>

function AiSparklesIcon({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}>
      <path
        d="M17.0003 3.40002C17.2585 3.40002 17.4878 3.56528 17.5695 3.81029L18.2246 5.77568L20.19 6.43081C20.435 6.51248 20.6003 6.74177 20.6003 7.00002C20.6003 7.25828 20.435 7.48757 20.19 7.56923L18.2246 8.22437L17.5695 10.1898C17.4878 10.4348 17.2585 10.6 17.0003 10.6C16.742 10.6 16.5127 10.4348 16.431 10.1898L15.7759 8.22437L13.8105 7.56923C13.5655 7.48757 13.4003 7.25828 13.4003 7.00002C13.4003 6.74177 13.5655 6.51248 13.8105 6.43081L15.7759 5.77568L16.431 3.81029C16.5127 3.56528 16.742 3.40002 17.0003 3.40002Z"
        fillRule="evenodd"
        clipRule="evenodd"
        fill="currentColor"
      />
      <path
        d="M17.0003 12C17.5525 12 18.0003 12.4477 18.0003 13V18C18.0003 18.5523 17.5525 19 17.0003 19C16.448 19 16.0003 18.5523 16.0003 18V13C16.0003 12.4477 16.448 12 17.0003 12Z"
        fillRule="evenodd"
        clipRule="evenodd"
        fill="currentColor"
      />
      <path
        d="M7.14911 6.72787C7.27089 6.29729 7.66389 6.00002 8.11136 6.00002H9.88914C10.3366 6.00002 10.7296 6.2973 10.8514 6.72788L13.9624 17.7279C14.1127 18.2593 13.8037 18.812 13.2723 18.9623C12.7408 19.1126 12.1882 18.8036 12.0379 18.2722L9.13273 8.00002H8.86776L5.96251 18.2722C5.8122 18.8036 5.25954 19.1126 4.7281 18.9623C4.19667 18.812 3.8877 18.2593 4.038 17.7279L7.14911 6.72787Z"
        fillRule="evenodd"
        clipRule="evenodd"
        fill="currentColor"
      />
      <path
        d="M5.00026 15C5.00026 14.4477 5.44797 14 6.00026 14H12.0003C12.5525 14 13.0003 14.4477 13.0003 15C13.0003 15.5523 12.5525 16 12.0003 16H6.00026C5.44797 16 5.00026 15.5523 5.00026 15Z"
        fillRule="evenodd"
        clipRule="evenodd"
        fill="currentColor"
      />
    </svg>
  )
}

/**
 * Entry footer — gates Auto create on name + model and owns the catalog queries, in a leaf
 * so field edits and catalog loads skip the shell, and nothing is fetched while it is closed.
 */
function EntryFooter({
  kind,
  form,
  isSubmitting,
  imagePending,
  onManual,
  onAuto
}: {
  kind: ResourceCreateWizardKind
  form: UseFormReturn<ResourceCreateWizardFormValues>
  isSubmitting: boolean
  imagePending: boolean
  onManual: () => void
  onAuto: (autoConfigure: AutoConfigure) => void
}) {
  const { t } = useTranslation()
  const { ready: catalogsReady, generate, installFeaturedMcpServers } = useResourceAutoConfigure(kind)
  const [name, modelId] = useWatch({ control: form.control, name: ['name', 'modelId'] })
  const busy = isSubmitting || form.formState.isSubmitting || imagePending
  const rootError = form.formState.errors.root?.message
  const canAuto = (name?.trim().length ?? 0) > 0 && Boolean(modelId) && catalogsReady
  const manualLabel = t('library.config.dialogs.create.auto.manual')
  const autoLabel = busy
    ? t('library.config.dialogs.create.auto.configuring')
    : t('library.config.dialogs.create.auto.submit')

  return (
    <div className="shrink-0 border-border-subtle border-t px-7 pt-4 pb-7">
      {rootError ? (
        <span role="alert" className="mb-3 block text-destructive text-xs">
          {rootError}
        </span>
      ) : null}
      <div className="grid grid-cols-2 gap-3">
        <button
          type="button"
          disabled={busy}
          aria-label={manualLabel}
          onClick={onManual}
          className="group flex min-h-[64px] cursor-pointer items-center justify-between gap-2 rounded-[14px] border border-border bg-background px-3.5 py-2.5 text-left transition-colors hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <Wrench className="size-4 shrink-0 text-foreground" aria-hidden="true" />
              <span className="font-medium text-[15px] text-foreground leading-5">{manualLabel}</span>
            </div>
            <p className="mt-1 text-muted-foreground text-xs leading-[18px]">
              {kind === 'agent'
                ? t('library.config.dialogs.create.auto.manual_agent_description')
                : t('library.config.dialogs.create.auto.manual_assistant_description')}
            </p>
          </div>
          <ChevronRight
            className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5"
            aria-hidden="true"
          />
        </button>

        <button
          type="button"
          disabled={busy || !canAuto}
          aria-label={autoLabel}
          onClick={() => onAuto({ generate, installFeaturedMcpServers })}
          className="flex min-h-[64px] cursor-pointer flex-col justify-center rounded-[14px] bg-foreground px-3.5 py-2.5 text-left text-background transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50">
          <div className="flex items-center gap-1.5">
            {busy ? (
              <Loader2 className="size-4 shrink-0 animate-spin" aria-hidden="true" />
            ) : (
              <AiSparklesIcon className="size-5 shrink-0" />
            )}
            <span className="font-medium text-[15px] leading-5">{autoLabel}</span>
          </div>
          <p className="mt-1 text-background/80 text-xs leading-[18px]">
            {t('library.config.dialogs.create.auto.submit_description')}
          </p>
        </button>
      </div>
    </div>
  )
}

/**
 * Footer actions — watches `name`/`modelId` in isolation to gate Next/Create.
 * Kept out of the shell so field edits never re-render DialogContent.
 */
function WizardFooter({
  form,
  stepId,
  stepIndex,
  isLast,
  isSubmitting,
  imagePending,
  mcpInstallPending,
  onCancel,
  onBack,
  onNext,
  onCreate
}: {
  form: UseFormReturn<ResourceCreateWizardFormValues>
  stepId: StepId
  stepIndex: number
  isLast: boolean
  isSubmitting: boolean
  imagePending: boolean
  mcpInstallPending: boolean
  onCancel: () => void
  onBack: () => void
  onNext: () => void
  onCreate: () => void
}) {
  const { t } = useTranslation()
  const [name, modelId, channels] = useWatch({ control: form.control, name: ['name', 'modelId', 'channels'] })
  const submitting = isSubmitting || form.formState.isSubmitting
  const rootError = form.formState.errors.root?.message
  const basicValid = (name?.trim().length ?? 0) > 0 && Boolean(modelId)
  // A channel the main process would reject fails the whole create, so it blocks here instead.
  const channelsValid = channels.every((channel) => toAgentChannelDraft(channel, channels) !== null)
  const canProceed = (stepIndex !== 0 || basicValid) && (stepId !== 'channels' || channelsValid)

  return (
    <div className="flex shrink-0 items-center justify-end gap-2 border-border-subtle border-t px-6 py-3">
      {rootError ? <span className="mr-auto text-destructive text-xs">{rootError}</span> : null}
      <Button type="button" variant="ghost" disabled={submitting} className="text-muted-foreground" onClick={onCancel}>
        {t('common.cancel')}
      </Button>
      {stepIndex > 0 ? (
        <Button
          type="button"
          variant="outline"
          disabled={submitting || imagePending || mcpInstallPending}
          onClick={onBack}>
          {t('library.config.dialogs.create.back')}
        </Button>
      ) : null}
      {isLast ? (
        <Button
          type="button"
          loading={submitting}
          disabled={!basicValid || !channelsValid || imagePending || mcpInstallPending}
          onClick={onCreate}>
          {t('library.config.dialogs.create.submit')}
        </Button>
      ) : (
        <Button
          type="button"
          disabled={!canProceed || submitting || imagePending || mcpInstallPending}
          onClick={onNext}>
          {t('library.config.dialogs.create.next')}
        </Button>
      )}
    </div>
  )
}

/**
 * Create flow shared by assistant + agent. It opens on an entry view (avatar, name, purpose,
 * model) where Auto create generates the configuration once and submits it, and Manual create
 * continues into the steps; callers that seed a prompt (catalog templates) start on the steps.
 * Every successful create ends on a result page whose actions open the edit dialog or run the
 * caller's `onStartConversation`.
 *
 * In the steps, Assistants go basic → System Prompt → knowledge; Agents go basic → tools → skills →
 * knowledge → MCP → channels → advanced (System Prompt, language, heartbeat, env vars), each shown only when
 * the runtime supports it. A left rail tracks step progress
 * (completed and current steps keep their numbers); the right pane swaps the active
 * step's form as the footer drives navigation. One form collects every field
 * and hands the validated payload to `onSubmit`. Replaces the former
 * single-page ResourceCreateDialog.
 *
 * The shell intentionally does NOT subscribe to form values — avatar/footer
 * watching lives in leaf components — so ordinary field edits do not re-render
 * DialogContent. This preserves the ref stability required by the dialog body.
 */
export function ResourceCreateWizard({
  kind,
  open,
  onOpenChange,
  onSubmit,
  onStartConversation,
  modelFilter,
  isSubmitting = false,
  initialName,
  initialValues
}: ResourceCreateWizardProps) {
  const { t } = useTranslation()
  const invalidate = useInvalidateCache()
  const form = useForm<ResourceCreateWizardFormValues>({
    defaultValues: getDefaultValues(kind, initialName, initialValues)
  })
  const agentType = form.watch('agentType')
  const agentModelFilter = useAgentModelFilter(kind === 'agent' ? agentType : undefined)
  const activeModelFilter = kind === 'agent' ? agentModelFilter : modelFilter
  const isModelSelectable = useIsCherryCloudModelSelectable({ includeAgentOnlyModels: kind === 'agent', enabled: open })
  const { models: availableModels } = useModels({ enabled: true }, { fetchEnabled: open })
  const { defaultModel, isDefaultModelLoading } = useDefaultModel({ enabled: open })
  const { provider: defaultModelProvider } = useProviderById(open ? defaultModel?.providerId : undefined)
  const { receipt: cloudReceipt } = useCherryCloudReceipt(open && kind === 'agent')
  const isCloudSignedIn = cloudReceipt?.status.phase === 'signed-in'
  const { providers: enabledProviders } = useProviders({ enabled: true }, { enabled: open && kind === 'agent' })

  const isModelCandidateSelectable = (model: Model, provider?: Provider) =>
    model.isEnabled &&
    Boolean(provider?.isEnabled) &&
    (!activeModelFilter || activeModelFilter(model, provider)) &&
    isModelSelectable(model)

  const defaultModelSelectable =
    open &&
    defaultModel &&
    availableModels.some((model) => model.id === defaultModel.id) &&
    isModelCandidateSelectable(defaultModel, defaultModelProvider)
      ? defaultModel.id
      : null

  const selectableDefaultModelId: UniqueModelId | null = (() => {
    if (!open) return null
    if (kind === 'agent') {
      if (!isCloudSignedIn) return null
      const providerById = new Map(enabledProviders.map((provider) => [provider.id, provider]))
      if (defaultModelSelectable && defaultModel && isDeepSeekModel(defaultModel)) {
        return defaultModelSelectable
      }
      const deepSeekModel = availableModels.find((model) => {
        if (!isDeepSeekModel(model)) return false
        const provider =
          providerById.get(model.providerId) ??
          (defaultModelProvider?.id === model.providerId ? defaultModelProvider : undefined)
        return isModelCandidateSelectable(model, provider)
      })
      return deepSeekModel?.id ?? defaultModelSelectable
    }
    return defaultModelSelectable
  })()
  const autoSelectedDefaultModelIdRef = useRef<UniqueModelId | null>(null)
  const [stepIndex, setStepIndex] = useState(0)
  const [maxStepIndex, setMaxStepIndex] = useState(0)
  const [imagePending, setImagePending] = useState(false)
  const submitPendingRef = useRef(false)
  const mcpInstallDraft = useRef({ pending: 0 })
  const [mcpInstallPending, setMcpInstallPending] = useState(false)
  const [view, setView] = useState<WizardView>(() => getInitialView(initialValues))
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const [created, setCreated] = useState<CreatedResource | null>(null)
  const [editTarget, setEditTarget] = useState<ResourceEditDialogTarget | null>(null)
  const autoAbortRef = useRef<AbortController | null>(null)
  const [autoProgress, setAutoProgress] = useState<AutoConfigProgressView | null>(null)
  const [dialogContentElement, setDialogContentElement] = useState<HTMLDivElement | null>(null)
  const [dialogKey, setDialogKey] = useState(0)
  const pendingCloseActionRef = useRef<(() => void) | null>(null)

  // Combine the parent's async-submit flag with RHF's own isSubmitting so close
  // protection (overlay / Esc / X / knowledge-page navigation) stays locked for the
  // entire submit, not just the window after the parent renders its loading state —
  // otherwise a failure would write its error into an already-closed form.
  const { isSubmitting: isFormSubmitting, isDirty } = useFormState({ control: form.control })
  const submitting = isSubmitting || isFormSubmitting
  const hasDraft =
    view !== 'result' && (isDirty || !!initialValues || view === 'working' || mcpInstallPending || imagePending)
  const requestClose = () => {
    if (submitPendingRef.current || submitting) return
    if (hasDraft) setConfirmDiscard(true)
    else onOpenChange(false)
  }

  const steps = useMemo<{ id: StepId; label: string }[]>(() => {
    const basic = { id: 'basic' as const, label: t('library.config.dialogs.create.step.basic') }
    const systemPrompt = { id: 'system-prompt' as const, label: t('library.config.prompt.label') }
    const knowledge = { id: 'knowledge' as const, label: t('library.config.dialogs.create.step.knowledge') }
    if (kind === 'assistant') return [basic, systemPrompt, knowledge]

    const tools = { id: 'tools' as const, label: t('library.config.dialogs.edit.tools_tab') }
    const capability = { id: 'capability' as const, label: t('library.config.dialogs.create.step.capability') }
    const mcp = { id: 'mcp' as const, label: t('library.config.agent.section.tools.tab.mcp') }
    const channels = { id: 'channels' as const, label: t('settings.channels.title') }
    const advanced = { id: 'advanced' as const, label: t('library.config.dialogs.edit.advanced_tab') }
    const caps = AGENT_RUNTIME_CAPABILITIES[agentType]
    return [
      basic,
      tools,
      ...(caps.skills ? [capability] : []),
      ...(caps.knowledgeBases ? [knowledge] : []),
      ...(caps.mcp ? [mcp] : []),
      channels,
      advanced
    ]
  }, [agentType, kind, t])

  useEffect(() => {
    setStepIndex((index) => Math.min(index, steps.length - 1))
    setMaxStepIndex((index) => Math.min(index, steps.length - 1))
  }, [steps.length])

  // `initialName` seeds the form on open only. Reading it through an effect event keeps it out of the
  // deps, so a caller that passes a still-live value (a search box's query, say) cannot reset a form the
  // user is already filling in — the shared wizard has five callers and a comment would not hold them.
  const resetForOpen = useEffectEvent(() => {
    autoSelectedDefaultModelIdRef.current = null
    form.reset(getDefaultValues(kind, initialName, initialValues))
    form.clearErrors()
    setMcpInstallPending(false)
    setStepIndex(0)
    setMaxStepIndex(0)
    setView(getInitialView(initialValues))
    setCreated(null)
    setConfirmDiscard(false)
  })

  /** Last `(kind, open)` pair this wizard already initialised for. <Activity> destroys the
   * effects of a hidden tab and re-creates them when the tab is shown again, so a re-show
   * with an unchanged pair must not be treated as a fresh open — that would wipe the draft
   * (name / description / prompt) and jump back to step 1. */
  const lastHandledResetKeyRef = useRef<{ kind: ResourceCreateWizardKind; open: boolean } | null>(null)

  useEffect(() => {
    const previous = lastHandledResetKeyRef.current
    if (previous?.kind === kind && previous.open === open) return

    lastHandledResetKeyRef.current = { kind, open }
    mcpInstallDraft.current = { pending: 0 }
    if (!open) return

    resetForOpen()
  }, [kind, open])

  // Preference/model/provider hydration may finish after the dialog opens. Seed only an
  // empty field, and retract only a value that this effect auto-selected if it
  // later falls outside the active model filter.
  useEffect(() => {
    if (!open) {
      autoSelectedDefaultModelIdRef.current = null
      return
    }

    const currentModelId = form.getValues('modelId')
    const autoSelectedModelId = autoSelectedDefaultModelIdRef.current
    if (
      autoSelectedModelId &&
      currentModelId === autoSelectedModelId &&
      selectableDefaultModelId !== autoSelectedModelId
    ) {
      autoSelectedDefaultModelIdRef.current = null
      form.setValue('modelId', null, { shouldDirty: false, shouldTouch: false })
      return
    }

    if (currentModelId || !selectableDefaultModelId) {
      if (autoSelectedModelId && currentModelId !== autoSelectedModelId) {
        autoSelectedDefaultModelIdRef.current = null
      }
      return
    }

    autoSelectedDefaultModelIdRef.current = selectableDefaultModelId
    form.setValue('modelId', selectableDefaultModelId, { shouldDirty: false, shouldTouch: false })
  }, [agentType, form, kind, open, selectableDefaultModelId])

  const isLast = stepIndex === steps.length - 1

  const installDraftMcp = async (install: Promise<McpServer>) => {
    const draft = mcpInstallDraft.current
    draft.pending++
    setMcpInstallPending(true)
    try {
      const server = await install
      if (draft === mcpInstallDraft.current) {
        const ids = form.getValues('mcpServerIds')
        if (!ids.includes(server.id)) form.setValue('mcpServerIds', [...ids, server.id], { shouldDirty: true })
      }
    } finally {
      draft.pending--
      if (draft === mcpInstallDraft.current) setMcpInstallPending(draft.pending > 0)
    }
  }

  const goNext = () => {
    if (mcpInstallDraft.current.pending > 0) return
    if (stepIndex === 0) {
      const { name, modelId } = form.getValues()
      if (!(name.trim().length > 0 && modelId)) return
    }
    const nextIndex = Math.min(stepIndex + 1, steps.length - 1)
    setStepIndex(nextIndex)
    setMaxStepIndex((index) => Math.max(index, nextIndex))
  }
  const goBack = () => setStepIndex((index) => Math.max(index - 1, 0))
  const goToStep = (targetIndex: number) => {
    if (targetIndex === stepIndex || targetIndex > maxStepIndex) return
    if (mcpInstallDraft.current.pending > 0) return
    if (targetIndex > stepIndex) {
      const { name, modelId, channels } = form.getValues()
      if (stepIndex === 0 && !(name.trim().length > 0 && modelId)) return
      if (
        steps[Math.min(stepIndex, steps.length - 1)]?.id === 'channels' &&
        !channels.every((channel) => toAgentChannelDraft(channel, channels) !== null)
      ) {
        return
      }
    }
    setStepIndex(targetIndex)
  }

  const runPendingCloseAction = useCallback(() => {
    const action = pendingCloseActionRef.current
    if (!action) return

    pendingCloseActionRef.current = null
    action()
  }, [])
  const closeBeforeAction = useCallback(
    (action: () => void) => {
      pendingCloseActionRef.current = action
      if (!open) {
        setDialogKey((key) => key + 1)
        runPendingCloseAction()
        return
      }

      setDialogKey((key) => key + 1)
      onOpenChange(false)
    },
    [onOpenChange, open, runPendingCloseAction]
  )

  useEffect(() => {
    if (open) {
      return undefined
    }

    const frameId = window.requestAnimationFrame(runPendingCloseAction)
    return () => window.cancelAnimationFrame(frameId)
  }, [open, runPendingCloseAction])

  /** Saves an uploaded Assistant avatar onto the new Assistant; resolves whether it was saved. */
  const saveAssistantAvatar = async (id: string, data: Uint8Array<ArrayBuffer>): Promise<boolean> => {
    try {
      await ipcApi.request('assistant.set_avatar', { assistantId: id, avatar: { kind: 'image', data } })
      await invalidate([`/assistants/${id}`, '/assistants'])
      return true
    } catch (error) {
      // The resource already exists with its emoji, so this is reported without failing the create.
      toast.error(formatErrorMessageWithPrefix(error, t('library.config.dialogs.create.avatar_save_failed')))
      return false
    }
  }

  /** Resolves whether the resource was created; on success the dialog moves to the result page. */
  const submitValues = async (values: ResourceCreateWizardFormValues, generated = false): Promise<boolean> => {
    if (!values.modelId) return false
    form.clearErrors('root')
    const channels = values.channels.map((channel) => toAgentChannelDraft(channel, values.channels))
    if (channels.some((channel) => channel === null)) {
      form.setError('root', { message: t('library.config.dialogs.create.channels.invalid') })
      return false
    }
    const payload: ResourceCreateWizardValues = {
      avatar: values.avatar,
      // An Agent's image is created with it in one transaction; an Assistant's is saved after.
      ...(kind === 'agent' && values.avatarImage ? { avatarImage: values.avatarImage.data } : {}),
      agentType: values.agentType,
      permissionMode: values.permissionMode,
      name: values.name.trim(),
      modelId: values.modelId,
      description: values.description.trim(),
      prompt: values.prompt.trim(),
      knowledgeBaseIds: values.knowledgeBaseIds,
      skillIds: values.skillIds,
      mcpServerIds: values.mcpServerIds,
      enableWebSearch: values.enableWebSearch,
      disabledTools: values.disabledTools,
      channels: channels.filter((channel) => channel !== null),
      agentSettings: {
        languageMode: values.languageMode,
        languageCustom: values.languageCustom,
        ...(values.agentType === 'claude-code' && !values.claudeCodeNativePromptEnabled
          ? { claudeCodeNativePromptEnabled: false }
          : {}),
        heartbeatEnabled: values.heartbeatEnabled,
        heartbeatInterval: values.heartbeatInterval,
        heartbeatTimeoutMinutes: values.heartbeatTimeoutMinutes,
        envVarsText: values.envVarsText
      }
    }
    try {
      const id = await onSubmit(payload)
      const image = values.avatarImage
      const saved = image && (kind === 'agent' || (await saveAssistantAvatar(id, image.data)))
      const avatarSrc = saved ? image.previewUrl : undefined
      setCreated({ id, values: payload, generated, avatarSrc })
      setView('result')
      return true
    } catch (error) {
      const message =
        error instanceof Error && error.message ? error.message : t('library.config.dialogs.create.submit_failed')
      form.setError('root', { message })
      return false
    }
  }
  const submitForm = form.handleSubmit((values) => submitValues(values))
  const handleCreate = async () => {
    if (submitPendingRef.current || submitting || imagePending || mcpInstallDraft.current.pending > 0) return
    submitPendingRef.current = true
    try {
      await submitForm()
    } finally {
      submitPendingRef.current = false
    }
  }

  // Closing (or hiding) the dialog cancels an in-flight generation.
  useEffect(() => () => autoAbortRef.current?.abort(), [open])

  const handleAutoCreate = async ({ generate, installFeaturedMcpServers }: AutoConfigure) => {
    const values = form.getValues()
    if (!values.modelId || !values.name.trim()) return
    if (!defaultModel && !isDefaultModelLoading) {
      form.setError('root', { message: t('library.config.prompt.no_default_model') })
      return
    }
    form.clearErrors('root')

    const controller = new AbortController()
    const timeout = new AbortController()
    const timer = setTimeout(() => timeout.abort(), AUTO_CREATE_TIMEOUT_MS)
    const signal = AbortSignal.any([controller.signal, timeout.signal])
    const cancelled = new Promise<never>((_, reject) => {
      signal.onabort = () => reject(signal.reason)
    })
    autoAbortRef.current = controller
    setAutoProgress(null)
    setView('working')
    let draft: AutoConfigDraft | null
    try {
      draft = await Promise.race([
        cancelled,
        generate({
          agentType: values.agentType,
          purpose: values.description,
          name: values.name,
          signal,
          onProgress: (progress) => {
            if (!signal.aborted && autoAbortRef.current === controller) setAutoProgress(progress)
          }
        })
      ])
    } catch (error) {
      if (autoAbortRef.current === controller) {
        if (!controller.signal.aborted) {
          form.setError('root', {
            message: timeout.signal.aborted ? t('error.request_timeout') : getErrorMessage(error)
          })
        }
        setView('entry')
      }
      return
    } finally {
      clearTimeout(timer)
      signal.onabort = null
      if (autoAbortRef.current === controller) autoAbortRef.current = null
    }
    // An abort (close or <Activity> hide) returns to the entry so a re-show is not stuck working.
    if (controller.signal.aborted || !draft) {
      if (!draft) form.setError('root', { message: t('library.config.dialogs.create.auto.failed') })
      setView('entry')
      return
    }

    // Submit the merged values without writing the draft into the form, so a failed create
    // leaves the entry (and the manual path) exactly as the user filled it in.
    const generated = draft
    let createdResource = false
    setConfirmDiscard(false)
    submitPendingRef.current = true
    try {
      await form.handleSubmit(async (current) => {
        const merged = {
          ...current,
          ...applyAutoConfigDraft(current, generated, current.avatar !== form.formState.defaultValues?.avatar)
        }
        // Featured MCP servers install before the resource is created, so a failed install creates no resource;
        // servers installed before the failure stay installed for reuse.
        let mcpServerIds: string[]
        try {
          mcpServerIds = await installFeaturedMcpServers(merged.mcpServerIds)
        } catch (error) {
          form.setError('root', { message: formatErrorMessageWithPrefix(error, t('settings.mcp.addError')) })
          return
        }
        createdResource = await submitValues({ ...merged, mcpServerIds }, true)
      })()
    } finally {
      submitPendingRef.current = false
    }
    if (!createdResource) setView('entry')
  }

  const closeThen = (action: () => void) => {
    onOpenChange(false)
    action()
  }

  const title =
    view === 'working'
      ? t('library.config.dialogs.create.result.working_title')
      : view === 'result'
        ? t(
            kind === 'assistant'
              ? 'library.config.dialogs.create.result.assistant_title'
              : 'library.config.dialogs.create.result.agent_title'
          )
        : t(
            kind === 'assistant'
              ? 'library.config.dialogs.create.assistant_title'
              : 'library.config.dialogs.create.agent_title'
          )
  const currentStep = steps[Math.min(stepIndex, steps.length - 1)]

  return (
    <>
      <Dialog
        key={dialogKey}
        open={open}
        onOpenChange={(nextOpen) => {
          if (nextOpen) onOpenChange(true)
          else requestClose()
        }}>
        <DialogContent
          ref={setDialogContentElement}
          guardDismiss={submitting || hasDraft}
          closeOnOverlayClick={!submitting && !hasDraft}
          size="xl"
          className={cn(
            // Narrows with the window instead of filling a small one edge to edge.
            'flex flex-col gap-0 p-0 [--color-ring:var(--foreground)] [--ring:var(--foreground)] [&_input:focus]:outline-none [&_textarea:focus]:outline-none [&_[data-slot=input]:focus]:!border-foreground [&_[data-slot=input]:focus-visible]:!border-foreground [&_[data-slot=textarea-input]:focus]:!border-foreground [&_[data-slot=textarea-input]:focus-visible]:!border-foreground [&_[data-slot=input-group]:focus-within]:!border-foreground [&_[data-slot=input-group]:focus-within]:!outline-none [&_[data-slot=select-trigger]:focus]:!border-foreground [&_[data-slot=select-trigger]:focus-visible]:!border-foreground',
            view === 'entry' ? 'rounded-[23px] sm:max-w-[min(624px,85vw)]' : 'sm:max-w-[min(720px,85vw)]',
            view === 'steps' && 'h-[min(600px,76vh)]',
            resourceDialogCloseButtonClassName,
            view === 'entry' &&
              '[&_[data-slot=dialog-close]]:top-4 [&_[data-slot=dialog-close]]:right-4 [&_[data-slot=dialog-close]]:size-9 [&_[data-slot=dialog-close]]:rounded-[10px]'
          )}
          onPointerDownOutside={(event) => (submitting || hasDraft) && event.preventDefault()}>
          {/* Header — title */}
          <div className={cn(resourceDialogHeaderClassName, view === 'entry' && 'px-[26px] py-[18px]')}>
            <div className="min-w-0">
              <DialogTitle
                className={cn(resourceDialogTitleClassName, view === 'entry' && 'font-bold text-lg leading-[25px]')}>
                {title}
              </DialogTitle>
            </div>
          </div>

          <Form {...form}>
            <form onSubmit={(event) => event.preventDefault()} className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {view === 'entry' ? (
                <>
                  <div className="px-7 pt-5 pb-6">
                    <AutoCreateEntry
                      kind={kind}
                      form={form}
                      portalContainer={dialogContentElement}
                      fallbackAvatar={getResourceCreateDefaultAvatar(kind)}
                      modelFilter={activeModelFilter}
                      includeAgentOnlyModels={kind === 'agent'}
                      disabled={submitting}
                      onImagePendingChange={setImagePending}
                      onSettingsNavigate={closeBeforeAction}
                    />
                  </div>
                  <EntryFooter
                    kind={kind}
                    form={form}
                    isSubmitting={isSubmitting}
                    imagePending={imagePending}
                    onManual={() => {
                      form.clearErrors('root')
                      const { description, prompt } = form.getValues()
                      if (kind === 'agent' && !prompt.trim() && description.trim()) {
                        form.setValue('prompt', description.trim(), { shouldDirty: true })
                      }
                      setView('steps')
                    }}
                    onAuto={(autoConfigure) => void handleAutoCreate(autoConfigure)}
                  />
                </>
              ) : view === 'working' ? (
                <ResourceCreateWorkingView kind={kind} form={form} progress={autoProgress} />
              ) : view === 'result' && created ? (
                <ResourceCreateResultView
                  kind={kind}
                  created={created}
                  onAdjust={() => closeThen(() => setEditTarget({ kind, id: created.id }))}
                  onStart={onStartConversation ? () => closeThen(() => onStartConversation(created.id)) : undefined}
                  onClose={() => onOpenChange(false)}
                />
              ) : (
                <>
                  <div className="flex min-h-0 flex-1">
                    {/* Step rail */}
                    <ol className="w-48 shrink-0 space-y-1 border-border border-r-[0.5px] bg-background-subtle p-3">
                      {steps.map((step, index) => {
                        const active = index === stepIndex
                        const reached = index <= maxStepIndex
                        const clickable = reached && !active
                        return (
                          <li key={step.id}>
                            <MenuItem
                              icon={
                                <span
                                  className={cn(
                                    'flex size-5 shrink-0 items-center justify-center rounded-full font-medium text-[11px]',
                                    active
                                      ? 'bg-foreground text-background'
                                      : reached
                                        ? 'bg-foreground/10 text-foreground'
                                        : 'border border-border text-muted-foreground'
                                  )}>
                                  {index + 1}
                                </span>
                              }
                              label={step.label}
                              active={active}
                              disabled={!clickable || submitting || imagePending || mcpInstallPending}
                              onClick={() => goToStep(index)}
                              aria-current={active ? 'step' : undefined}
                              className={cn(resourceDialogRailItemClassName, 'disabled:opacity-100')}
                            />
                          </li>
                        )
                      })}
                    </ol>

                    {/* Active step */}
                    <ScrollArea
                      contentProps={{ className: cn('px-6 py-5', currentStep.id === 'system-prompt' && 'h-full') }}
                      className="min-w-0 flex-1">
                      {currentStep.id === 'basic' ? (
                        <BasicInfoStep
                          disabled={submitting}
                          onImagePendingChange={setImagePending}
                          form={form}
                          portalContainer={dialogContentElement}
                          fallbackAvatar={getResourceCreateDefaultAvatar(kind)}
                          modelFilter={activeModelFilter}
                          showAgentFields={kind === 'agent'}
                          onSettingsNavigate={closeBeforeAction}
                        />
                      ) : null}
                      {currentStep.id === 'system-prompt' ? (
                        <SystemPromptStep form={form} portalContainer={dialogContentElement} />
                      ) : null}
                      {currentStep.id === 'knowledge' ? (
                        <KnowledgeStep form={form} isSubmitting={submitting} portalContainer={dialogContentElement} />
                      ) : null}
                      {currentStep.id === 'tools' ? <ToolsStep form={form} /> : null}
                      {currentStep.id === 'capability' ? (
                        <CapabilityStep form={form} portalContainer={dialogContentElement} />
                      ) : null}
                      {currentStep.id === 'mcp' ? (
                        <McpStep
                          form={form}
                          onFeaturedInstall={installDraftMcp}
                          isSubmitting={submitting}
                          portalContainer={dialogContentElement}
                        />
                      ) : null}
                      {currentStep.id === 'channels' ? (
                        <ChannelsStep form={form} portalContainer={dialogContentElement} />
                      ) : null}
                      {currentStep.id === 'advanced' ? (
                        <AdvancedStep form={form} portalContainer={dialogContentElement} />
                      ) : null}
                    </ScrollArea>
                  </div>

                  <WizardFooter
                    form={form}
                    stepId={currentStep.id}
                    stepIndex={stepIndex}
                    isLast={isLast}
                    isSubmitting={isSubmitting}
                    imagePending={imagePending}
                    mcpInstallPending={mcpInstallPending}
                    onCancel={requestClose}
                    onBack={goBack}
                    onNext={goNext}
                    onCreate={() => void handleCreate()}
                  />
                </>
              )}
            </form>
          </Form>
          {confirmDiscard && (
            <DiscardChangesDialog
              onCancel={() => setConfirmDiscard(false)}
              onDiscard={() => {
                setConfirmDiscard(false)
                if (submitPendingRef.current || submitting) return
                autoAbortRef.current?.abort()
                onOpenChange(false)
              }}
            />
          )}
        </DialogContent>
      </Dialog>
      {/* Outside the Dialog so it outlives the wizard closing. */}
      {editTarget ? (
        <Suspense fallback={null}>
          <ResourceEditDialogHost target={editTarget} onOpenChange={(nextOpen) => !nextOpen && setEditTarget(null)} />
        </Suspense>
      ) : null}
    </>
  )
}
