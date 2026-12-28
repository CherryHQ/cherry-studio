import { ChevronDown, ChevronUp } from 'lucide-react'
import type { FormEvent } from 'react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { ErrorDetailAction } from '@renderer/components/ErrorDetailAction'
import { ErrorNotice } from '@renderer/components/ErrorNotice'
import { useModelMutations, useModels } from '@renderer/hooks/useModel'
import { useProvider } from '@renderer/hooks/useProvider'
import { getDefaultGroupName } from '@renderer/utils/naming'
import type { ProviderReasoningDto } from '@shared/data/api/schemas/models'
import {
  createUniqueModelId,
  ENDPOINT_TYPE,
  type EndpointType,
  MODALITY,
  type UniqueModelId
} from '@shared/data/types/model'

import ProviderActions from '../../primitives/ProviderActions'
import ProviderSection from '../../primitives/ProviderSection'
import { drawerClasses } from '../../primitives/ProviderSettingsPrimitives'
import { resolveProviderReasoningForManualAdd, toProviderReasoningDto } from '../../utils/modelSync'
import {
  buildModelCapabilities,
  buildModelInputModalities,
  getInitialAddModelFormState,
  getInitialModelClassification,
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
  const [classification, setClassification] = useState(() => getInitialModelClassification())
  const [modelIdTouched, setModelIdTouched] = useState(false)
  const [endpointTypeTouched, setEndpointTypeTouched] = useState(false)
  const [capabilitiesTouched, setCapabilitiesTouched] = useState(false)
  const [inputModalitiesTouched, setInputModalitiesTouched] = useState(false)
  const [showMoreSettings, setShowMoreSettings] = useState(false)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [submitFailure, setSubmitFailure] = useState<
    { kind: 'validation'; message: string } | { kind: 'operation'; message: string; error: unknown } | null
  >(null)
  const submitInFlightRef = useRef(false)
  const modelIdInputRef = useRef<HTMLInputElement>(null)

  const mode: ModelDrawerMode = provider ? getModelDrawerMode(provider) : 'legacy'
  const providerChatEndpointTypes = provider ? getProviderChatEndpointTypes(provider) : []
  const defaultChatEndpoint = providerChatEndpointTypes[0] ?? ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
  const modelPurpose = inferModelPurpose(purposeFields)
  const chatEndpointType = getInitialChatEndpointType(purposeFields, defaultChatEndpoint)

  useEffect(() => {
    setFormState(getInitialAddModelFormState(prefill, defaultChatEndpoint))
    setPurposeFields(getInitialPurposeFields(prefill, defaultChatEndpoint))
    setClassification(getInitialModelClassification(prefill?.model, mode))
    setModelIdTouched(false)
    setEndpointTypeTouched(false)
    setCapabilitiesTouched(false)
    setInputModalitiesTouched(false)
    setShowMoreSettings(false)
    setSubmitFailure(null)
  }, [defaultChatEndpoint, mode, prefill])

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
      setSubmitFailure(null)
      if (value.trim()) {
        setModelIdTouched(false)
      }
    },
    [provider]
  )

  const addSingleModel = useCallback(
    async (values: ModelBasicFormState, providerReasoning?: ProviderReasoningDto) => {
      if (!provider) {
        return null
      }

      const modelId = values.modelId.trim()

      if (models.some((model) => model.id.endsWith(`::${modelId}`))) {
        setSubmitFailure({ kind: 'validation', message: t('error.model.exists') })
        return null
      }

      const classifiedCapabilities = buildModelCapabilities(prefill?.model?.capabilities ?? [], classification)
      const classifiedInputModalities = buildModelInputModalities(prefill?.model?.inputModalities ?? [], classification)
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
                explicitVision: classification.inputModalities.has(MODALITY.IMAGE),
                chatEndpointType
              }
            )
          : null
      const submittedCapabilities = submittedPurposeFields?.capabilities ?? classifiedCapabilities
      const shouldSubmitCapabilities =
        capabilitiesTouched || prefill?.model?.capabilities !== undefined || submittedCapabilities.length > 0
      const submittedInputModalities = submittedPurposeFields?.inputModalities ?? classifiedInputModalities
      const shouldSubmitInputModalities =
        inputModalitiesTouched ||
        prefill?.model?.inputModalities !== undefined ||
        (submittedInputModalities?.length ?? 0) > 0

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
        ...(values.maxOutputTokens !== null ? { maxOutputTokens: values.maxOutputTokens } : {}),
        ...(providerReasoning ? { providerReasoning } : {})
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
      t
    ]
  )

  const submitAddModel = useCallback(async () => {
    if (submitInFlightRef.current) {
      return
    }

    const normalizedId = formState.modelId.trim().replaceAll('，', ',')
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
    setSubmitFailure(null)

    try {
      const submittedIds = normalizedId.includes(',') ? splitModelIds(normalizedId) : [normalizedId]
      const prefillId = prefill?.model?.apiModelId?.trim()
      const prefillReasoning =
        prefillId && !prefill?.model?.presetModelId ? toProviderReasoningDto(prefill?.model?.reasoning) : undefined
      const idsNeedingLookup = submittedIds.filter((id) => !(prefillReasoning && id === prefillId))
      const providerReasoning =
        provider && idsNeedingLookup.length > 0
          ? await resolveProviderReasoningForManualAdd(provider, idsNeedingLookup)
          : new Map<string, ProviderReasoningDto>()
      if (prefillId && prefillReasoning) {
        providerReasoning.set(prefillId, prefillReasoning)
      }

      if (normalizedId.includes(',')) {
        const addedModelIds: UniqueModelId[] = []
        for (const singleId of submittedIds) {
          const addedModelId = await addSingleModel(
            {
              modelId: singleId,
              name: singleId,
              group: '',
              contextWindow: null,
              maxInputTokens: null,
              maxOutputTokens: null,
              endpointTypes: formState.endpointTypes
            },
            providerReasoning.get(singleId)
          )

          if (addedModelId) {
            addedModelIds.push(addedModelId)
          }
        }

        if (addedModelIds.length > 0) {
          onSuccess(addedModelIds)
        }
        return
      }

      const addedModelId = await addSingleModel(
        {
          ...formState,
          modelId: normalizedId
        },
        providerReasoning.get(normalizedId)
      )
      if (addedModelId) {
        onSuccess([addedModelId])
      }
    } catch (cause) {
      setSubmitFailure({ kind: 'operation', error: cause, message: t('settings.models.manage.operation_failed') })
    } finally {
      submitInFlightRef.current = false
      setIsSubmitting(false)
    }
  }, [addSingleModel, formState, mode, onSuccess, prefill?.model, provider, t])

  const handlePrimaryTypeChange = useCallback((primaryType: ModelPrimaryType) => {
    setCapabilitiesTouched(true)
    setClassification((current) => ({ ...current, primaryType }))
  }, [])

  const handleCapabilityToggle = useCallback((capability: ModelCapabilityToggle) => {
    setCapabilitiesTouched(true)
    setClassification((current) => {
      const capabilities = new Set(current.capabilities)
      if (capabilities.has(capability)) {
        capabilities.delete(capability)
      } else {
        capabilities.add(capability)
      }
      return { ...current, capabilities }
    })
  }, [])

  const handleInputModalityToggle = useCallback((modality: ModelInputModality) => {
    setInputModalitiesTouched(true)
    setClassification((current) => {
      const inputModalities = new Set(current.inputModalities)
      if (inputModalities.has(modality)) {
        inputModalities.delete(modality)
      } else {
        inputModalities.add(modality)
      }
      return { ...current, inputModalities }
    })
  }, [])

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
                setCapabilitiesTouched(true)
                setClassification((current) => ({
                  ...current,
                  primaryType:
                    nextPurpose === 'chat' ? (current.primaryType === 'image' ? 'text' : current.primaryType) : 'image'
                }))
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

      {submitFailure && (
        <ErrorNotice
          variant="inline"
          title={submitFailure.message}
          detail={
            submitFailure.kind === 'operation' ? (
              <ErrorDetailAction
                error={submitFailure.error}
                message={submitFailure.message}
                operation="model.add"
                providerId={providerId}
                source="settings.models"
              />
            ) : undefined
          }
        />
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
                onPrimaryTypeChange={handlePrimaryTypeChange}
                onCapabilityToggle={handleCapabilityToggle}
                onInputModalityToggle={handleInputModalityToggle}
              />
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
