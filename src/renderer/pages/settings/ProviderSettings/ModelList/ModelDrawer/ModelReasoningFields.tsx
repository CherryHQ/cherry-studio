import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Checkbox,
  InputNumber,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@cherrystudio/ui'
import { useModelById, useModelMutations } from '@renderer/hooks/useModel'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { parseUniqueModelId, type Model } from '@shared/data/types/model'
import {
  ConcreteReasoningEffortSchema,
  REASONING_ENDPOINTS,
  ReasoningOverridesPatchSchema,
  type ReasoningEndpoint,
  type ReasoningParameterOverrides,
  type ReasoningShape
} from '@shared/data/types/reasoningOverrides'
import type { OutputFor } from '@shared/ipc/types'
import { ReasoningEffortOptionSchema, type ReasoningEffortOption } from '@shared/types/aiSdk'

import ProviderField from '../../primitives/ProviderField'

const tiers = ConcreteReasoningEffortSchema.options
const shapes: Partial<Record<ReasoningEndpoint, readonly ReasoningShape[]>> = {
  'openai-chat-completions': [
    { type: 'flat-effort' },
    { type: 'nested-effort' },
    { type: 'chat-template', flag: 'enable_thinking' }
  ],
  'anthropic-messages': [{ type: 'adaptive' }, { type: 'budget' }],
  'google-generate-content': [{ type: 'level' }, { type: 'budget' }]
}
const shapeId = (shape: ReasoningShape) => shape.type
const shapeLabel = (shape: ReasoningShape) =>
  shape.type === 'flat-effort'
    ? 'reasoning_effort'
    : shape.type === 'nested-effort'
      ? 'reasoning.effort'
      : shape.type === 'chat-template'
        ? 'chat_template_kwargs'
        : shape.type

type Draft = { [K in keyof ReasoningParameterOverrides]?: ReasoningParameterOverrides[K] | null } & {
  shape?: ReasoningShape | null
}
type Preview = OutputFor<'provider.preview_reasoning'>

