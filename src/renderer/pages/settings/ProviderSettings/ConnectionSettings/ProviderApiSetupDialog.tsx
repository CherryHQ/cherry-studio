import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  Circle,
  CircleAlert,
  CircleX,
  Eye,
  EyeOff,
  LoaderCircle
} from 'lucide-react'
import { type Dispatch, type SetStateAction, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  NormalTooltip,
  Tooltip
} from '@cherrystudio/ui'
import { DIALOG_UNMOUNT_DELAY_MS } from '@cherrystudio/ui/utils'
import { useModelMutations } from '@renderer/hooks/useModel'
import { useProvider, useProviderApiKeys } from '@renderer/hooks/useProvider'
import { useVaultSecretReveal } from '@renderer/hooks/useVaultSecretReveal'
import { cn } from '@renderer/utils/style'
import { vaultMask, asMaskedEntry } from '@renderer/utils/vaultCredentials'
import type { Model, UniqueModelId } from '@shared/data/types/model'
import type { ApiKeyEntry } from '@shared/data/types/provider'
import { matchesPreset } from '@shared/utils/provider'
import { isSensitiveKey } from '@shared/utils/redaction'
import { providerApiKey } from '@shared/utils/vault'

import { ProviderAvatar } from '../components/ProviderAvatar'
import { mergeProviderApiKeyEntries, parseProviderApiKeys } from '../hooks/providerSetting/useProviderApiKey'
import { useProviderMeta } from '../hooks/providerSetting/useProviderMeta'
import {
  ModelListSyncContent,
  ProviderModelAddDialog,
  useModelListSyncView,
  useProviderModelPullReconcile
} from '../ModelList'
import { ProviderHelpLink, providerListClasses } from '../primitives/ProviderSettingsPrimitives'
import DoubaoSetupGuide from '../ProviderSpecific/DoubaoSetupGuide'
import { checkApi, getModelHealthCheckSkipReason } from '../utils/healthCheck'
import {
  getProviderSetupErrorDetails,
  MIN_MASKABLE_SECRET_LENGTH,
  persistProviderModels
} from '../utils/providerModelSetup'

const VERIFICATION_STEP_FEEDBACK_DURATION_MS = 400

export type ProviderApiSetupInitialStep = 'api-key' | 'models'
type ProviderApiSetupStep = ProviderApiSetupInitialStep | 'verification'

interface ProviderApiSetupDialogProps {
  providerId: string
  initialStep: ProviderApiSetupInitialStep
  onClose: () => void
}

type SetupBusyState =
  | 'saving-key-close'
  | 'saving-key-next'
  | 'loading-models'
  | 'creating-models'
  | 'checking'
  | 'enabling'
  | null
type SetupErrorKind = 'api-key' | 'models' | 'create' | 'check' | 'enable'
type VerificationStep = 'models' | 'check' | 'enable'
type VerificationStepStatus = 'pending' | 'active' | 'complete' | 'error' | 'warning'

interface SetupError {
  kind: SetupErrorKind
  message: string
}

interface ErrorMaskingSnapshot {
  apiKey: string
  apiKeysDataKeys: NonNullable<ReturnType<typeof useProviderApiKeys>['data']>['keys'] | undefined
  extraHeaders: Record<string, unknown> | undefined
  storedApiKeyEntries: ApiKeyEntry[]
}

interface ProviderApiSetupDeps {
  apiKey: string
  apiKeysDataKeys: NonNullable<ReturnType<typeof useProviderApiKeys>['data']>['keys'] | undefined
  canDismissDialog: boolean
  createModels: ReturnType<typeof useModelMutations>['createModels']
  enableProvider: ReturnType<typeof useProvider>['enableProvider']
  filteredModels: ReturnType<typeof useModelListSyncView>['filteredModels']
  hasStoredApiKey: boolean
  isBusy: boolean
  localModelIds: Set<UniqueModelId>
  localModels: readonly Model[]
  onClose: () => void
  probeModel: Model | undefined
  provider: ReturnType<typeof useProvider>['provider']
  reloadModels: ReturnType<typeof useProviderModelPullReconcile>['reloadModels']
  revealHide: () => void
  selectedModels: Model[]
  setApiKey: Dispatch<SetStateAction<string>>
  setBusyState: Dispatch<SetStateAction<SetupBusyState>>
  setCompletedVerificationSteps: Dispatch<SetStateAction<Set<VerificationStep>>>
  setDialogOpen: Dispatch<SetStateAction<boolean>>
  setError: Dispatch<SetStateAction<SetupError | null>>
  setManualModelDialogOpen: Dispatch<SetStateAction<boolean>>
  setModelViewResetVersion: Dispatch<SetStateAction<number>>
  setPendingManualModelIds: Dispatch<SetStateAction<UniqueModelId[]>>
  setRequiresManualConfirmation: Dispatch<SetStateAction<boolean>>
  setSavedApiKeyEntries: Dispatch<SetStateAction<ApiKeyEntry[] | null>>
  setSelectedModelIds: Dispatch<SetStateAction<Set<UniqueModelId>>>
  setSetupSucceeded: Dispatch<SetStateAction<boolean>>
  setStep: Dispatch<SetStateAction<ProviderApiSetupStep>>
  storedApiKeyEntries: ApiKeyEntry[]
  t: ReturnType<typeof useTranslation>['t']
  updateApiKeys: ReturnType<typeof useProvider>['updateApiKeys']
  updateModels: ReturnType<typeof useModelMutations>['updateModels']
  updateProvider: ReturnType<typeof useProvider>['updateProvider']
}

