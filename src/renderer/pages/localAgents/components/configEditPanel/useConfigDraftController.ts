import { useEffect, useLayoutEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  cliConfigConnectionMatchesProvider,
  extractConfigFromCliConfigDraft,
  extractConnectionFromCliConfigDraft,
  gatewayExpectedModel,
  gatewayModelIdFromAddress,
  getClaudeContextModelId,
  stripClaudeDetailedModels,
  updateCliConfigDraftConfig
} from '@renderer/services/cliConfig'
import { loggerService } from '@renderer/services/LoggerService'
import { toast } from '@renderer/services/toast'
import { getErrorMessage } from '@renderer/utils/error'
import type { CliConfigConnection, CliConfigFileDraft, CliConfigGatewayContext } from '@shared/cliConfig'
import { safeCreateUniqueModelId, sanitizeCliConfigBlob, validateCliConfigDraftForWrite } from '@shared/cliConfig'
import { isUniqueModelId, type Model, parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'
import { CodeCli } from '@shared/types/codeCli'

import {
  createDraftSnapshot,
  createInitialConfigDraftState,
  createManagedConfigDraft,
  isConfigDraftDirty,
  loadInitialConfigDraft,
  resolveManagedDraftOptions
} from './configDraftState'
import type { ClaudeModelMode, ConfigDraft, ConfigEditPanelProps } from './types'

const logger = loggerService.withContext('useConfigDraftController')

interface ConfigDraftControllerOptions extends Pick<
  ConfigEditPanelProps,
  'cliTool' | 'provider' | 'providerConfig' | 'isCurrentProvider' | 'onSubmit'
> {
  apiKeys?: Parameters<typeof cliConfigConnectionMatchesProvider>[3]
  onClose: () => void
  /** Present when editing the Cherry gateway provider — drives gateway-addressed drafts + matching. */
  gateway?: CliConfigGatewayContext
  /** Gateway-routable models by unique id, used for matching and gateway address resolution. */
  models?: Map<UniqueModelId, Model>
  /** True while `models` is still being queried — an empty map is not yet meaningful. */
  isModelsLoading?: boolean
}

interface ConfigDraftController {
  draft: ConfigDraft
  claudeModelMode: ClaudeModelMode
  isForeignDraft: boolean
  submitting: boolean
  canSave: boolean
  onModelSelect: (nextModelId: UniqueModelId | undefined) => void
  onConfigChange: (nextConfig: Record<string, unknown>) => void
  onClaudeModelModeChange: (nextMode: ClaudeModelMode) => void
  onCliConfigFilesChange: (files: CliConfigFileDraft[]) => void
  onSubmit: () => void
}

interface ConfigDraftActionDeps {
  readonly apiKeys: Parameters<typeof cliConfigConnectionMatchesProvider>[3]
  readonly canSave: boolean
  readonly claudeModelMode: ClaudeModelMode
  readonly cliTool: ConfigEditPanelProps['cliTool']
  readonly gateway: CliConfigGatewayContext | undefined
  readonly models: Map<UniqueModelId, Model> | undefined
  readonly onClose: () => void
  readonly onSubmit: ConfigEditPanelProps['onSubmit']
  readonly provider: ConfigEditPanelProps['provider']
  readonly setClaudeModelMode: React.Dispatch<React.SetStateAction<ClaudeModelMode>>
  readonly setDraft: React.Dispatch<React.SetStateAction<ConfigDraft>>
  readonly setIsDirty: React.Dispatch<React.SetStateAction<boolean>>
  readonly setSubmitting: React.Dispatch<React.SetStateAction<boolean>>
  readonly t: ReturnType<typeof useTranslation>['t']
}

interface ConfigDraftInitialLoadSeed {
  readonly cliTool: ConfigEditPanelProps['cliTool']
  readonly gateway: CliConfigGatewayContext | undefined
  readonly initialClaudeModelMode: ClaudeModelMode
  readonly initialConfig: Record<string, unknown>
  readonly initialDraftSeed: ConfigDraft
  readonly initialModelId: UniqueModelId | undefined
  readonly isCurrentProvider: ConfigEditPanelProps['isCurrentProvider']
  readonly providerId: string
}

class ConfigDraftControllerActions {
  private readonly depsRef: { readonly current: ConfigDraftActionDeps }
  private readonly initialSeed: ConfigDraftInitialLoadSeed
  private readonly initialClaudeModelMode: ClaudeModelMode
  private draft: ConfigDraft
  private initialDraftSnapshot: string
  private claudeModelMode: ClaudeModelMode
  private loadId = 0
  private initialLoadHasRun = false

  readonly onModelSelect = (nextModelId: UniqueModelId | undefined) => {
    this.handleModelSelect(nextModelId)
  }

  readonly onConfigChange = (nextConfig: Record<string, unknown>) => {
    this.handleConfigChange(nextConfig)
  }

  readonly onClaudeModelModeChange = (nextMode: ClaudeModelMode) => {
    this.handleClaudeModelModeChange(nextMode)
  }

  readonly onCliConfigFilesChange = (files: CliConfigFileDraft[]) => {
    this.handleCliConfigFilesChange(files)
  }

  readonly onSubmit = async () => {
    await this.handleSubmit()
  }

  constructor(depsRef: { readonly current: ConfigDraftActionDeps }, initialSeed: ConfigDraftInitialLoadSeed) {
    this.depsRef = depsRef
    this.initialSeed = initialSeed
    this.draft = initialSeed.initialDraftSeed
    this.initialDraftSnapshot = createDraftSnapshot(initialSeed.initialDraftSeed)
    this.claudeModelMode = initialSeed.initialClaudeModelMode
    this.initialClaudeModelMode = initialSeed.initialClaudeModelMode
  }

  private computeIsDirty(nextDraft: ConfigDraft, modelMode = this.claudeModelMode) {
    return isConfigDraftDirty({
      cliTool: this.depsRef.current.cliTool,
      initialClaudeModelMode: this.initialClaudeModelMode,
      initialDraftSnapshot: this.initialDraftSnapshot,
      nextDraft,
      nextClaudeModelMode: modelMode
    })
  }

  private commitDraft(next: ConfigDraft | ((prev: ConfigDraft) => ConfigDraft)) {
    const resolved = typeof next === 'function' ? next(this.draft) : next
    this.draft = resolved
    this.depsRef.current.setDraft(resolved)
    this.depsRef.current.setIsDirty(this.computeIsDirty(resolved))
  }

  private connectionMatchesProvider(
    connection: CliConfigConnection | null,
    expectedModelId = this.draft.modelId
  ): boolean {
    const { apiKeys, cliTool, gateway, models, provider } = this.depsRef.current
    // The gateway writes the gateway-addressed id ("providerId:apiModelId"); match against the
    // same string (via the shared helper) so the stored config lights up as active, not foreign.
    const expectedModel = gateway
      ? gatewayExpectedModel(expectedModelId, expectedModelId ? models?.get(expectedModelId)?.apiModelId : undefined)
      : expectedModelId && isUniqueModelId(expectedModelId)
        ? parseUniqueModelId(expectedModelId).modelId
        : undefined
    return cliConfigConnectionMatchesProvider(cliTool, connection, provider, apiKeys, expectedModel)
  }

  private resolveManagedOptions(
    modelMode: ClaudeModelMode,
    config: Record<string, unknown>,
    modelId: UniqueModelId | undefined
  ) {
    const { cliTool, gateway, models, provider } = this.depsRef.current
    return resolveManagedDraftOptions(cliTool, provider.id, modelMode, config, modelId, gateway ? models : undefined)
  }

  private async createManagedDraft(
    nextModelId: UniqueModelId | undefined,
    nextConfig: Record<string, unknown>,
    files?: CliConfigFileDraft[],
    options: { cliConfigModelId?: UniqueModelId; writePrimaryModel?: boolean } = {}
  ): Promise<ConfigDraft> {
    const { cliTool, gateway } = this.depsRef.current
    return createManagedConfigDraft({
      cliTool,
      modelId: nextModelId,
      config: nextConfig,
      files,
      options,
      gateway
    })
  }

  private loadManagedDraft(
    nextModelId: UniqueModelId | undefined,
    nextConfig: Record<string, unknown>,
    files?: CliConfigFileDraft[],
    options?: { cliConfigModelId?: UniqueModelId; writePrimaryModel?: boolean }
  ) {
    const currentLoadId = ++this.loadId
    void this.createManagedDraft(nextModelId, nextConfig, files, options).then((nextDraft) => {
      if (currentLoadId !== this.loadId) return
      this.commitDraft(nextDraft)
    })
  }

  runInitialLoad() {
    if (this.initialLoadHasRun) return
    this.initialLoadHasRun = true

    const { gateway, models } = this.depsRef.current
    const currentLoadId = ++this.loadId
    void loadInitialConfigDraft({
      cliTool: this.initialSeed.cliTool,
      providerId: this.initialSeed.providerId,
      isCurrentProvider: this.initialSeed.isCurrentProvider,
      initialModelId: this.initialSeed.initialModelId,
      initialConfig: this.initialSeed.initialConfig,
      initialClaudeModelMode: this.initialSeed.initialClaudeModelMode,
      initialDraftSeed: this.initialSeed.initialDraftSeed,
      connectionMatchesProvider: (connection, expectedModelId) =>
        this.connectionMatchesProvider(connection, expectedModelId),
      gateway: this.initialSeed.gateway,
      gatewayModels: gateway ? models : undefined
    }).then((nextDraft) => {
      if (currentLoadId !== this.loadId) return
      this.draft = nextDraft
      this.initialDraftSnapshot = createDraftSnapshot(nextDraft)
      this.depsRef.current.setDraft(nextDraft)
      this.depsRef.current.setIsDirty(false)
    })
  }

  private handleModelSelect(nextModelId: UniqueModelId | undefined) {
    const { cliTool } = this.depsRef.current
    const current = this.draft
    const nextConfig = cliTool === CodeCli.CLAUDE_CODE ? stripClaudeDetailedModels(current.config) : current.config
    this.commitDraft({
      ...current,
      modelId: nextModelId,
      config: nextConfig,
      files: current.files,
      connection: null,
      mode: 'managed',
      error: ''
    })
    if (nextModelId) {
      this.loadManagedDraft(nextModelId, nextConfig, current.files, {
        cliConfigModelId: nextModelId,
        writePrimaryModel: true
      })
    }
  }

  private handleConfigChange(nextConfig: Record<string, unknown>) {
    const { claudeModelMode: currentMode, cliTool } = this.depsRef.current
    const sanitizedConfig = sanitizeCliConfigBlob(cliTool, nextConfig)
    const current = this.draft
    if (current.mode === 'foreign') {
      try {
        const nextFiles = updateCliConfigDraftConfig(cliTool, current.files, sanitizedConfig)
        this.commitDraft({ ...current, config: sanitizedConfig, files: nextFiles, error: '' })
      } catch (error) {
        this.commitDraft({
          ...current,
          config: sanitizedConfig,
          error: getErrorMessage(error)
        })
      }
    } else {
      this.commitDraft({ ...current, config: sanitizedConfig, error: '' })
      this.loadManagedDraft(
        current.modelId,
        sanitizedConfig,
        current.files,
        this.resolveManagedOptions(currentMode, sanitizedConfig, current.modelId)
      )
    }
  }

  private handleClaudeModelModeChange(nextMode: ClaudeModelMode) {
    const { claudeModelMode: currentMode, setClaudeModelMode, setIsDirty } = this.depsRef.current
    if (nextMode === currentMode) return
    this.claudeModelMode = nextMode
    setClaudeModelMode(nextMode)
    setIsDirty(this.computeIsDirty(this.draft, nextMode))
  }

  private handleCliConfigFilesChange(files: CliConfigFileDraft[]) {
    const { cliTool, gateway, models, provider } = this.depsRef.current
    const current = this.draft
    try {
      validateCliConfigDraftForWrite(files)
    } catch (error) {
      this.commitDraft({ ...current, files, error: getErrorMessage(error) })
      return
    }

    const connection = extractConnectionFromCliConfigDraft(cliTool, files)
    const nextConfig = sanitizeCliConfigBlob(cliTool, extractConfigFromCliConfigDraft(cliTool, files) ?? current.config)
    // In gateway mode the committed modelId must be a real UniqueModelId (the synthetic gateway
    // provider owns no models). When none is selected yet, reverse-resolve the raw file's gateway
    // address so a hand-edited model resolves to a real model instead of being silently dropped.
    const resolvedModelId =
      gateway && !current.modelId ? gatewayModelIdFromAddress(connection?.model, models) : current.modelId
    // Foreign when the raw connection doesn't match, or (gateway) when it names a model we can't
    // resolve to an enabled one — either way persist the files verbatim rather than committing a
    // managed draft with no model, which the submit path would silently discard.
    const isForeign =
      !!connection && (!this.connectionMatchesProvider(connection, resolvedModelId) || (gateway && !resolvedModelId))
    if (isForeign) {
      this.commitDraft({
        ...current,
        config: nextConfig,
        files,
        connection,
        mode: 'foreign',
        error: ''
      })
    } else {
      this.commitDraft({
        ...current,
        // connection.model is parsed from a user-edited raw file; fall back to the current model
        // when it cannot form a valid unique id. In gateway mode use the reverse-resolved id (the
        // parsed value is a gateway address "providerId:apiModelId", not a model of the synthetic
        // provider — recombining it with provider.id would corrupt the stored UniqueModelId).
        modelId: gateway
          ? resolvedModelId
          : connection?.model
            ? (safeCreateUniqueModelId(provider.id, connection.model) ?? current.modelId)
            : current.modelId,
        config: nextConfig,
        files,
        connection: null,
        mode: 'managed',
        error: ''
      })
    }
  }

  private async handleSubmit() {
    const {
      canSave,
      claudeModelMode: currentMode,
      cliTool,
      gateway,
      models,
      onClose,
      onSubmit: submitCallback,
      provider,
      setSubmitting,
      t
    } = this.depsRef.current
    if (!canSave) return
    const current = this.draft
    try {
      setSubmitting(true)
      if (current.mode === 'foreign') {
        await submitCallback({
          ...(current.modelId ? { modelId: current.modelId } : {}),
          cliConfigFiles: current.files,
          cliConfigOnly: true
        })
      } else {
        const isClaudeDetailedSubmit = cliTool === CodeCli.CLAUDE_CODE && currentMode === 'detailed'
        const sanitizedConfig = sanitizeCliConfigBlob(cliTool, current.config)
        const cliConfigModelId = isClaudeDetailedSubmit
          ? getClaudeContextModelId(provider.id, sanitizedConfig, gateway ? models : undefined)
          : current.modelId
        const nextConfig =
          cliTool === CodeCli.CLAUDE_CODE && !isClaudeDetailedSubmit
            ? stripClaudeDetailedModels(sanitizedConfig)
            : sanitizedConfig
        const submitDraft = cliConfigModelId
          ? await this.createManagedDraft(current.modelId, nextConfig, current.files, {
              cliConfigModelId,
              writePrimaryModel: !isClaudeDetailedSubmit
            })
          : null
        if (submitDraft?.error) {
          this.commitDraft(submitDraft)
          return
        }
        await submitCallback({
          modelId: isClaudeDetailedSubmit ? undefined : current.modelId,
          cliConfigModelId,
          config: nextConfig,
          ...(submitDraft ? { cliConfigFiles: submitDraft.files } : {}),
          writePrimaryModel: !isClaudeDetailedSubmit
        })
      }
      onClose()
    } catch (err) {
      // Keep the dialog open so the user's edits survive a failed apply.
      logger.error('Failed to save CLI provider config', err as Error)
      toast.error(t('code.apply_failed'))
    } finally {
      setSubmitting(false)
    }
  }
}

/* oxlint-disable react-doctor/no-event-handler -- ConfigEditPanel is keyed by tool/provider, so prop changes remount instead of driving event-like effects. */
export function useConfigDraftController({
  onClose,
  cliTool,
  provider,
  providerConfig,
  isCurrentProvider,
  apiKeys,
  gateway,
  models,
  isModelsLoading,
  onSubmit
}: ConfigDraftControllerOptions): ConfigDraftController {
  const { t } = useTranslation()
  const [initialState] = useState(() => createInitialConfigDraftState(cliTool, providerConfig))

  const [draft, setDraft] = useState<ConfigDraft>(initialState.draft)
  const [claudeModelMode, setClaudeModelMode] = useState<ClaudeModelMode>(initialState.claudeModelMode)
  const [submitting, setSubmitting] = useState(false)
  const [isDirty, setIsDirty] = useState(false)

  const isForeignDraft = draft.mode === 'foreign'

  // A managed submit needs something to address the CLI file with — the primary model in common
  // mode, a resolvable role model in detailed mode. Without it the parent skips the write, so the
  // active provider's files would keep their old contents while the preference moved on (either
  // mode flip can land here). Mirror the parent's rejection by refusing to arm Save at all.
  const managedSubmitModelId = resolveManagedDraftOptions(
    cliTool,
    provider.id,
    claudeModelMode,
    draft.config,
    draft.modelId,
    gateway ? models : undefined
  ).cliConfigModelId
  const canSubmit = isForeignDraft
    ? draft.files.length > 0 && !draft.error
    : !draft.error && !(isCurrentProvider && !managedSubmitModelId)
  const canSave = canSubmit && isDirty

  const [depsRef] = useState<{ current: ConfigDraftActionDeps }>(() => ({
    current: {
      apiKeys,
      canSave,
      claudeModelMode,
      cliTool,
      gateway,
      models,
      onClose,
      onSubmit,
      provider,
      setClaudeModelMode,
      setDraft,
      setIsDirty,
      setSubmitting,
      t
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      apiKeys,
      canSave,
      claudeModelMode,
      cliTool,
      gateway,
      models,
      onClose,
      onSubmit,
      provider,
      setClaudeModelMode,
      setDraft,
      setIsDirty,
      setSubmitting,
      t
    }
  }, [depsRef, apiKeys, canSave, claudeModelMode, cliTool, gateway, models, onClose, onSubmit, provider, t])

  const [actions] = useState(
    () =>
      new ConfigDraftControllerActions(depsRef, {
        cliTool,
        gateway,
        initialClaudeModelMode: initialState.claudeModelMode,
        initialConfig: initialState.config,
        initialDraftSeed: initialState.draft,
        initialModelId: initialState.modelId,
        isCurrentProvider,
        providerId: provider.id
      })
  )

  /* oxlint-disable react-doctor/no-pass-data-to-parent -- Reads external CLI config files after the keyed dialog mounts and commits the loaded local draft state. */
  useEffect(() => {
    if (apiKeys === undefined) return // wait for the apiKeys query to resolve (even to an empty array) before judging managed/foreign
    if (isModelsLoading) return // likewise for the gateway model map: an in-flight query looks identical to "no routable model"
    actions.runInitialLoad()
    // Re-runs before the gates pass are free — `initialLoadHasRun` latches the one real load.
  }, [actions, apiKeys, isModelsLoading, models])
  /* oxlint-enable react-doctor/no-pass-data-to-parent */

  return {
    draft,
    claudeModelMode,
    isForeignDraft,
    submitting,
    canSave,
    onModelSelect: actions.onModelSelect,
    onConfigChange: actions.onConfigChange,
    onClaudeModelModeChange: actions.onClaudeModelModeChange,
    onCliConfigFilesChange: actions.onCliConfigFilesChange,
    onSubmit: actions.onSubmit
  }
}
/* oxlint-enable react-doctor/no-event-handler */
