import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { type InlineErrorDetailInput, toastAppError } from '@renderer/services/AppErrorDetailService'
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
  'open' | 'cliTool' | 'provider' | 'providerConfig' | 'isCurrentProvider' | 'onSubmit'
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
  /** The last failed save, shown in the dialog while it stays open for a retry. */
  saveFailure: InlineErrorDetailInput | null
  canSave: boolean
  onModelSelect: (nextModelId: UniqueModelId | undefined) => void
  onConfigChange: (nextConfig: Record<string, unknown>) => void
  onClaudeModelModeChange: (nextMode: ClaudeModelMode) => void
  onCliConfigFilesChange: (files: CliConfigFileDraft[]) => void
  onSubmit: () => void
}

/* oxlint-disable react-doctor/no-event-handler -- ConfigEditPanel is keyed by tool/provider, so prop changes remount instead of driving event-like effects. */
export function useConfigDraftController({
  open = true,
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
  const initialState = createInitialConfigDraftState(cliTool, providerConfig)
  const initialModelId = initialState.modelId
  const initialConfig = initialState.config
  const initialClaudeModelMode = initialState.claudeModelMode
  const initialDraftSeed = initialState.draft

  const [draft, setDraft] = useState<ConfigDraft>(initialDraftSeed)
  const [claudeModelMode, setClaudeModelMode] = useState<ClaudeModelMode>(initialClaudeModelMode)
  const [submitting, setSubmitting] = useState(false)
  // In the dialog, not a toast: the dialog traps focus, so a toast's Details is out of keyboard reach.
  const [saveFailure, setSaveFailure] = useState<InlineErrorDetailInput | null>(null)
  const [isDirty, setIsDirty] = useState(false)

  const draftRef = useRef<ConfigDraft>(initialDraftSeed)
  const initialDraftSnapshotRef = useRef<string | undefined>(undefined)
  const claudeModelModeRef = useRef<ClaudeModelMode>(initialClaudeModelMode)
  const initialClaudeModelModeRef = useRef<ClaudeModelMode>(initialClaudeModelMode)
  const loadIdRef = useRef(0)
  const apiKeysRef = useRef<Parameters<typeof cliConfigConnectionMatchesProvider>[3]>(undefined)
  const initialLoadHasRunRef = useRef(false)
  // Ended on close or unmount: Escape dismisses the dialog mid-save, so a late failure needs the toast.
  const sessionRef = useRef(0)
  useEffect(() => {
    if (!open) sessionRef.current++
  }, [open])
  useEffect(
    () => () => {
      sessionRef.current++
    },
    []
  )

  if (initialDraftSnapshotRef.current === undefined) {
    initialDraftSnapshotRef.current = createDraftSnapshot(initialDraftSeed)
  }

  /* oxlint-disable react-doctor/no-pass-data-to-parent -- Reads external CLI config files after the keyed dialog mounts and commits the loaded local draft state. */
  useEffect(() => {
    apiKeysRef.current = apiKeys
  }, [apiKeys])

  const computeIsDirty = useCallback(
    (nextDraft: ConfigDraft, modelMode = claudeModelModeRef.current) => {
      return isConfigDraftDirty({
        cliTool,
        initialClaudeModelMode: initialClaudeModelModeRef.current,
        initialDraftSnapshot: initialDraftSnapshotRef.current,
        nextDraft,
        nextClaudeModelMode: modelMode
      })
    },
    [cliTool]
  )

  const commitDraft = useCallback(
    (next: ConfigDraft | ((prev: ConfigDraft) => ConfigDraft)) => {
      const resolved = typeof next === 'function' ? next(draftRef.current) : next
      draftRef.current = resolved
      setDraft(resolved)
      setIsDirty(computeIsDirty(resolved))
    },
    [computeIsDirty]
  )

  const isForeignDraft = draft.mode === 'foreign'

  const connectionMatchesProvider = useCallback(
    (connection: CliConfigConnection | null, expectedModelId = draftRef.current.modelId): boolean => {
      // The gateway writes the gateway-addressed id ("providerId:apiModelId"); match against the
      // same string (via the shared helper) so the stored config lights up as active, not foreign.
      const expectedModel = gateway
        ? gatewayExpectedModel(expectedModelId, expectedModelId ? models?.get(expectedModelId)?.apiModelId : undefined)
        : expectedModelId && isUniqueModelId(expectedModelId)
          ? parseUniqueModelId(expectedModelId).modelId
          : undefined
      return cliConfigConnectionMatchesProvider(cliTool, connection, provider, apiKeysRef.current, expectedModel)
    },
    [cliTool, provider, gateway, models]
  )

  const resolveManagedOptions = useCallback(
    (modelMode: ClaudeModelMode, config: Record<string, unknown>, modelId: UniqueModelId | undefined) =>
      resolveManagedDraftOptions(cliTool, provider.id, modelMode, config, modelId, gateway ? models : undefined),
    [cliTool, gateway, models, provider.id]
  )

  const createManagedDraft = useCallback(
    async (
      nextModelId: UniqueModelId | undefined,
      nextConfig: Record<string, unknown>,
      files?: CliConfigFileDraft[],
      options: { cliConfigModelId?: UniqueModelId; writePrimaryModel?: boolean } = {}
    ): Promise<ConfigDraft> =>
      createManagedConfigDraft({
        cliTool,
        modelId: nextModelId,
        config: nextConfig,
        files,
        options,
        gateway
      }),
    [cliTool, gateway]
  )

  const loadManagedDraft = useCallback(
    (
      nextModelId: UniqueModelId | undefined,
      nextConfig: Record<string, unknown>,
      files?: CliConfigFileDraft[],
      options?: { cliConfigModelId?: UniqueModelId; writePrimaryModel?: boolean }
    ) => {
      const loadId = ++loadIdRef.current
      void createManagedDraft(nextModelId, nextConfig, files, options).then((nextDraft) => {
        if (loadId !== loadIdRef.current) return
        commitDraft(nextDraft)
      })
    },
    [commitDraft, createManagedDraft]
  )

  const initialLoadContextRef = useRef({
    isCurrentProvider,
    cliTool,
    providerId: provider.id,
    initialModelId,
    initialConfig,
    initialClaudeModelMode,
    initialDraftSeed,
    gateway
  })

  useEffect(() => {
    if (initialLoadHasRunRef.current) return
    if (apiKeys === undefined) return // wait for the apiKeys query to resolve (even to an empty array) before judging managed/foreign
    if (isModelsLoading) return // likewise for the gateway model map: an in-flight query looks identical to "no routable model"
    initialLoadHasRunRef.current = true

    const {
      isCurrentProvider,
      cliTool,
      providerId,
      initialModelId,
      initialConfig,
      initialClaudeModelMode,
      initialDraftSeed,
      gateway
    } = initialLoadContextRef.current
    const commitLoadedDraft = (nextDraft: ConfigDraft) => {
      draftRef.current = nextDraft
      initialDraftSnapshotRef.current = createDraftSnapshot(nextDraft)
      setDraft(nextDraft)
      setIsDirty(false)
    }
    const loadId = ++loadIdRef.current
    void loadInitialConfigDraft({
      cliTool,
      providerId,
      isCurrentProvider,
      initialModelId,
      initialConfig,
      initialClaudeModelMode,
      initialDraftSeed,
      // Read live rather than from the ref: both close over `models`, and a first-frame snapshot
      // would judge managed/foreign against a model map that had not loaded yet.
      connectionMatchesProvider,
      gateway,
      gatewayModels: gateway ? models : undefined
    }).then((nextDraft) => {
      if (loadId !== loadIdRef.current) return
      commitLoadedDraft(nextDraft)
    })
    // Re-runs before the gates pass are free — `initialLoadHasRunRef` latches the one real load.
  }, [apiKeys, isModelsLoading, connectionMatchesProvider, models])
  /* oxlint-enable react-doctor/no-pass-data-to-parent */

  // A managed submit needs something to address the CLI file with — the primary model in common
  // mode, a resolvable role model in detailed mode. Without it the parent skips the write, so the
  // active provider's files would keep their old contents while the preference moved on (either
  // mode flip can land here). Mirror the parent's rejection by refusing to arm Save at all.
  const managedSubmitModelId = resolveManagedOptions(claudeModelMode, draft.config, draft.modelId).cliConfigModelId
  const canSubmit = isForeignDraft
    ? draft.files.length > 0 && !draft.error
    : !draft.error && !(isCurrentProvider && !managedSubmitModelId)
  const canSave = canSubmit && isDirty

  const handleModelSelect = useCallback(
    (nextModelId: UniqueModelId | undefined) => {
      const current = draftRef.current
      const nextConfig = cliTool === CodeCli.CLAUDE_CODE ? stripClaudeDetailedModels(current.config) : current.config
      commitDraft({
        ...current,
        modelId: nextModelId,
        config: nextConfig,
        files: current.files,
        connection: null,
        mode: 'managed',
        error: ''
      })
      if (nextModelId) {
        loadManagedDraft(nextModelId, nextConfig, current.files, {
          cliConfigModelId: nextModelId,
          writePrimaryModel: true
        })
      }
    },
    [cliTool, commitDraft, loadManagedDraft]
  )

  const handleConfigChange = useCallback(
    (nextConfig: Record<string, unknown>) => {
      const sanitizedConfig = sanitizeCliConfigBlob(cliTool, nextConfig)
      const current = draftRef.current
      if (current.mode === 'foreign') {
        try {
          const nextFiles = updateCliConfigDraftConfig(cliTool, current.files, sanitizedConfig)
          commitDraft({ ...current, config: sanitizedConfig, files: nextFiles, error: '' })
        } catch (error) {
          commitDraft({
            ...current,
            config: sanitizedConfig,
            error: error instanceof Error ? error.message : String(error)
          })
        }
      } else {
        commitDraft({ ...current, config: sanitizedConfig, error: '' })
        loadManagedDraft(
          current.modelId,
          sanitizedConfig,
          current.files,
          resolveManagedOptions(claudeModelMode, sanitizedConfig, current.modelId)
        )
      }
    },
    [claudeModelMode, cliTool, commitDraft, loadManagedDraft, resolveManagedOptions]
  )

  const handleClaudeModelModeChange = useCallback(
    (nextMode: ClaudeModelMode) => {
      if (nextMode === claudeModelMode) return
      claudeModelModeRef.current = nextMode
      setClaudeModelMode(nextMode)
      setIsDirty(computeIsDirty(draftRef.current, nextMode))
    },
    [claudeModelMode, computeIsDirty]
  )

  const handleCliConfigFilesChange = useCallback(
    (files: CliConfigFileDraft[]) => {
      const current = draftRef.current
      try {
        validateCliConfigDraftForWrite(files)
      } catch (error) {
        commitDraft({ ...current, files, error: error instanceof Error ? error.message : String(error) })
        return
      }

      const connection = extractConnectionFromCliConfigDraft(cliTool, files)
      const nextConfig = sanitizeCliConfigBlob(
        cliTool,
        extractConfigFromCliConfigDraft(cliTool, files) ?? current.config
      )
      // In gateway mode the committed modelId must be a real UniqueModelId (the synthetic gateway
      // provider owns no models). When none is selected yet, reverse-resolve the raw file's gateway
      // address so a hand-edited model resolves to a real model instead of being silently dropped.
      const resolvedModelId =
        gateway && !current.modelId ? gatewayModelIdFromAddress(connection?.model, models) : current.modelId
      // Foreign when the raw connection doesn't match, or (gateway) when it names a model we can't
      // resolve to an enabled one — either way persist the files verbatim rather than committing a
      // managed draft with no model, which the submit path would silently discard.
      const isForeign =
        !!connection && (!connectionMatchesProvider(connection, resolvedModelId) || (gateway && !resolvedModelId))
      if (isForeign) {
        commitDraft({
          ...current,
          config: nextConfig,
          files,
          connection,
          mode: 'foreign',
          error: ''
        })
      } else {
        commitDraft({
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
    },
    [cliTool, connectionMatchesProvider, commitDraft, provider.id, gateway, models]
  )

  const handleSubmit = useCallback(async () => {
    if (!canSave) return
    const current = draftRef.current
    const session = sessionRef.current
    setSaveFailure(null)
    try {
      setSubmitting(true)
      if (current.mode === 'foreign') {
        await onSubmit({
          ...(current.modelId ? { modelId: current.modelId } : {}),
          cliConfigFiles: current.files,
          cliConfigOnly: true
        })
      } else {
        const isClaudeDetailedSubmit = cliTool === CodeCli.CLAUDE_CODE && claudeModelMode === 'detailed'
        const sanitizedConfig = sanitizeCliConfigBlob(cliTool, current.config)
        const cliConfigModelId = isClaudeDetailedSubmit
          ? getClaudeContextModelId(provider.id, sanitizedConfig, gateway ? models : undefined)
          : current.modelId
        const nextConfig =
          cliTool === CodeCli.CLAUDE_CODE && !isClaudeDetailedSubmit
            ? stripClaudeDetailedModels(sanitizedConfig)
            : sanitizedConfig
        const submitDraft = cliConfigModelId
          ? await createManagedDraft(current.modelId, nextConfig, current.files, {
              cliConfigModelId,
              writePrimaryModel: !isClaudeDetailedSubmit
            })
          : null
        if (submitDraft?.error) {
          commitDraft(submitDraft)
          return
        }
        await onSubmit({
          modelId: isClaudeDetailedSubmit ? undefined : current.modelId,
          cliConfigModelId,
          config: nextConfig,
          ...(submitDraft ? { cliConfigFiles: submitDraft.files } : {}),
          writePrimaryModel: !isClaudeDetailedSubmit
        })
      }
      if (session === sessionRef.current) onClose()
    } catch (err) {
      logger.error('Failed to save CLI provider config', err as Error)
      const failure = {
        message: t('code.apply_failed'),
        source: 'code.config',
        operation: 'code_cli.save_provider_config'
      }
      if (session === sessionRef.current) {
        // Keep the dialog open so the user's edits survive a failed apply.
        setSaveFailure({ error: err, ...failure })
      } else {
        toastAppError(failure.message, err, failure)
      }
    } finally {
      setSubmitting(false)
    }
  }, [
    canSave,
    claudeModelMode,
    cliTool,
    commitDraft,
    createManagedDraft,
    gateway,
    models,
    onSubmit,
    onClose,
    provider.id,
    t
  ])

  return {
    draft,
    claudeModelMode,
    isForeignDraft,
    submitting,
    saveFailure,
    canSave,
    onModelSelect: handleModelSelect,
    onConfigChange: handleConfigChange,
    onClaudeModelModeChange: handleClaudeModelModeChange,
    onCliConfigFilesChange: handleCliConfigFilesChange,
    onSubmit: handleSubmit
  }
}
/* oxlint-enable react-doctor/no-event-handler */
