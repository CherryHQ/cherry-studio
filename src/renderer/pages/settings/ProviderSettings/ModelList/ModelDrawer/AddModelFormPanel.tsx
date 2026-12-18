import { ChevronDown, ChevronUp } from 'lucide-react'
import type { FormEvent } from 'react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { useModelMutations, useModels, useResolvedProviderModel } from '@renderer/hooks/useModel'
import { useProvider } from '@renderer/hooks/useProvider'
import { getDefaultGroupName } from '@renderer/utils/naming'
import { createUniqueModelId, ENDPOINT_TYPE, type EndpointType, type UniqueModelId } from '@shared/data/types/model'

import ProviderActions from '../../primitives/ProviderActions'
import ProviderSection from '../../primitives/ProviderSection'
import { drawerClasses, ProviderHelpText } from '../../primitives/ProviderSettingsPrimitives'
import {
  buildModelCapabilities,
  buildModelInputModalities,
  getInitialAddModelFormState,
  getInitialModelClassification,
  LEGACY_INPUT_MODALITY_CAPABILITIES,
  splitModelIds
} from './helpers'
import { ModelBasicFields } from './ModelBasicFields'
import { ModelClassificationControls } from './ModelClassificationControls'
import { ModelContextWindowFields } from './ModelContextWindowFields'
import {
  applyModelPurpose,
  getInitialChatEndpointType,
  getModelDrawerMode,
  getProviderChatEndpointTypes,
  inferModelPurpose,
  type ModelPurposeFields
} from './modelPurpose'
import { ModelPurposeFields as ModelPurposeFieldsControl } from './ModelPurposeFields'
import type {
  AddModelDrawerPrefill,
  ModelBasicFormState,
  ModelCapabilityToggle,
  ModelClassificationState,
  ModelDrawerMode,
  ModelInputModality,
  ModelPrimaryType
} from './types'

function getInitialPurposeFields(
  prefill: AddModelDrawerPrefill | null,
  defaultEndpointType: EndpointType
): ModelPurposeFields {
  const initialForm = getInitialAddModelFormState(prefill, defaultEndpointType)
  return {
    endpointTypes: initialForm.endpointTypes,
    capabilities: prefill?.model?.capabilities,
    inputModalities: prefill?.model?.inputModalities,
    outputModalities: prefill?.model?.outputModalities
  }
}

export interface AddModelDrawerFooterBinding {
  isSubmitting: boolean
  cancel: () => void
  submit: () => void
}

export interface AddModelFormPanelProps {
  providerId: string
  prefill: AddModelDrawerPrefill | null
  onSuccess: (modelIds: UniqueModelId[]) => void
  onCancel: () => void
  showPurposeSelection?: boolean
  onDrawerFooterBinding?: (binding: AddModelDrawerFooterBinding | null) => void
  formId?: string
  'data-testid'?: string
}

