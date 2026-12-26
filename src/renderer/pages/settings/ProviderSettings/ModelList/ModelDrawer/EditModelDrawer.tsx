import { ChevronDown, ChevronUp } from 'lucide-react'
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@cherrystudio/ui'
import { useModelMutations } from '@renderer/hooks/useModel'
import { useProvider } from '@renderer/hooks/useProvider'
import { toast } from '@renderer/services/toast'
import { getDefaultGroupName } from '@renderer/utils/naming'
import type { UpdateModelDto } from '@shared/data/api/schemas/models'
import { type EndpointType, type Model } from '@shared/data/types/model'
import { parseUniqueModelId } from '@shared/data/types/model'

import { ModelStreamingField } from '../../primitives/ModelStreamingField'
import ProviderActions from '../../primitives/ProviderActions'
import ProviderSection from '../../primitives/ProviderSection'
import ProviderSettingsDrawer from '../../primitives/ProviderSettingsDrawer'
import { drawerClasses, ProviderHelpText } from '../../primitives/ProviderSettingsPrimitives'
import {
  areModelClassificationsEqual,
  buildModelCapabilities,
  buildModelInputModalities,
  getInitialModelClassification,
  getModelApiId
} from './helpers'
import { ModelBasicFields } from './ModelBasicFields'
import { ModelClassificationControls } from './ModelClassificationControls'
import { ModelContextWindowFields } from './ModelContextWindowFields'
import { ModelCustomParameters } from './ModelCustomParameters'
import { ModelPricingFields } from './ModelPricingFields'
import {
  applyModelPurpose,
  getInitialChatEndpointType,
  getModelDrawerMode,
  getProviderChatEndpointTypes,
  inferModelPurpose,
  type ModelPurpose,
  type ModelPurposeFields
} from './modelPurpose'
import { ModelPurposeFields as ModelPurposeFieldsControl } from './ModelPurposeFields'
import type {
  ModelCapabilityToggle,
  ModelClassificationState,
  ModelDrawerMode,
  ModelInputModality,
  ModelPrimaryType
} from './types'

const EFFORT_LABEL_KEYS = {
  minimal: 'assistants.settings.reasoning_effort.minimal',
  low: 'assistants.settings.reasoning_effort.low',
  medium: 'assistants.settings.reasoning_effort.medium',
  high: 'assistants.settings.reasoning_effort.high',
  xhigh: 'assistants.settings.reasoning_effort.xhigh',
  max: 'assistants.settings.reasoning_effort.max',
  ultra: 'assistants.settings.reasoning_effort.ultra'
} as const

function syncPrimaryTypeForPurpose(current: ModelPrimaryType | null, purpose: ModelPurpose): ModelPrimaryType | null {
  if (purpose === 'video-generation') {
    return 'video'
  }
  if (purpose === 'image-generation' || purpose === 'image-edit') {
    return 'image'
  }
  return current === 'image' || current === 'video' ? 'text' : current
}

function purposeForPrimaryType(primaryType: ModelPrimaryType, currentPurpose: ModelPurpose): ModelPurpose {
  if (primaryType === 'video') {
    return 'video-generation'
  }
  if (primaryType === 'image') {
    return currentPurpose === 'image-edit' ? 'image-edit' : 'image-generation'
  }
  return 'chat'
}

interface EditModelDrawerProps {
  providerId: string
  open: boolean
  model: Model | null
  onClose: () => void
}

function areReadonlyArraysEqual<T>(a?: readonly T[], b?: readonly T[]): boolean {
  const left = a ?? []
  const right = b ?? []
  if (left.length !== right.length) return false
  return left.every((item, index) => item === right[index])
}

interface BuildPatchOverrides {
  reasoning?: UpdateModelDto['reasoning']
  name?: string
  group?: string
  endpointTypes?: EndpointType[]
  purposeFields?: ModelPurposeFields
  preservePurposeFields?: boolean
  classification?: ModelClassificationState
  supportsStreaming?: boolean
  pricing?: Model['pricing']
  contextWindow?: number | null
  maxInputTokens?: number | null
  maxOutputTokens?: number | null
}

interface AutoSaveQueueItem {
  providerId: string
  modelId: string
  patch: UpdateModelDto
}