class ProviderApiSetupController {
  private readonly depsRef: { current: ProviderApiSetupDeps }
  private closeTimer: ReturnType<typeof setTimeout> | null = null
  private readonly persistedModels = new Map<UniqueModelId, Model>()
  private modelsPersisted = false
  private probeSucceededModelId: string | null = null

  constructor(depsRef: { current: ProviderApiSetupDeps }) {
    this.depsRef = depsRef
  }

  clearCloseTimer = () => {
    if (this.closeTimer === null) {
      return
    }

    clearTimeout(this.closeTimer)
    this.closeTimer = null
  }

  requestClose = () => {
    this.clearCloseTimer()
    this.depsRef.current.setDialogOpen(false)
    this.closeTimer = setTimeout(() => {
      this.closeTimer = null
      this.depsRef.current.onClose()
    }, DIALOG_UNMOUNT_DELAY_MS)
  }

  private captureMaskingSnapshot(): ErrorMaskingSnapshot {
    const { apiKey, apiKeysDataKeys, provider, storedApiKeyEntries } = this.depsRef.current
    return {
      apiKey,
      apiKeysDataKeys,
      extraHeaders: provider?.settings?.extraHeaders,
      storedApiKeyEntries
    }
  }

  private createError(
    kind: SetupErrorKind,
    fallbackKey: string,
    cause: unknown,
    maskingSnapshot: ErrorMaskingSnapshot = this.captureMaskingSnapshot()
  ): SetupError {
    const { t } = this.depsRef.current
    const { apiKey, apiKeysDataKeys, extraHeaders, storedApiKeyEntries } = maskingSnapshot
    const fallback = t(fallbackKey)
    const apiKeySecrets = [...parseProviderApiKeys(apiKey), ...storedApiKeyEntries.map((entry) => entry.key)]
    const hasUnmaskableApiKey = apiKeySecrets.some((key) => {
      const length = key.trim().length
      return length > 0 && length < MIN_MASKABLE_SECRET_LENGTH
    })
    const hasRedactedStoredApiKey = storedApiKeyEntries.some(
      (entry) => entry.isEnabled && (!entry.key.trim() || entry.key.startsWith(vaultMask))
    )
    const canSafelyShowSummary =
      !hasUnmaskableApiKey &&
      !hasRedactedStoredApiKey &&
      (apiKeysDataKeys?.length === 0 || (apiKey.trim().length > 0 && !apiKeysDataKeys?.length))
    const headerSecrets = Object.entries(extraHeaders ?? {}).flatMap(([headerName, headerValue]) => {
      let value: string
      try {
        value = String(headerValue ?? '').trim()
      } catch {
        return []
      }
      const segments = value.split(';')
      const segmentValues = segments.flatMap((segment) => {
        const separator = segment.indexOf('=')
        return separator === -1 ? [] : [segment.slice(separator + 1).trim()]
      })
      const schemeRemainder =
        isSensitiveKey(headerName) || /^(?:Bearer|Basic|Token|Bot)\s/i.test(value)
          ? /^\S+\s+(.+)$/s.exec(value)?.[1]
          : undefined
      return [
        value,
        ...(segments.length > 1 ? segments : []),
        ...segmentValues,
        ...(schemeRemainder ? [schemeRemainder] : [])
      ]
    })
    const details = getProviderSetupErrorDetails(cause, [...apiKeySecrets, ...headerSecrets])
    const diagnosis = details.i18nKey ? t(details.i18nKey) : ''
    let summary = details.statusCode === undefined ? '' : `HTTP ${details.statusCode}`
    if (canSafelyShowSummary && (details.statusCode !== undefined || !details.i18nKey)) {
      summary = details.summary
    }
    return { kind, message: [fallback, diagnosis, summary].filter(Boolean).join(' ') }
  }

  private async keepProviderDisabled() {
    const { provider, updateProvider } = this.depsRef.current
    if (provider?.isEnabled) {
      await updateProvider({ isEnabled: false })
    }
  }