function Choice({
  label,
  value,
  choices,
  onChange,
  disabled
}: {
  label: string
  value: string
  choices: readonly { value: string; label: string }[]
  onChange: (value: string) => void
  disabled?: boolean
}) {
  return (
    <Select value={value} onValueChange={onChange} disabled={disabled}>
      <SelectTrigger aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {choices.map((choice) => (
          <SelectItem key={choice.value} value={choice.value}>
            {choice.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

export function ModelReasoningFields({
  model: initialModel,
  endpoints
}: {
  model: Model
  endpoints: readonly string[]
}) {
  const { model: currentModel } = useModelById(initialModel.id)
  const model = currentModel ?? initialModel
  const { t } = useTranslation()
  const available = REASONING_ENDPOINTS.filter((endpoint) => endpoints.includes(endpoint))
  const [scope, setScope] = useState<ReasoningEndpoint | 'model'>('model')
  const [previewEndpoint, setPreviewEndpoint] = useState<ReasoningEndpoint>(available[0] ?? 'openai-chat-completions')
  const [drafts, setDrafts] = useState<Partial<Record<ReasoningEndpoint | 'model', Draft>>>({})
  const [selection, setSelection] = useState<ReasoningEffortOption>('high')
  const [preview, setPreview] = useState<Preview>()
  const [saving, setSaving] = useState(false)
  const [maxTokens, setMaxTokens] = useState<number | null>(model.maxOutputTokens ?? null)
  const [saveError, setSaveError] = useState<string>()
  const { updateModel } = useModelMutations()
  const { modelId } = parseUniqueModelId(model.id)
  const draft = drafts[scope] ?? {}
  const saved = scope === 'model' ? model.reasoningOverrides?.model : model.reasoningOverrides?.endpoints?.[scope]
  const values = { ...saved, ...draft }
  const rawPatch = {
    model: drafts.model,
    endpoints: Object.fromEntries(Object.entries(drafts).filter(([key]) => key !== 'model'))
  }
  const patchResult = ReasoningOverridesPatchSchema.safeParse(rawPatch)
  const serializedPatch = patchResult.success ? JSON.stringify(patchResult.data) : undefined
  const dirty = Object.values(drafts).some((fields) => Object.keys(fields).length > 0)
  const endpoint = scope === 'model' ? previewEndpoint : scope
  const validPreview = preview?.ok ? preview : undefined
  const inherit = t('settings.models.reasoning.inherit')
  const reset = t('common.reset')
  const labels = {
    adjustment: t('settings.models.reasoning.adjustment'),
    advanced: t('settings.models.reasoning.advanced'),
    auto: t('settings.models.reasoning.auto'),
    budget: t('settings.models.reasoning.budget'),
    default: t('settings.models.reasoning.default'),
    dormant: t('settings.models.reasoning.dormant'),
    effortMap: t('settings.models.reasoning.effortMap'),
    endpoint: t('settings.models.reasoning.endpoint'),
    hint: t('settings.models.reasoning.hint'),
    inherit: t('settings.models.reasoning.inherit'),
    inherited: t('settings.models.reasoning.inherited'),
    levels: t('settings.models.reasoning.levels'),
    max: t('settings.models.reasoning.max'),
    min: t('settings.models.reasoning.min'),
    model: t('settings.models.reasoning.model'),
    offEnabled: t('settings.models.reasoning.offEnabled'),
    outputLimit: t('settings.models.reasoning.outputLimit'),
    preview: t('settings.models.reasoning.preview'),
    profile: t('settings.models.reasoning.profile'),
    resetAll: t('settings.models.reasoning.resetAll'),
    scope: t('settings.models.reasoning.scope'),
    selection: t('settings.models.reasoning.selection'),
    sendParameters: t('settings.models.reasoning.sendParameters'),
    shape: t('settings.models.reasoning.shape'),
    title: t('settings.models.reasoning.title'),
    unchanged: t('settings.models.reasoning.unchanged')
  }
  const label = (key: keyof typeof labels) => labels[key]
  const options = (items: string[]) => items.map((value) => ({ value, label: value === 'inherit' ? inherit : value }))
  const change = (fields: Draft) => {
    setDrafts((current) => ({ ...current, [scope]: { ...current[scope], ...fields } }))
    setSaveError(undefined)
  }
  const fieldTitle = (field: keyof Draft) => (
    <span>
      {label(field)}{' '}
      <span className="text-xs text-muted-foreground">{label(validPreview?.sources[field] ?? 'inherited')}</span>
    </span>
  )
  const resetField = (field: keyof Draft) => (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      aria-label={`${reset}: ${label(field)}`}
      onClick={() => change({ [field]: null })}>
      {reset}
    </Button>
  )

  useEffect(() => {
    let cancelled = false
    setPreview(undefined)
    if (serializedPatch === undefined) return
    const patch = ReasoningOverridesPatchSchema.parse(JSON.parse(serializedPatch))
    void ipcApi
      .request('provider.preview_reasoning', {
        providerId: model.providerId,
        modelId,
        endpoint,
        selection,
        patch,
        maxTokens: maxTokens ?? undefined
      })
      .then((result) => {
        if (!cancelled) setPreview(result)
      })
      .catch((error: unknown) => {
        if (!cancelled) setPreview({ ok: false, error: error instanceof Error ? error.message : String(error) })
      })
    return () => {
      cancelled = true
    }
  }, [model, modelId, endpoint, selection, serializedPatch, maxTokens])

  const save = async (resetAll = false) => {
    if (!resetAll && !patchResult.success) return
    setSaving(true)
    try {
      await updateModel(model.providerId, modelId, {
        reasoningOverrides: resetAll ? null : ReasoningOverridesPatchSchema.parse(rawPatch)
      })
      setDrafts({})
      toast.success(t('common.saved'))
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error))
    } finally {
      setSaving(false)
    }
  }
  const effectiveLevels =
    values.levels ??
    validPreview?.selectable.flatMap((value) => {
      const parsed = ConcreteReasoningEffortSchema.safeParse(value)
      return parsed.success ? [parsed.data] : []
    }) ??
    []
  const selectedShape = values.shape
  const toggle = selectedShape?.type === 'chat-template'
  const tierMode =
    !toggle &&
    ((selectedShape !== undefined && selectedShape !== null) || values.levels != null || validPreview?.levels)
  const budgetMode =
    selectedShape?.type === 'budget' || values.budget != null || (!selectedShape && validPreview?.budget)
  const budget = values.budget
  const auto = values.auto
  const error =
    saveError ??
    (!patchResult.success
      ? patchResult.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('\n')
      : preview && !preview.ok
        ? preview.error
        : !preview
          ? model.reasoningConfigurationError
          : undefined)

  if (!available.length) return null
  return (
    <div className="space-y-4" data-testid="model-reasoning-fields">
      <h3 className="text-sm font-medium">{label('title')}</h3>
      <p className="text-xs text-muted-foreground">{label('hint')}</p>
      {!model.capabilities.includes('reasoning') && (
        <p role="status" className="text-sm text-muted-foreground">
          {label('dormant')}
        </p>
      )}
      <ProviderField title={label('scope')}>
        <Choice
          label={label('scope')}
          value={scope}
          choices={[{ value: 'model', label: label('model') }, ...available.map((value) => ({ value, label: value }))]}
          onChange={(value) => {
            if (value === 'model' || REASONING_ENDPOINTS.some((item) => item === value))
              setScope(value === 'model' ? value : REASONING_ENDPOINTS.find((item) => item === value)!)
          }}
        />
      </ProviderField>
      <ProviderField title={fieldTitle('sendParameters')} action={resetField('sendParameters')}>
        <Choice
          label={label('sendParameters')}
          value={values.sendParameters == null ? 'inherit' : String(values.sendParameters)}
          choices={[
            { value: 'inherit', label: inherit },
            { value: 'true', label: t('common.enabled') },
            { value: 'false', label: t('common.disabled') }
          ]}
          onChange={(value) => change({ sendParameters: value === 'inherit' ? null : value === 'true' })}
        />
      </ProviderField>
      {scope !== 'model' && shapes[scope] && (
        <details>
          <summary className="cursor-pointer text-sm">{label('advanced')}</summary>
          <div className="mt-3 space-y-4">
            {shapes[scope] && (
              <ProviderField title={fieldTitle('shape')} action={resetField('shape')}>
                <Choice
                  label={label('shape')}
                  value={selectedShape ? shapeId(selectedShape) : 'inherit'}
                  choices={[
                    { value: 'inherit', label: inherit },
                    ...(shapes[scope] ?? []).map((shape) => ({ value: shapeId(shape), label: shapeLabel(shape) }))
                  ]}
                  onChange={(value) => {
                    const shape = shapes[scope]?.find((item) => shapeId(item) === value) ?? null
                    change({
                      shape,
                      budget: null,
                      auto: null,
                      ...(shape?.type === 'chat-template' ? { levels: [], effortMap: {} } : {})
                    })
                  }}
                />
              </ProviderField>
            )}
            {selectedShape?.type === 'chat-template' && (
              <ProviderField title="chat_template_kwargs">
                <Choice
                  label="chat_template_kwargs"
                  value={selectedShape.flag}
                  choices={options(['enable_thinking', 'thinking'])}
                  onChange={(flag) => {
                    if (flag === 'enable_thinking' || flag === 'thinking')
                      change({ shape: { type: 'chat-template', flag } })
                  }}
                />
              </ProviderField>
            )}
          </div>
        </details>
      )}
      {tierMode && (
        <>
          <ProviderField title={fieldTitle('levels')} action={resetField('levels')}>
            <div className="flex flex-wrap gap-3">
              {tiers.map((tier) => (
                <label key={tier} className="flex items-center gap-2 text-sm">
                  <Checkbox
                    checked={effectiveLevels.includes(tier)}
                    onCheckedChange={(checked) =>
                      change({
                        levels: checked ? [...effectiveLevels, tier] : effectiveLevels.filter((item) => item !== tier)
                      })
                    }
                  />
                  {tier}
                </label>
              ))}
            </div>
          </ProviderField>
          <ProviderField title={fieldTitle('effortMap')} action={resetField('effortMap')}>
            <div className="grid grid-cols-2 gap-2">
              {tiers.map((tier) => (
                <div key={tier} className="flex items-center gap-2">
                  <span className="w-12 text-sm">{tier}</span>
                  <Choice
                    label={`${label('effortMap')}: ${tier}`}
                    value={values.effortMap?.[tier] ?? 'inherit'}
                    choices={options(['inherit', ...effectiveLevels.filter((target) => target !== tier)])}
                    onChange={(value) => {
                      const mapping = { ...values.effortMap }
                      const parsed = ConcreteReasoningEffortSchema.safeParse(value)
                      if (parsed.success) mapping[tier] = parsed.data
                      else delete mapping[tier]
                      change({ effortMap: mapping })
                    }}
                  />
                </div>
              ))}
            </div>
          </ProviderField>
        </>
      )}
      <ProviderField title={fieldTitle('offEnabled')} action={resetField('offEnabled')}>
        <Choice
          label={label('offEnabled')}
          value={values.offEnabled == null ? 'inherit' : String(values.offEnabled)}
          choices={[
            { value: 'inherit', label: inherit },
            { value: 'true', label: t('common.enabled') },
            { value: 'false', label: t('common.disabled') }
          ]}
          onChange={(value) => change({ offEnabled: value === 'inherit' ? null : value === 'true' })}
        />
      </ProviderField>
      <ProviderField title={fieldTitle('auto')} action={resetField('auto')}>
        <Choice
          label={label('auto')}
          value={auto?.mode === 'effort' ? auto.effort : (auto?.mode ?? 'inherit')}
          choices={[
            { value: 'inherit', label: inherit },
            { value: 'disabled', label: t('common.disabled') },
            { value: 'profile', label: label('profile') },
            ...(!toggle &&
            !budgetMode &&
            (scope === 'model' ||
              scope === 'openai-chat-completions' ||
              scope === 'openai-responses' ||
              scope === 'ollama-chat')
              ? options(effectiveLevels)
              : [])
          ]}
          onChange={(value) => {
            const effort = ConcreteReasoningEffortSchema.safeParse(value)
            change({
              auto: effort.success
                ? { mode: 'effort', effort: effort.data }
                : value === 'disabled' || value === 'profile'
                  ? { mode: value }
                  : null
            })
          }}
        />
      </ProviderField>
      {budgetMode && (
        <ProviderField title={fieldTitle('budget')} action={resetField('budget')}>
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={budget != null}
              onCheckedChange={(checked) =>
                change({
                  budget: checked
                    ? {
                        min:
                          model.reasoning?.thinkingTokenLimits?.min ?? (endpoint === 'anthropic-messages' ? 1024 : 0),
                        max: model.reasoning?.thinkingTokenLimits?.max ?? 16384
                      }
                    : null
                })
              }
            />
            {label('budget')}
          </label>
          {budget && (
            <div className="grid grid-cols-2 gap-3">
              {(['min', 'max', 'default', ...effectiveLevels] as const).map((key) => {
                const isLimit = key === 'min' || key === 'max' || key === 'default'
                const name = isLimit ? label(key) : key
                return (
                  <label key={key} className="space-y-1 text-sm">
                    {name}
                    <InputNumber
                      aria-label={`${label('budget')}: ${name}`}
                      min={0}
                      value={(isLimit ? budget[key] : budget.byLevel?.[key]) ?? null}
                      onValueChange={(value) => {
                        if (isLimit)
                          change({ budget: { ...budget, [key]: value ?? (key === 'default' ? undefined : 0) } })
                        else {
                          const byLevel = { ...budget.byLevel }
                          if (value === null) delete byLevel[key]
                          else byLevel[key] = value
                          change({ budget: { ...budget, byLevel } })
                        }
                      }}
                    />
                  </label>
                )
              })}
            </div>
          )}
        </ProviderField>
      )}
      <ProviderField title={label('preview')}>
        {scope === 'model' && (
          <Choice
            label={label('endpoint')}
            value={previewEndpoint}
            choices={available.map((value) => ({ value, label: value }))}
            onChange={(value) => {
              const item = available.find((item) => item === value)
              if (item) setPreviewEndpoint(item)
            }}
          />
        )}
        <Choice
          label={label('selection')}
          value={selection}
          choices={options(ReasoningEffortOptionSchema.options)}
          onChange={(value) => setSelection(ReasoningEffortOptionSchema.parse(value))}
        />
        <InputNumber
          aria-label={label('outputLimit')}
          placeholder={label('outputLimit')}
          min={1}
          value={maxTokens}
          onValueChange={setMaxTokens}
        />
        {validPreview && (
          <>
            <p className="text-xs text-muted-foreground">
              {validPreview.requested} → {validPreview.effective} ·{' '}
              {label(validPreview.requested === validPreview.effective ? 'unchanged' : 'adjustment')}
            </p>
            <pre className="overflow-auto rounded-md bg-background-subtle p-3 text-xs">{validPreview.fragment}</pre>
          </>
        )}
      </ProviderField>
      {error && (
        <p role="alert" className="whitespace-pre-wrap text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button
          type="button"
          disabled={!dirty || saving || !validPreview || !patchResult.success}
          onClick={() => void save()}>
          {t('common.save')}
        </Button>
        <Button
          type="button"
          variant="ghost"
          disabled={saving || !model.reasoningOverrides}
          onClick={() => void save(true)}>
          {label('resetAll')}
        </Button>
        <Button
          type="button"
          variant="ghost"
          disabled={saving}
          onClick={() =>
            change({
              sendParameters: null,
              levels: null,
              effortMap: null,
              offEnabled: null,
              auto: null,
              budget: null,
              ...(scope === 'model' || !shapes[scope] ? {} : { shape: null })
            })
          }>
          {reset}
        </Button>
      </div>
    </div>
  )
}