export default function EditModelDrawer({ providerId, open, model: modelProp, onClose }: EditModelDrawerProps) {
  const { t } = useTranslation()
  const { provider } = useProvider(providerId)
  const { updateModel } = useModelMutations()
  // Keep the last opened model around so `PageSidePanel`'s exit animation has stable content
  // after the parent clears its `editingModel` selection on close.
  const previousModelRef = useRef<Model | null>(modelProp)
  if (modelProp) {
    previousModelRef.current = modelProp
  }
  const model = modelProp ?? previousModelRef.current
  const [defaultEffort, setDefaultEffort] = useState<Model['userDefaultReasoningEffort']>()
  const effortOptions = (model?.reasoning?.selectableEfforts ?? []).filter(
    (effort) => effort !== 'none' && effort !== 'auto'
  )
  const [name, setName] = useState('')
  const [group, setGroup] = useState('')
  const [endpointTypes, setEndpointTypes] = useState<EndpointType[]>([])
  const [purposeFields, setPurposeFields] = useState<ModelPurposeFields>({})
  const [showMoreSettings, setShowMoreSettings] = useState(true)
  const [classification, setClassification] = useState<ModelClassificationState>(() => getInitialModelClassification())
  const [supportsStreaming, setSupportsStreaming] = useState<Model['supportsStreaming']>(true)
  const [contextWindow, setContextWindow] = useState<number | null>(null)
  const [maxInputTokens, setMaxInputTokens] = useState<number | null>(null)
  const [maxOutputTokens, setMaxOutputTokens] = useState<number | null>(null)
  const [pricing, setPricing] = useState<Model['pricing']>()
  const [failedPricing, setFailedPricing] = useState<Model['pricing']>()
  const [initializedModel, setInitializedModel] = useState<Model | null>(null)
  const autoSavePendingItemsRef = useRef(new Map<string, AutoSaveQueueItem>())
  const autoSaveRunningRef = useRef(false)
  const inputModalitiesEditedRef = useRef(false)

  const mode: ModelDrawerMode = provider ? getModelDrawerMode(provider) : 'legacy'
  const providerChatEndpointTypes = provider ? getProviderChatEndpointTypes(provider) : []
  const defaultChatEndpoint = providerChatEndpointTypes[0]
  const modelPurpose = inferModelPurpose(purposeFields)
  const chatEndpointType = getInitialChatEndpointType(purposeFields, defaultChatEndpoint)
  const apiModelId = useMemo(() => (model ? getModelApiId(model) : ''), [model])
  const savedClassification = useMemo(() => getInitialModelClassification(model), [model])
  const hasClassificationChanges = !areModelClassificationsEqual(classification, savedClassification)

  useLayoutEffect(() => {
    if (!open || !model) {
      return
    }

    inputModalitiesEditedRef.current = false
    setDefaultEffort(model.reasoning?.defaultEffort)
    setName(model.name)
    setGroup(model.group ?? '')
    setEndpointTypes(model.endpointTypes?.length ? [...model.endpointTypes] : [])
    setPurposeFields({
      endpointTypes: model.endpointTypes,
      capabilities: model.capabilities,
      inputModalities: model.inputModalities,
      outputModalities: model.outputModalities
    })
    setShowMoreSettings(true)
    setClassification(getInitialModelClassification(model))
    setSupportsStreaming(model.supportsStreaming)
    setContextWindow(model.contextWindow ?? null)
    setMaxInputTokens(model.maxInputTokens ?? null)
    setMaxOutputTokens(model.maxOutputTokens ?? null)
    setPricing(model.pricing)
    setInitializedModel(model)
  }, [model, open])

  const handleUpdateModel = useCallback(
    async ({ providerId, modelId, patch }: AutoSaveQueueItem) => {
      await updateModel(providerId, modelId, patch)
    },
    [updateModel]
  )

  const buildPatch = useCallback(
    (overrides?: BuildPatchOverrides): UpdateModelDto => {
      if (!model) {
        return {}
      }

      const nextName = overrides?.name ?? name
      const nextGroup = overrides?.group ?? group
      const hasEndpointTypesOverride = overrides != null && Object.hasOwn(overrides, 'endpointTypes')
      const hasPurposeFieldsOverride = overrides != null && Object.hasOwn(overrides, 'purposeFields')
      const hasPricingOverride = overrides != null && Object.hasOwn(overrides, 'pricing')
      const hasContextWindowOverride = overrides != null && Object.hasOwn(overrides, 'contextWindow')
      const hasMaxInputTokensOverride = overrides != null && Object.hasOwn(overrides, 'maxInputTokens')
      const hasMaxOutputTokensOverride = overrides != null && Object.hasOwn(overrides, 'maxOutputTokens')
      const nextContextWindow = hasContextWindowOverride ? overrides?.contextWindow : contextWindow
      const nextMaxInputTokens = hasMaxInputTokensOverride ? overrides?.maxInputTokens : maxInputTokens
      const nextMaxOutputTokens = hasMaxOutputTokensOverride ? overrides?.maxOutputTokens : maxOutputTokens
      const nextPurposeFields = overrides?.purposeFields ?? purposeFields
      const shouldPreservePurposeFields =
        mode === 'purpose' && overrides?.preservePurposeFields && hasPurposeFieldsOverride && !!overrides.purposeFields
      const nextClassification = overrides?.classification
      const shouldApplyPurpose =
        !shouldPreservePurposeFields && mode === 'purpose' && (hasPurposeFieldsOverride || nextClassification != null)
      const effectiveClassification = nextClassification ?? classification
      const initialClassification = getInitialModelClassification(model)
      const shouldApplyInputModalities =
        inputModalitiesEditedRef.current ||
        effectiveClassification.primaryType !== initialClassification.primaryType ||
        effectiveClassification.inputModalities.size !== initialClassification.inputModalities.size ||
        [...effectiveClassification.inputModalities].some(
          (modality) => !initialClassification.inputModalities.has(modality)
        )
      const classifiedCapabilities =
        shouldApplyPurpose || (!shouldPreservePurposeFields && nextClassification)
          ? buildModelCapabilities(model.capabilities ?? [], effectiveClassification, !shouldApplyInputModalities)
          : undefined
      const classifiedInputModalities =
        shouldApplyPurpose || (!shouldPreservePurposeFields && nextClassification)
          ? shouldApplyInputModalities
            ? buildModelInputModalities(model.inputModalities ?? [], effectiveClassification)
            : (model.inputModalities ?? [])
          : undefined
      const resolvedPurposeFields =
        shouldApplyPurpose && classifiedCapabilities && classifiedInputModalities
          ? applyModelPurpose(
              {
                ...nextPurposeFields,
                capabilities: classifiedCapabilities,
                ...(shouldApplyInputModalities ? { inputModalities: classifiedInputModalities } : {})
              },
              inferModelPurpose(nextPurposeFields),
              {
                previousPurpose: inferModelPurpose(nextPurposeFields),
                chatEndpointType: getInitialChatEndpointType(nextPurposeFields, defaultChatEndpoint)
              }
            )
          : null

      return {
        ...(overrides?.reasoning ? { reasoning: overrides.reasoning } : {}),
        name: nextName || model.name,
        group: nextGroup || model.group,
        ...(shouldPreservePurposeFields && overrides.purposeFields
          ? {
              endpointTypes: overrides.purposeFields.endpointTypes ? [...overrides.purposeFields.endpointTypes] : [],
              capabilities: overrides.purposeFields.capabilities ? [...overrides.purposeFields.capabilities] : [],
              inputModalities: overrides.purposeFields.inputModalities
                ? [...overrides.purposeFields.inputModalities]
                : [],
              outputModalities: overrides.purposeFields.outputModalities
                ? [...overrides.purposeFields.outputModalities]
                : []
            }
          : {
              ...(hasPurposeFieldsOverride && resolvedPurposeFields
                ? { endpointTypes: [...resolvedPurposeFields.endpointTypes] }
                : hasEndpointTypesOverride
                  ? {
                      endpointTypes: mode === 'endpoint-types' ? [...(overrides.endpointTypes ?? [])] : undefined
                    }
                  : {}),
              ...(resolvedPurposeFields
                ? {
                    capabilities: resolvedPurposeFields.capabilities,
                    ...(shouldApplyInputModalities ? { inputModalities: resolvedPurposeFields.inputModalities } : {})
                  }
                : nextClassification && classifiedCapabilities && classifiedInputModalities
                  ? {
                      capabilities: classifiedCapabilities,
                      ...(shouldApplyInputModalities ? { inputModalities: classifiedInputModalities } : {})
                    }
                  : {}),
              ...(hasPurposeFieldsOverride && resolvedPurposeFields
                ? { outputModalities: resolvedPurposeFields.outputModalities }
                : {})
            }),
        supportsStreaming: overrides?.supportsStreaming ?? supportsStreaming,
        ...(hasContextWindowOverride && nextContextWindow !== undefined ? { contextWindow: nextContextWindow } : {}),
        ...(hasMaxInputTokensOverride && nextMaxInputTokens !== undefined
          ? { maxInputTokens: nextMaxInputTokens }
          : {}),
        ...(hasMaxOutputTokensOverride && nextMaxOutputTokens !== undefined
          ? { maxOutputTokens: nextMaxOutputTokens }
          : {}),
        ...(hasPricingOverride ? { pricing: overrides.pricing } : {})
      }
    },
    [
      group,
      contextWindow,
      maxInputTokens,
      maxOutputTokens,
      mode,
      model,
      name,
      purposeFields,
      classification,
      defaultChatEndpoint,
      supportsStreaming
    ]
  )

  const processAutoSaveQueue = useCallback(async () => {
    if (autoSaveRunningRef.current) {
      return
    }

    autoSaveRunningRef.current = true
    try {
      while (autoSavePendingItemsRef.current.size > 0) {
        const [key, item] = autoSavePendingItemsRef.current.entries().next().value!
        autoSavePendingItemsRef.current.delete(key)

        try {
          await handleUpdateModel(item)
        } catch {
          if (item.patch.pricing) setFailedPricing(item.patch.pricing)
          toast.error(t('common.error'))
        }
      }
    } finally {
      autoSaveRunningRef.current = false
    }
  }, [handleUpdateModel, t])

  const autoSave = useCallback(
    (overrides?: BuildPatchOverrides) => {
      if (!model) {
        return
      }

      const { modelId } = parseUniqueModelId(model.id)
      const item: AutoSaveQueueItem = {
        providerId: model.providerId ?? providerId,
        modelId,
        patch: buildPatch(overrides)
      }
      const queueKey = `${item.providerId}/${item.modelId}`
      const pendingItem = autoSavePendingItemsRef.current.get(queueKey)
      autoSavePendingItemsRef.current.set(
        queueKey,
        pendingItem ? { ...item, patch: { ...pendingItem.patch, ...item.patch } } : item
      )
      void processAutoSaveQueue()
    },
    [buildPatch, model, processAutoSaveQueue, providerId]
  )

  const handlePricingCommit = useCallback(
    (pricing: NonNullable<Model['pricing']>) => {
      setPricing(pricing)
      autoSave({ pricing })
    },
    [autoSave]
  )

  const commitClassification = useCallback(
    (next: ModelClassificationState) => {
      setClassification(next)
      autoSave({ classification: next })
    },
    [autoSave]
  )

  const handlePrimaryTypeChange = useCallback(
    (primaryType: ModelPrimaryType) => {
      inputModalitiesEditedRef.current = true
      const nextClassification = { ...classification, primaryType }
      if (mode === 'purpose') {
        const nextPurpose = purposeForPrimaryType(primaryType, modelPurpose)
        if (nextPurpose !== modelPurpose) {
          const nextPurposeFields = applyModelPurpose(purposeFields, nextPurpose, {
            previousPurpose: modelPurpose,
            chatEndpointType
          })
          setPurposeFields(nextPurposeFields)
          setEndpointTypes(nextPurposeFields.endpointTypes)
          setClassification(nextClassification)
          autoSave({ purposeFields: nextPurposeFields, classification: nextClassification })
          return
        }
      }
      commitClassification(nextClassification)
    },
    [autoSave, chatEndpointType, classification, commitClassification, mode, modelPurpose, purposeFields]
  )

  const handleToggleCapability = useCallback(
    (capability: ModelCapabilityToggle) => {
      const capabilities = new Set(classification.capabilities)
      if (capabilities.has(capability)) {
        capabilities.delete(capability)
      } else {
        capabilities.add(capability)
      }
      commitClassification({ ...classification, capabilities })
    },
    [classification, commitClassification]
  )

  const handleToggleInputModality = useCallback(
    (modality: ModelInputModality) => {
      inputModalitiesEditedRef.current = true
      const inputModalities = new Set(classification.inputModalities)
      if (inputModalities.has(modality)) {
        inputModalities.delete(modality)
      } else {
        inputModalities.add(modality)
      }
      commitClassification({ ...classification, inputModalities })
    },
    [classification, commitClassification]
  )

  const handleResetClassification = useCallback(() => {
    inputModalitiesEditedRef.current = true
    const nextClassification = {
      ...savedClassification,
      capabilities: new Set(savedClassification.capabilities),
      inputModalities: new Set(savedClassification.inputModalities)
    }
    setClassification(nextClassification)
    if (mode === 'purpose' && model) {
      const restoredPurposeFields: ModelPurposeFields = {
        endpointTypes: model.endpointTypes,
        capabilities: model.capabilities,
        inputModalities: model.inputModalities,
        outputModalities: model.outputModalities
      }
      const hasPurposeFieldsChanged =
        inferModelPurpose(restoredPurposeFields) !== modelPurpose ||
        !areReadonlyArraysEqual(purposeFields.endpointTypes, model.endpointTypes) ||
        !areReadonlyArraysEqual(purposeFields.outputModalities, model.outputModalities)
      if (hasPurposeFieldsChanged) {
        setPurposeFields(restoredPurposeFields)
        setEndpointTypes(model.endpointTypes?.length ? [...model.endpointTypes] : [])
        // Restore raw snapshot arrays directly so empty arrays clear autosaved fields and dual endpoints stay intact.
        autoSave({
          purposeFields: restoredPurposeFields,
          classification: nextClassification,
          preservePurposeFields: true
        })
        return
      }
    }
    autoSave({ classification: nextClassification })
  }, [autoSave, mode, model, modelPurpose, purposeFields, savedClassification])

  if (!provider || !model) {
    return <ProviderSettingsDrawer open={open} onClose={onClose} title={t('models.edit')} />
  }

  if (initializedModel !== model) {
    return <ProviderSettingsDrawer open={open} onClose={onClose} title={t('models.edit')} />
  }

  return (
    <ProviderSettingsDrawer open={open} onClose={onClose} title={t('models.edit')}>
      <form
        id="provider-settings-model-edit-form"
        data-testid="provider-settings-model-edit-drawer-content"
        className="flex min-h-0 flex-col gap-4 py-0"
        onSubmit={(event) => event.preventDefault()}>
        <ProviderSection className={drawerClasses.section}>
          <div className={drawerClasses.fieldList}>
            <ModelBasicFields
              values={{
                modelId: apiModelId,
                name,
                group,
                contextWindow,
                maxInputTokens,
                maxOutputTokens,
                endpointTypes
              }}
              showEndpointType={mode === 'endpoint-types'}
              endpointTypeControl="chips"
              modelIdDisabled
              onModelIdChange={(value) => {
                setName(value)
                setGroup(getDefaultGroupName(value))
              }}
              onNameChange={setName}
              onNameBlur={() => autoSave({ name })}
              onGroupChange={setGroup}
              onGroupBlur={() => autoSave({ group })}
              onEndpointTypesChange={(next) => {
                const nextEndpointTypes = [...next]
                setEndpointTypes(nextEndpointTypes)
                autoSave({ endpointTypes: nextEndpointTypes })
              }}
            />
            {mode === 'purpose' && (
              <ModelPurposeFieldsControl
                purpose={modelPurpose}
                chatEndpointType={chatEndpointType}
                chatEndpointTypes={providerChatEndpointTypes}
                onPurposeChange={(nextPurpose) => {
                  inputModalitiesEditedRef.current = true
                  const nextPurposeFields = applyModelPurpose(purposeFields, nextPurpose, {
                    previousPurpose: modelPurpose,
                    chatEndpointType
                  })
                  const nextClassification = {
                    ...classification,
                    primaryType: syncPrimaryTypeForPurpose(classification.primaryType, nextPurpose)
                  }
                  setPurposeFields(nextPurposeFields)
                  setEndpointTypes(nextPurposeFields.endpointTypes)
                  setClassification(nextClassification)
                  autoSave({ purposeFields: nextPurposeFields, classification: nextClassification })
                }}
                onChatEndpointTypeChange={(nextEndpointType) => {
                  const nextPurposeFields = applyModelPurpose(purposeFields, 'chat', {
                    previousPurpose: modelPurpose,
                    chatEndpointType: nextEndpointType
                  })
                  setPurposeFields(nextPurposeFields)
                  setEndpointTypes(nextPurposeFields.endpointTypes)
                  autoSave({ purposeFields: nextPurposeFields })
                }}
              />
            )}
          </div>
        </ProviderSection>

        {open && (
          <ProviderSection className={drawerClasses.section}>
            <div className={drawerClasses.sectionCard}>
              <ModelCustomParameters
                key={model.id}
                initialValue={model.customParameters}
                onSave={(customParameters) =>
                  updateModel(model.providerId, parseUniqueModelId(model.id).modelId, {
                    customParameters
                  })
                }
              />
            </div>
          </ProviderSection>
        )}

        <ProviderActions>
          <Button
            type="button"
            variant="ghost"
            className={drawerClasses.toggleButton}
            onClick={() => setShowMoreSettings((current) => !current)}>
            {t('settings.moresetting.label')}
            {showMoreSettings ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
          </Button>
        </ProviderActions>

        {showMoreSettings && (
          <ProviderSection className={drawerClasses.section}>
            <div data-testid="provider-settings-model-more-settings" className="space-y-4">
              <div className={drawerClasses.sectionCard}>
                <ModelClassificationControls
                  value={classification}
                  hasChanges={hasClassificationChanges}
                  onPrimaryTypeChange={handlePrimaryTypeChange}
                  onCapabilityToggle={handleToggleCapability}
                  onInputModalityToggle={handleToggleInputModality}
                  onReset={handleResetClassification}
                />
                <ProviderHelpText className="mt-2">
                  {t('settings.models.edit.classification_save_hint')}
                </ProviderHelpText>
              </div>

              <div className={drawerClasses.sectionCard}>
                <ModelContextWindowFields
                  contextWindow={contextWindow}
                  maxInputTokens={maxInputTokens}
                  maxOutputTokens={maxOutputTokens}
                  onContextWindowChange={setContextWindow}
                  // The committed value is passed through rather than read back
                  // from state, which has not re-rendered yet at this point.
                  onContextWindowCommit={(contextWindow) => autoSave({ contextWindow })}
                  onMaxInputTokensChange={setMaxInputTokens}
                  onMaxInputTokensCommit={(maxInputTokens) => autoSave({ maxInputTokens })}
                  onMaxOutputTokensChange={setMaxOutputTokens}
                  onMaxOutputTokensCommit={(maxOutputTokens) => autoSave({ maxOutputTokens })}
                />
              </div>

              {effortOptions.length > 0 && (
                <div className={drawerClasses.switchCard}>
                  <div className="flex min-w-0 items-center justify-between gap-3">
                    <label
                      className="truncate font-normal text-[13px] text-muted-foreground leading-5"
                      htmlFor="model-default-reasoning-effort">
                      {t('settings.models.edit.default_reasoning_effort')}
                    </label>
                    <Select
                      value={defaultEffort}
                      onValueChange={(value) => {
                        const effort = effortOptions.find((effort) => effort === value)
                        if (!effort) return
                        setDefaultEffort(effort)
                        autoSave({ reasoning: { defaultEffort: effort } })
                      }}>
                      <SelectTrigger
                        id="model-default-reasoning-effort"
                        size="sm"
                        aria-label={t('settings.models.edit.default_reasoning_effort')}>
                        <SelectValue placeholder={t('assistants.settings.reasoning_effort.default')} />
                      </SelectTrigger>
                      <SelectContent align="end">
                        {effortOptions.map((effort) => (
                          <SelectItem key={effort} value={effort}>
                            {t(EFFORT_LABEL_KEYS[effort])}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              )}

              <ModelStreamingField
                checked={supportsStreaming ?? false}
                onChange={(checked) => {
                  setSupportsStreaming(checked)
                  autoSave({ supportsStreaming: checked })
                }}
              />

              <div className={drawerClasses.sectionCard}>
                <ModelPricingFields
                  key={`${providerId}:${model.id}`}
                  pricing={pricing}
                  retrySave={!!pricing && pricing === failedPricing}
                  onCommit={handlePricingCommit}
                />
              </div>
            </div>
          </ProviderSection>
        )}
      </form>
    </ProviderSettingsDrawer>
  )
}