  loadModels = async (maskingSnapshot?: ErrorMaskingSnapshot) => {
    const {
      localModelIds,
      reloadModels,
      setBusyState,
      setCompletedVerificationSteps,
      setError,
      setModelViewResetVersion,
      setRequiresManualConfirmation,
      setSelectedModelIds,
      setSetupSucceeded,
      t
    } = this.depsRef.current
    const snapshot = maskingSnapshot ?? this.captureMaskingSnapshot()
    setBusyState('loading-models')
    setError(null)
    setRequiresManualConfirmation(false)
    setSetupSucceeded(false)
    setCompletedVerificationSteps(new Set())
    setSelectedModelIds(new Set(localModelIds))
    setModelViewResetVersion((version) => version + 1)
    this.modelsPersisted = false
    this.probeSucceededModelId = null

    try {
      await this.keepProviderDisabled()
      const result = await reloadModels()
      if (!result) {
        return
      }
      if (result.error) {
        setError(this.createError('models', 'settings.models.manage.sync_pull_failed', result.error, snapshot))
      } else if (result.models.length === 0 && localModelIds.size === 0) {
        setError({ kind: 'models', message: t('settings.provider.api_setup.no_models') })
      }
    } catch (cause) {
      setSelectedModelIds(new Set())
      setError(this.createError('models', 'settings.models.manage.sync_pull_failed', cause, snapshot))
    } finally {
      setBusyState(null)
    }
  }

  saveApiKey = async (action: 'close' | 'next') => {
    const {
      apiKey,
      hasStoredApiKey,
      isBusy,
      setApiKey,
      setBusyState,
      setError,
      setSavedApiKeyEntries,
      setStep,
      storedApiKeyEntries,
      updateApiKeys
    } = this.depsRef.current
    const parsedApiKeys = parseProviderApiKeys(apiKey)
    if (isBusy) return
    if (!parsedApiKeys.length && hasStoredApiKey) {
      if (action === 'close') this.requestClose()
      else {
        setStep('models')
        await this.loadModels()
      }
      return
    }
    if (parsedApiKeys.length === 0) {
      return
    }

    const maskingSnapshot = this.captureMaskingSnapshot()
    setBusyState(action === 'close' ? 'saving-key-close' : 'saving-key-next')
    setError(null)
    try {
      await this.keepProviderDisabled()
      if (parsedApiKeys.some((key) => [...key].some((character) => character.charCodeAt(0) > 0xff))) {
        throw new Error('API key contains characters unsupported by HTTP headers')
      }

      const nextEntries = mergeProviderApiKeyEntries(apiKey, storedApiKeyEntries)
      await updateApiKeys(nextEntries)
      setSavedApiKeyEntries(
        nextEntries.map((entry) =>
          entry.isEnabled ? { ...entry, key: entry.key.startsWith(vaultMask) ? entry.key : '' } : entry
        )
      )
      setApiKey('')

      if (action === 'close') {
        this.requestClose()
        return
      }

      setStep('models')
      await this.loadModels(maskingSnapshot)
    } catch (cause) {
      setError(this.createError('api-key', 'settings.provider.api_key.save_failed', cause, maskingSnapshot))
    } finally {
      setBusyState(null)
    }
  }

  setModelSelection = (modelIds: UniqueModelId[], selected: boolean) => {
    this.depsRef.current.setSelectedModelIds((current) => {
      const next = new Set(current)
      for (const modelId of modelIds) {
        if (selected) {
          next.add(modelId)
        } else {
          next.delete(modelId)
        }
      }
      return next
    })
  }

  toggleAllFiltered = () => {
    const { filteredModels, setSelectedModelIds } = this.depsRef.current
    setSelectedModelIds((current) => {
      const next = new Set(current)
      if (filteredModels.length > 0 && filteredModels.every((model) => next.has(model.id))) {
        for (const model of filteredModels) {
          next.delete(model.id)
        }
      } else {
        for (const model of filteredModels) {
          next.add(model.id)
        }
      }
      return next
    })
  }

  private async runVerifyAndEnable(targetProbeModel: Model) {
    const {
      enableProvider,
      setBusyState,
      setCompletedVerificationSteps,
      setError,
      setRequiresManualConfirmation,
      setSetupSucceeded
    } = this.depsRef.current
    const maskingSnapshot = this.captureMaskingSnapshot()
    setError(null)
    setRequiresManualConfirmation(false)
    setSetupSucceeded(false)

    const shouldCheckModel = this.probeSucceededModelId !== targetProbeModel.id
    if (shouldCheckModel) {
      setBusyState('checking')
      try {
        await checkApi(targetProbeModel.id, {
          timeout: 15000
        })
        this.probeSucceededModelId = targetProbeModel.id
      } catch (cause) {
        setBusyState(null)
        setError(this.createError('check', 'settings.provider.api_setup.check_failed', cause, maskingSnapshot))
        return
      }
    }

    setCompletedVerificationSteps((current) => new Set(current).add('check'))
    if (shouldCheckModel) {
      await new Promise((resolve) => setTimeout(resolve, VERIFICATION_STEP_FEEDBACK_DURATION_MS))
    }

    setBusyState('enabling')
    try {
      await enableProvider()
      setCompletedVerificationSteps((current) => new Set(current).add('enable'))
      setBusyState(null)
      setSetupSucceeded(true)
    } catch (cause) {
      setBusyState(null)
      setError(this.createError('enable', 'settings.provider.api_setup.enable_failed', cause, maskingSnapshot))
    }
  }