export default function AddModelFormPanel({
  providerId,
  prefill,
  onSuccess,
  onCancel,
  showPurposeSelection = true,
  onDrawerFooterBinding,
  formId = 'provider-settings-model-add-form',
  'data-testid': dataTestId = 'provider-settings-model-add-drawer-content'
}: AddModelFormPanelProps) {
  const { t } = useTranslation()
  const { provider } = useProvider(providerId)
  const { models } = useModels({ providerId })
  const { createModel } = useModelMutations()
  const [formState, setFormState] = useState<ModelBasicFormState>(() =>
    getInitialAddModelFormState(null, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
  )
  const [purposeFields, setPurposeFields] = useState<ModelPurposeFields>(() =>
    getInitialPurposeFields(null, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
  )
  const [capabilityOverride, setCapabilityOverride] = useState<Omit<
    ModelClassificationState,
    'inputModalities'
  > | null>(null)
  const [inputOverride, setInputOverride] = useState<Set<ModelInputModality> | null>(null)
  const [modelIdTouched, setModelIdTouched] = useState(false)
  const [endpointTypeTouched, setEndpointTypeTouched] = useState(false)
  const [showMoreSettings, setShowMoreSettings] = useState(false)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const submitInFlightRef = useRef(false)
  const modelIdInputRef = useRef<HTMLInputElement>(null)

  const mode: ModelDrawerMode = provider ? getModelDrawerMode(provider) : 'legacy'
  const providerChatEndpointTypes = provider ? getProviderChatEndpointTypes(provider) : []
  const defaultChatEndpoint = providerChatEndpointTypes[0] ?? ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
  const modelPurpose = inferModelPurpose(purposeFields)
  const chatEndpointType = getInitialChatEndpointType(purposeFields, defaultChatEndpoint)

  const normalizedId = formState.modelId.trim().replaceAll('，', ',')
  const isBatchInput = normalizedId.includes(',')
  const { resolvedModel, isLoading } = useResolvedProviderModel(providerId, isBatchInput ? null : normalizedId, {
    enabled: !!provider && !prefill?.model
  })
  const sourceModel = prefill?.model ?? resolvedModel
  const capabilitiesTouched = capabilityOverride !== null
  const inputModalitiesTouched = inputOverride !== null
  const classification = useMemo(() => {
    const defaults = getInitialModelClassification(sourceModel)
    return {
      ...(capabilityOverride ?? {
        primaryType: isBatchInput || isLoading ? null : defaults.primaryType,
        capabilities: defaults.capabilities
      }),
      inputModalities: inputOverride ?? defaults.inputModalities
    }
  }, [sourceModel, isBatchInput, isLoading, capabilityOverride, inputOverride])

  useEffect(() => {
    setFormState(getInitialAddModelFormState(prefill, defaultChatEndpoint))
    setPurposeFields(getInitialPurposeFields(prefill, defaultChatEndpoint))
    setCapabilityOverride(null)
    setInputOverride(null)
    setModelIdTouched(false)
    setEndpointTypeTouched(false)
    setShowMoreSettings(false)
    setSubmitError(null)
  }, [defaultChatEndpoint, prefill])

  const handleModelIdChange = useCallback(
    (value: string) => {
      if (!provider) {
        return
      }

      setFormState((current) => ({
        ...current,
        modelId: value,
        name: value,
        group: getDefaultGroupName(value, provider.id)
      }))
      setSubmitError(null)
      if (value.trim()) {
        setModelIdTouched(false)
      }
    },
    [provider]
  )

  const addSingleModel = useCallback(
    async (values: ModelBasicFormState) => {
      if (!provider) {
        return null
      }

      const modelId = values.modelId.trim()

      if (models.some((model) => model.id.endsWith(`::${modelId}`))) {
        setSubmitError(t('error.model.exists'))
        return null
      }

      const classifiedCapabilities = buildModelCapabilities(
        sourceModel?.capabilities ?? [],
        classification,
        !inputModalitiesTouched
      )
      const classifiedInputModalities = buildModelInputModalities(sourceModel?.inputModalities ?? [], classification)
      const submittedPurposeFields =
        mode === 'purpose'
          ? applyModelPurpose(
              {
                ...purposeFields,
                capabilities: classifiedCapabilities,
                inputModalities: classifiedInputModalities
              },
              modelPurpose,
              {
                previousPurpose: 'chat',
                chatEndpointType
              }
            )
          : null
      const submittedCapabilities = submittedPurposeFields?.capabilities ?? classifiedCapabilities
      // Omitted fields inherit registry metadata. Previewing a default must never freeze it as an override.
      const stripLegacyInputs =
        inputModalitiesTouched &&
        LEGACY_INPUT_MODALITY_CAPABILITIES.some((capability) => sourceModel?.capabilities.includes(capability))
      const shouldSubmitCapabilities =
        capabilitiesTouched ||
        prefill?.model?.capabilities !== undefined ||
        stripLegacyInputs ||
        (mode === 'purpose' && modelPurpose !== 'chat')
      const submittedInputModalities = submittedPurposeFields?.inputModalities ?? classifiedInputModalities
      const shouldSubmitInputModalities =
        inputModalitiesTouched ||
        prefill?.model?.inputModalities !== undefined ||
        (mode === 'purpose' && modelPurpose === 'image-edit')

      await createModel({
        providerId,
        modelId,
        name: values.name ? values.name : modelId.toUpperCase(),
        group: values.group || getDefaultGroupName(modelId),
        endpointTypes:
          submittedPurposeFields != null
            ? [...submittedPurposeFields.endpointTypes]
            : mode === 'endpoint-types' && values.endpointTypes?.length
              ? [...values.endpointTypes]
              : undefined,
        ...(shouldSubmitCapabilities ? { capabilities: submittedCapabilities } : {}),
        ...(shouldSubmitInputModalities ? { inputModalities: submittedInputModalities } : {}),
        ...(submittedPurposeFields?.outputModalities !== undefined
          ? { outputModalities: submittedPurposeFields.outputModalities }
          : {}),
        ...(values.contextWindow !== null ? { contextWindow: values.contextWindow } : {}),
        ...(values.maxInputTokens !== null ? { maxInputTokens: values.maxInputTokens } : {}),
        ...(values.maxOutputTokens !== null ? { maxOutputTokens: values.maxOutputTokens } : {})
      })

      return createUniqueModelId(providerId, modelId)
    },
    [
      capabilitiesTouched,
      chatEndpointType,
      classification,
      createModel,
      mode,
      modelPurpose,
      models,
      inputModalitiesTouched,
      prefill?.model,
      provider,
      providerId,
      purposeFields,
      sourceModel,
      t
    ]
  )

  const submitAddModel = useCallback(async () => {
    if (submitInFlightRef.current) {
      return
    }

    if (!normalizedId) {
      setModelIdTouched(true)
      modelIdInputRef.current?.focus()
      return
    }

    if (mode === 'endpoint-types' && !(formState.endpointTypes?.length ?? 0)) {
      setEndpointTypeTouched(true)
      return
    }

    submitInFlightRef.current = true
    setIsSubmitting(true)
    setSubmitError(null)

    try {
      if (isBatchInput) {
        const addedModelIds: UniqueModelId[] = []
        for (const singleId of splitModelIds(normalizedId)) {
          const addedModelId = await addSingleModel({
            modelId: singleId,
            name: singleId,
            group: '',
            contextWindow: null,
            maxInputTokens: null,
            maxOutputTokens: null,
            endpointTypes: formState.endpointTypes
          })

          if (addedModelId) {
            addedModelIds.push(addedModelId)
          }
        }

        if (addedModelIds.length > 0) {
          onSuccess(addedModelIds)
        }
        return
      }

      const addedModelId = await addSingleModel({
        ...formState,
        modelId: normalizedId
      })
      if (addedModelId) {
        onSuccess([addedModelId])
      }
    } catch {
      setSubmitError(t('settings.models.manage.operation_failed'))
    } finally {
      submitInFlightRef.current = false
      setIsSubmitting(false)
    }
  }, [addSingleModel, formState, isBatchInput, mode, normalizedId, onSuccess, t])

  function handlePrimaryTypeChange(primaryType: ModelPrimaryType) {
    setCapabilityOverride({ primaryType, capabilities: classification.capabilities })
  }

  function handleCapabilityToggle(capability: ModelCapabilityToggle) {
    const capabilities = new Set(classification.capabilities)
    if (capabilities.has(capability)) capabilities.delete(capability)
    else capabilities.add(capability)
    setCapabilityOverride({ primaryType: classification.primaryType, capabilities })
  }

  function handleInputModalityToggle(modality: ModelInputModality) {
    const inputModalities = new Set(classification.inputModalities)
    if (inputModalities.has(modality)) inputModalities.delete(modality)
    else inputModalities.add(modality)
    setInputOverride(inputModalities)
  }

  const handleFormSubmit = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      await submitAddModel()
    },
    [submitAddModel]
  )

  const submitRunnerRef = useRef(submitAddModel)
  submitRunnerRef.current = submitAddModel

  const runSubmit = useCallback(() => {
    void submitRunnerRef.current()
  }, [])

  useLayoutEffect(() => {
    if (!onDrawerFooterBinding) {
      return
    }

    if (!provider) {
      onDrawerFooterBinding(null)
      return
    }

    onDrawerFooterBinding({
      isSubmitting,
      cancel: onCancel,
      submit: runSubmit
    })
  }, [provider, isSubmitting, onCancel, onDrawerFooterBinding, runSubmit])

  useEffect(() => {
    if (!onDrawerFooterBinding) {
      return
    }

    return () => {
      onDrawerFooterBinding(null)
    }
  }, [onDrawerFooterBinding])

  if (!provider) {
    return null
  }

  const form = (
    <form
      id={formId}
      data-testid={dataTestId}
      className="flex min-h-0 flex-col gap-4 py-0"
      onSubmit={(event) => void handleFormSubmit(event)}>
      <ProviderSection className={drawerClasses.section}>
        <div className={drawerClasses.fieldList}>
          <ModelBasicFields
            values={formState}
            showEndpointType={mode === 'endpoint-types'}
            showRequiredIndicator
            layout="horizontal"
            modelIdAutoFocus
            modelIdInputRef={modelIdInputRef}
            modelIdError={
              modelIdTouched && !formState.modelId.trim() ? t('settings.models.add.model_id.required') : undefined
            }
            endpointTypeError={endpointTypeTouched ? t('settings.models.add.endpoint_type.required') : undefined}
            onModelIdChange={handleModelIdChange}
            onNameChange={(value) => setFormState((current) => ({ ...current, name: value }))}
            onGroupChange={(value) => setFormState((current) => ({ ...current, group: value }))}
            onEndpointTypesChange={(next) => {
              setEndpointTypeTouched(false)
              setFormState((current) => ({ ...current, endpointTypes: [...next] }))
            }}
          />
          {mode === 'purpose' && showPurposeSelection && (
            <ModelPurposeFieldsControl
              purpose={modelPurpose}
              chatEndpointType={chatEndpointType}
              chatEndpointTypes={providerChatEndpointTypes}
              onPurposeChange={(nextPurpose) => {
                handlePrimaryTypeChange(
                  nextPurpose === 'chat'
                    ? classification.primaryType === 'image'
                      ? 'text'
                      : (classification.primaryType ?? 'text')
                    : 'image'
                )
                setPurposeFields((current) =>
                  applyModelPurpose(current, nextPurpose, {
                    previousPurpose: inferModelPurpose(current),
                    chatEndpointType
                  })
                )
              }}
              onChatEndpointTypeChange={(nextEndpointType) => {
                setPurposeFields((current) =>
                  applyModelPurpose(current, 'chat', {
                    previousPurpose: inferModelPurpose(current),
                    chatEndpointType: nextEndpointType
                  })
                )
              }}
            />
          )}
        </div>
      </ProviderSection>

      {submitError && (
        <div
          role="alert"
          className="rounded-md border border-error-border bg-error-subtle px-3 py-2 text-error-subtle-foreground text-xs leading-4">
          {submitError}
        </div>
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
          <div className="space-y-4">
            <div className={drawerClasses.sectionCard}>
              <ModelClassificationControls
                value={classification}
                hasChanges={capabilitiesTouched || inputModalitiesTouched}
                onReset={() => {
                  setCapabilityOverride(null)
                  setInputOverride(null)
                  if (mode === 'purpose' && modelPurpose !== 'chat') {
                    setPurposeFields(getInitialPurposeFields(prefill, defaultChatEndpoint))
                  }
                }}
                onPrimaryTypeChange={handlePrimaryTypeChange}
                onCapabilityToggle={handleCapabilityToggle}
                onInputModalityToggle={handleInputModalityToggle}
              />
              {(isBatchInput || resolvedModel?.presetModelId) && (
                <ProviderHelpText className="mt-2">{t('settings.models.add.catalog_defaults')}</ProviderHelpText>
              )}
            </div>

            <div className={drawerClasses.sectionCard}>
              <ModelContextWindowFields
                contextWindow={formState.contextWindow}
                maxInputTokens={formState.maxInputTokens}
                maxOutputTokens={formState.maxOutputTokens}
                onContextWindowChange={(value) => setFormState((current) => ({ ...current, contextWindow: value }))}
                onMaxInputTokensChange={(value) => setFormState((current) => ({ ...current, maxInputTokens: value }))}
                onMaxOutputTokensChange={(value) => setFormState((current) => ({ ...current, maxOutputTokens: value }))}
              />
            </div>
          </div>
        </ProviderSection>
      )}
    </form>
  )

  if (!onDrawerFooterBinding) {
    return (
      <>
        {form}
        <ProviderActions className={drawerClasses.footer}>
          <Button variant="outline" type="button" disabled={isSubmitting} onClick={onCancel}>
            {t('common.cancel')}
          </Button>
          <Button type="button" loading={isSubmitting} onClick={() => void submitAddModel()}>
            {t('settings.models.add.add_model')}
          </Button>
        </ProviderActions>
      </>
    )
  }

  return form
}