  verifyAndEnable = async () => {
    const { isBusy, probeModel } = this.depsRef.current
    if (!probeModel || !this.modelsPersisted || isBusy) {
      return
    }
    await this.runVerifyAndEnable(probeModel)
  }

  addSelectedModels = async () => {
    const {
      createModels,
      isBusy,
      localModels,
      probeModel,
      provider,
      selectedModels,
      setBusyState,
      setCompletedVerificationSteps,
      setError,
      setRequiresManualConfirmation,
      setSetupSucceeded,
      setStep,
      updateModels
    } = this.depsRef.current
    if (!provider || selectedModels.length === 0 || isBusy) {
      return
    }

    const maskingSnapshot = this.captureMaskingSnapshot()
    setBusyState('creating-models')
    setError(null)
    setRequiresManualConfirmation(false)
    setSetupSucceeded(false)
    setCompletedVerificationSteps(new Set())
    this.modelsPersisted = false
    this.probeSucceededModelId = null

    try {
      await this.keepProviderDisabled()
      await persistProviderModels({
        provider,
        selectedModels,
        localModels,
        knownModels: this.persistedModels.values(),
        createModels,
        updateModels,
        onPersisted: (models) => {
          for (const model of models) this.persistedModels.set(model.id, model)
        }
      })
      this.modelsPersisted = true
    } catch (cause) {
      setBusyState(null)
      setError(this.createError('create', 'settings.models.manage.operation_failed', cause, maskingSnapshot))
      return
    }

    setCompletedVerificationSteps(new Set(['models']))
    setStep('verification')
    if (!probeModel) {
      setRequiresManualConfirmation(true)
      setBusyState(null)
      return
    }
    await this.runVerifyAndEnable(probeModel)
  }

  returnToModels = () => {
    const {
      isBusy,
      setCompletedVerificationSteps,
      setError,
      setRequiresManualConfirmation,
      setSetupSucceeded,
      setStep
    } = this.depsRef.current
    if (isBusy) {
      return
    }

    setError(null)
    setRequiresManualConfirmation(false)
    setSetupSucceeded(false)
    setCompletedVerificationSteps(new Set())
    this.modelsPersisted = false
    this.probeSucceededModelId = null
    setStep('models')
  }

  handleManualModelSuccess = (modelIds: UniqueModelId[]) => {
    this.depsRef.current.setManualModelDialogOpen(false)
    this.depsRef.current.setPendingManualModelIds(modelIds)
  }

  openManualModelDialog = () => this.depsRef.current.setManualModelDialogOpen(true)

  closeManualModelDialog = () => this.depsRef.current.setManualModelDialogOpen(false)

  editSavedKey = () => {
    const {
      revealHide,
      setApiKey,
      setCompletedVerificationSteps,
      setError,
      setRequiresManualConfirmation,
      setSetupSucceeded,
      setStep
    } = this.depsRef.current
    setError(null)
    setRequiresManualConfirmation(false)
    setSetupSucceeded(false)
    setCompletedVerificationSteps(new Set())
    this.modelsPersisted = false
    this.probeSucceededModelId = null
    revealHide()
    setApiKey('')
    setStep('api-key')
  }

  handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && this.depsRef.current.canDismissDialog) {
      this.requestClose()
    }
  }
}

export default function ProviderApiSetupDialog({ providerId, initialStep, onClose }: ProviderApiSetupDialogProps) {
  const { t } = useTranslation()
  const { provider, updateApiKeys, updateProvider, enableProvider } = useProvider(providerId)
  const providerMeta = useProviderMeta(providerId)
  const { data: apiKeysData, isLoading: isLoadingApiKeys } = useProviderApiKeys(providerId)
  const { createModels, updateModels } = useModelMutations()
  const {
    allModels: availableModels,
    localModels,
    reloadModels,
    isLoadingModels
  } = useProviderModelPullReconcile(providerId)
  const [step, setStep] = useState<ProviderApiSetupStep>(initialStep)
  const [apiKey, setApiKey] = useState('')
  const [savedApiKeyEntries, setSavedApiKeyEntries] = useState<ApiKeyEntry[] | null>(null)
  const [selectedModelIds, setSelectedModelIds] = useState<Set<UniqueModelId>>(() => new Set())
  const [modelViewResetVersion, setModelViewResetVersion] = useState(0)
  const [busyState, setBusyState] = useState<SetupBusyState>(null)
  const [error, setError] = useState<SetupError | null>(null)
  const [requiresManualConfirmation, setRequiresManualConfirmation] = useState(false)
  const [setupSucceeded, setSetupSucceeded] = useState(false)
  const [completedVerificationSteps, setCompletedVerificationSteps] = useState<Set<VerificationStep>>(() => new Set())
  const [manualModelDialogOpen, setManualModelDialogOpen] = useState(false)
  const [pendingManualModelIds, setPendingManualModelIds] = useState<UniqueModelId[]>([])
  const [dialogOpen, setDialogOpen] = useState(true)
  const initializedRef = useRef(false)

  const isBusy = busyState !== null
  const isModelListLoading = busyState === 'loading-models' || isLoadingModels
  const canDismissDialog = !isBusy || busyState === 'loading-models'
  const providerDisplayName = providerMeta.fancyProviderName || provider?.name || ''
  const setupStepTitle = t(
    step === 'api-key'
      ? 'settings.provider.api_setup.add_key'
      : step === 'verification'
        ? 'settings.provider.api_setup.verify_and_enable'
        : 'settings.provider.api_setup.models_title'
  )
  const localModelIds = useMemo(() => new Set(localModels.map((model) => model.id)), [localModels])
  const modelListView = useModelListSyncView({
    models: availableModels,
    resetKey: modelViewResetVersion
  })
  const selectedModels = useMemo(
    () => availableModels.filter((model) => selectedModelIds.has(model.id)),
    [availableModels, selectedModelIds]
  )
  const probeModel = useMemo(
    () => selectedModels.find((model) => getModelHealthCheckSkipReason(model) === null),
    [selectedModels]
  )
  const allFilteredSelected =
    modelListView.filteredModels.length > 0 &&
    modelListView.filteredModels.every((model) => selectedModelIds.has(model.id))
  const storedApiKeyEntries = useMemo(
    () => savedApiKeyEntries ?? apiKeysData?.keys.map(asMaskedEntry) ?? [],
    [apiKeysData?.keys, savedApiKeyEntries]
  )
  const selectedKey = storedApiKeyEntries.find((e) => e.isEnabled) ?? storedApiKeyEntries[0]
  const reveal = useVaultSecretReveal(
    dialogOpen && step === 'api-key' && selectedKey ? providerApiKey(providerId, selectedKey.id) : undefined,
    apiKey
  )
  const showApiKey = reveal.visible
  const hasStoredApiKey = storedApiKeyEntries.some((entry) => entry.isEnabled)
  const hasOnlyDisabledApiKeys = storedApiKeyEntries.length > 0 && !hasStoredApiKey
  const hasBlockingModelError = error?.kind === 'models' && availableModels.length === 0
  const activeVerificationStep: VerificationStep | null =
    busyState === 'checking' ? 'check' : busyState === 'enabling' ? 'enable' : null
  const failedVerificationStep: VerificationStep | null =
    error?.kind === 'create' ? 'models' : error?.kind === 'check' ? 'check' : error?.kind === 'enable' ? 'enable' : null
  const verificationSteps = [
    { id: 'models', label: t('settings.provider.api_setup.progress.add_models') },
    {
      id: 'check',
      label: probeModel
        ? t('settings.provider.api_setup.progress.check_model_named', { model: probeModel.name })
        : t('settings.provider.api_setup.progress.check_model')
    },
    { id: 'enable', label: t('settings.provider.api_setup.progress.enable_provider') }
  ] as const
  const [depsRef] = useState<{ current: ProviderApiSetupDeps }>(() => ({
    current: {
      apiKey,
      apiKeysDataKeys: apiKeysData?.keys,
      canDismissDialog,
      createModels,
      enableProvider,
      filteredModels: modelListView.filteredModels,
      hasStoredApiKey,
      isBusy,
      localModelIds,
      localModels,
      onClose,
      probeModel,
      provider,
      reloadModels,
      revealHide: reveal.hide,
      selectedModels,
      setApiKey,
      setBusyState,
      setCompletedVerificationSteps,
      setDialogOpen,
      setError,
      setManualModelDialogOpen,
      setModelViewResetVersion,
      setPendingManualModelIds,
      setRequiresManualConfirmation,
      setSavedApiKeyEntries,
      setSelectedModelIds,
      setSetupSucceeded,
      setStep,
      storedApiKeyEntries,
      t,
      updateApiKeys,
      updateModels,
      updateProvider
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      apiKey,
      apiKeysDataKeys: apiKeysData?.keys,
      canDismissDialog,
      createModels,
      enableProvider,
      filteredModels: modelListView.filteredModels,
      hasStoredApiKey,
      isBusy,
      localModelIds,
      localModels,
      onClose,
      probeModel,
      provider,
      reloadModels,
      revealHide: reveal.hide,
      selectedModels,
      setApiKey,
      setBusyState,
      setCompletedVerificationSteps,
      setDialogOpen,
      setError,
      setManualModelDialogOpen,
      setModelViewResetVersion,
      setPendingManualModelIds,
      setRequiresManualConfirmation,
      setSavedApiKeyEntries,
      setSelectedModelIds,
      setSetupSucceeded,
      setStep,
      storedApiKeyEntries,
      t,
      updateApiKeys,
      updateModels,
      updateProvider
    }
  }, [
    apiKey,
    apiKeysData?.keys,
    canDismissDialog,
    createModels,
    depsRef,
    enableProvider,
    hasStoredApiKey,
    isBusy,
    localModelIds,
    localModels,
    modelListView.filteredModels,
    onClose,
    probeModel,
    provider,
    reloadModels,
    reveal.hide,
    selectedModels,
    storedApiKeyEntries,
    t,
    updateApiKeys,
    updateModels,
    updateProvider
  ])
  const [actions] = useState(() => new ProviderApiSetupController(depsRef))

  useEffect(() => actions.clearCloseTimer, [actions])

  useEffect(() => {
    if (pendingManualModelIds.length === 0) {
      return
    }

    const pendingIdSet = new Set(pendingManualModelIds)
    const addedModels = localModels.filter((model) => pendingIdSet.has(model.id))
    if (addedModels.length !== pendingManualModelIds.length) {
      return
    }

    setError(null)
    setSelectedModelIds((current) => new Set([...current, ...addedModels.map((model) => model.id)]))
    setPendingManualModelIds([])
    setModelViewResetVersion((version) => version + 1)
  }, [localModels, pendingManualModelIds])

  useEffect(() => {
    if (initializedRef.current || initialStep !== 'models' || isLoadingApiKeys) {
      return
    }

    initializedRef.current = true
    if (hasOnlyDisabledApiKeys) {
      setStep('api-key')
      return
    }
    void actions.loadModels()
  }, [actions, hasOnlyDisabledApiKeys, initialStep, isLoadingApiKeys])

  const headerBackAction =
    step === 'verification' && !setupSucceeded
      ? {
          label: t('settings.provider.api_setup.back_to_models'),
          disabled: isBusy,
          onClick: actions.returnToModels
        }
      : step === 'models' && hasStoredApiKey
        ? {
            label: t('common.back'),
            disabled: isBusy,
            onClick: actions.editSavedKey
          }
        : null

  return (
    <>
      <Dialog open={dialogOpen && !manualModelDialogOpen} onOpenChange={actions.handleOpenChange}>
        <DialogContent
          closeOnOverlayClick={canDismissDialog}
          showCloseButton={step !== 'verification' || !isBusy}
          size="lg"
          className={cn(
            'gap-4',
            step === 'models' && 'h-[min(720px,calc(100vh-2rem))] grid-rows-[auto_minmax(0,1fr)_auto]'
          )}>
          <DialogHeader>
            <div className="flex min-w-0 items-center gap-2">
              {headerBackAction ? (
                <Tooltip content={headerBackAction.label}>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={headerBackAction.label}
                    disabled={headerBackAction.disabled}
                    onClick={headerBackAction.onClick}>
                    <ArrowLeft className="size-4" />
                  </Button>
                </Tooltip>
              ) : null}
              {provider && providerDisplayName ? (
                <ProviderAvatar
                  provider={{ ...provider, name: providerDisplayName }}
                  size={24}
                  className={providerListClasses.itemAvatar}
                  displayContext="provider-list"
                />
              ) : null}
              <DialogTitle className="flex min-w-0 items-baseline gap-2">
                {providerDisplayName ? (
                  <>
                    <span className="min-w-0 truncate text-base font-normal">{providerDisplayName}</span>
                    <span className="shrink-0 text-sm font-normal text-muted-foreground">· {setupStepTitle}</span>
                  </>
                ) : (
                  setupStepTitle
                )}
              </DialogTitle>
            </div>
          </DialogHeader>

          {step === 'api-key' ? (
            <div className="space-y-4">
              {provider && matchesPreset(provider, 'doubao') ? <DoubaoSetupGuide providerId={providerId} /> : null}
              <div className="space-y-2">
                <div className="relative">
                  <Input
                    autoFocus
                    type={showApiKey ? 'text' : 'password'}
                    className="pr-10"
                    readOnly={reveal.plaintext !== undefined}
                    value={reveal.plaintext ?? apiKey}
                    disabled={isBusy}
                    spellCheck={false}
                    placeholder={hasStoredApiKey ? vaultMask : t('settings.provider.api_setup.keys_placeholder')}
                    aria-label={t('settings.provider.api_key.label')}
                    onChange={(event) => {
                      setApiKey(event.target.value)
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && parseProviderApiKeys(apiKey).length > 0) {
                        event.preventDefault()
                        void actions.saveApiKey('next')
                      }
                    }}
                  />
                  <NormalTooltip
                    content={
                      showApiKey ? t('settings.provider.api_key.hide_key') : t('settings.provider.api_key.show_key')
                    }>
                    <button
                      type="button"
                      className="absolute top-1/2 right-2 flex size-6 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent/40 hover:text-foreground"
                      aria-label={
                        showApiKey ? t('settings.provider.api_key.hide_key') : t('settings.provider.api_key.show_key')
                      }
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={reveal.toggle}>
                      {showApiKey ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                    </button>
                  </NormalTooltip>
                </div>
                {providerMeta.apiKeyWebsite && !providerMeta.isDmxapi ? (
                  <div className="flex">
                    <ProviderHelpLink
                      target="_blank"
                      rel="noreferrer"
                      href={providerMeta.apiKeyWebsite}
                      className="mx-0">
                      {t('settings.provider.get_api_key')}
                    </ProviderHelpLink>
                  </div>
                ) : null}
              </div>
              {error?.kind === 'api-key' ? <SetupErrorMessage message={error.message} /> : null}
            </div>
          ) : step === 'models' ? (
            <div className="flex min-h-0 min-w-0 flex-col gap-3 overflow-hidden">
              {isModelListLoading ? (
                <div
                  role="status"
                  aria-live="polite"
                  className="flex min-h-12 flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
                  <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden />
                  {t('common.loading')}
                </div>
              ) : hasBlockingModelError ? (
                <div className="flex min-h-0 flex-1 flex-col justify-center gap-3 px-1">
                  <Button
                    type="button"
                    variant="outline"
                    size="lg"
                    className="w-full shrink-0"
                    disabled={isBusy}
                    onClick={actions.openManualModelDialog}>
                    {t('settings.provider.api_setup.add_model_manually')}
                  </Button>
                  <SetupErrorMessage message={error.message} />
                </div>
              ) : (
                <ModelListSyncContent
                  mode="select"
                  provider={provider}
                  view={modelListView}
                  localModelIds={localModelIds}
                  selectedModelIds={selectedModelIds}
                  isLoading={isModelListLoading}
                  isApplying={isBusy}
                  hideEmptyFilters
                  flattenSingleGroup
                  onSelectModels={actions.setModelSelection}
                  toolbarAction={
                    <Button
                      type="button"
                      variant="outline"
                      size="lg"
                      disabled={modelListView.filteredModels.length === 0 || isBusy}
                      onClick={actions.toggleAllFiltered}>
                      {t(allFilteredSelected ? 'settings.provider.api_setup.deselect_all' : 'common.select_all')}
                    </Button>
                  }
                />
              )}

              {error && !hasBlockingModelError ? (
                <SetupErrorMessage
                  message={error.message}
                  className={
                    error.kind === 'models'
                      ? 'border-warning-border bg-warning-subtle text-warning-subtle-foreground'
                      : undefined
                  }
                />
              ) : null}
            </div>
          ) : (
            <ol className="space-y-1 px-1">
              {verificationSteps.map(({ id, label }) => {
                let status: VerificationStepStatus = 'pending'
                if (completedVerificationSteps.has(id)) {
                  status = 'complete'
                } else if (failedVerificationStep === id) {
                  status = 'error'
                } else if (requiresManualConfirmation && id === 'check') {
                  status = 'warning'
                } else if (activeVerificationStep === id) {
                  status = 'active'
                }

                const statusText =
                  status === 'complete'
                    ? t('common.success')
                    : status === 'active'
                      ? t('common.loading')
                      : status === 'error'
                        ? t('settings.models.check.failed')
                        : status === 'warning'
                          ? t('settings.models.check.status_skipped')
                          : undefined

                const description =
                  status === 'error'
                    ? error?.message
                    : status === 'warning'
                      ? t('settings.provider.api_setup.manual_description')
                      : undefined

                return (
                  <VerificationProgressRow
                    key={id}
                    label={label}
                    status={status}
                    statusText={statusText}
                    description={description}
                  />
                )
              })}
            </ol>
          )}

          {step === 'verification' ? (
            !requiresManualConfirmation ? (
              <DialogFooter className="flex-row items-center justify-end sm:justify-end">
                {setupSucceeded ? (
                  <Button type="button" onClick={actions.requestClose}>
                    {t('settings.provider.api_setup.done')}
                  </Button>
                ) : (
                  <>
                    {error && hasStoredApiKey ? (
                      <Button type="button" variant="ghost" disabled={isBusy} onClick={actions.editSavedKey}>
                        {t('settings.provider.api_setup.edit_key')}
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      loading={isBusy}
                      disabled={!probeModel}
                      onClick={() => void actions.verifyAndEnable()}>
                      {t('settings.provider.api_setup.verify_and_enable')}
                    </Button>
                  </>
                )}
              </DialogFooter>
            ) : null
          ) : (
            <DialogFooter className="flex-row items-center justify-between sm:justify-between">
              <div>
                {step === 'api-key' ? (
                  <Button
                    type="button"
                    variant="outline"
                    loading={busyState === 'saving-key-close'}
                    disabled={(!hasStoredApiKey && parseProviderApiKeys(apiKey).length === 0) || isBusy}
                    onClick={() => void actions.saveApiKey('close')}>
                    {t('settings.provider.api_setup.save_and_close')}
                  </Button>
                ) : step === 'models' && hasStoredApiKey ? (
                  <Button type="button" variant="ghost" disabled={isBusy} onClick={actions.editSavedKey}>
                    {t('settings.provider.api_setup.edit_key')}
                  </Button>
                ) : null}
              </div>
              <div className="flex items-center gap-2">
                {step === 'api-key' ? (
                  <Button
                    type="button"
                    loading={busyState === 'saving-key-next'}
                    disabled={(!hasStoredApiKey && parseProviderApiKeys(apiKey).length === 0) || isBusy}
                    onClick={() => void actions.saveApiKey('next')}>
                    {t('settings.provider.api_setup.next')}
                  </Button>
                ) : (
                  <>
                    <Button type="button" variant="outline" disabled={!canDismissDialog} onClick={actions.requestClose}>
                      {t('settings.provider.api_setup.skip')}
                    </Button>
                    {hasBlockingModelError ? (
                      <Button type="button" disabled={isBusy} onClick={() => void actions.loadModels()}>
                        {t('common.retry')}
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        loading={busyState === 'creating-models'}
                        disabled={selectedModels.length === 0 || isBusy}
                        onClick={() => void actions.addSelectedModels()}>
                        {t('settings.provider.api_setup.progress.add_models')}
                      </Button>
                    )}
                  </>
                )}
              </div>
            </DialogFooter>
          )}
        </DialogContent>
      </Dialog>
      <ProviderModelAddDialog
        providerId={providerId}
        open={manualModelDialogOpen}
        onClose={actions.closeManualModelDialog}
        onSuccess={actions.handleManualModelSuccess}
        showPurposeSelection={false}
      />
    </>
  )
}

function VerificationProgressRow({
  label,
  status,
  statusText,
  description
}: {
  label: string
  status: VerificationStepStatus
  statusText?: string
  description?: string
}) {
  const icon =
    status === 'complete' ? (
      <CheckCircle2 className="size-4 text-success" aria-hidden />
    ) : status === 'active' ? (
      <LoaderCircle className="size-4 text-primary motion-safe:animate-spin" aria-hidden />
    ) : status === 'error' ? (
      <CircleX className="size-4 text-error" aria-hidden />
    ) : status === 'warning' ? (
      <CircleAlert className="size-4 text-warning" aria-hidden />
    ) : (
      <Circle className="size-4 text-foreground-tertiary" aria-hidden />
    )

  return (
    <li
      aria-current={status === 'active' ? 'step' : undefined}
      aria-label={statusText ? `${label} ${statusText}` : label}
      className="flex min-h-11 items-start gap-3 px-1.5 py-2.5">
      <span className="flex size-5 shrink-0 items-center justify-center">{icon}</span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-3">
          <span className={cn('min-w-0 flex-1 text-sm', status === 'pending' && 'text-muted-foreground')}>{label}</span>
          {statusText && status !== 'complete' ? (
            <span
              role={status === 'active' || status === 'warning' ? 'status' : undefined}
              className={cn(
                'shrink-0 text-xs',
                status === 'active' && 'text-primary',
                status === 'error' && 'text-error',
                status === 'warning' && 'text-warning'
              )}>
              {statusText}
            </span>
          ) : null}
        </div>
        {description ? (
          <div
            role={status === 'error' ? 'alert' : undefined}
            className={cn(
              'mt-1 text-xs leading-5 break-words',
              status === 'error' ? 'text-error' : 'text-muted-foreground'
            )}>
            {description}
          </div>
        ) : null}
      </div>
    </li>
  )
}

function SetupErrorMessage({ message, className }: { message: string; className?: string }) {
  return (
    <div
      role="alert"
      className={cn(
        'flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 p-3 text-xs leading-5 text-destructive',
        className
      )}>
      <AlertCircle size={15} className="mt-0.5 shrink-0" />
      <span className="break-words">{message}</span>
    </div>
  )
}
