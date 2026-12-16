import { AudioLines, Image, Network, Type, Video, Volume2, type LucideIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { CustomTag } from '@cherrystudio/ui'
import { ModelTag, type ModelDisplayTag } from '@renderer/components/tags/Model'
import { drawerClasses } from '@renderer/pages/settings/ProviderSettings/primitives/ProviderSettingsPrimitives'
import { MODALITY, MODEL_CAPABILITY, type Modality, type ModelCapability } from '@shared/data/types/model'

import { toggleModelValue } from './helpers'
import type { ModelMetadata } from './types'

interface ModelMetadataControlsProps {
  value: ModelMetadata
  onChange: (patch: Partial<ModelMetadata>) => void
}

type MetadataTagOption = { label: string } & ({ tag: ModelDisplayTag } | { icon: LucideIcon; color: string })

const CAPABILITY_OPTIONS = [
  { value: MODEL_CAPABILITY.REASONING, tag: 'reasoning', label: 'models.type.reasoning' },
  { value: MODEL_CAPABILITY.FUNCTION_CALL, tag: 'function-call', label: 'models.type.function_calling' },
  {
    value: MODEL_CAPABILITY.IMAGE_GENERATION,
    icon: Image,
    color: '#00b96b',
    label: 'settings.models.add.capabilities.image_generation'
  },
  { value: MODEL_CAPABILITY.EMBEDDING, tag: 'embedding', label: 'models.type.embedding' },
  { value: MODEL_CAPABILITY.AUDIO_GENERATION, icon: Volume2, color: '#13c2c2', label: 'models.type.speech' },
  { value: MODEL_CAPABILITY.RERANK, tag: 'rerank', label: 'models.type.rerank' }
] as const satisfies readonly (MetadataTagOption & { value: ModelCapability })[]

const MODALITY_OPTIONS = [
  { value: MODALITY.TEXT, icon: Type, color: '#6495ED', label: 'models.type.text' },
  {
    value: MODALITY.IMAGE,
    icon: Image,
    color: '#00b96b',
    inputTag: 'image-recognition',
    label: 'models.type.image'
  },
  {
    value: MODALITY.AUDIO,
    icon: AudioLines,
    color: '#13c2c2',
    inputTag: 'audio-recognition',
    label: 'models.type.audio'
  },
  {
    value: MODALITY.VIDEO,
    icon: Video,
    color: '#722ed1',
    inputTag: 'video-recognition',
    label: 'models.type.video'
  },
  { value: MODALITY.VECTOR, icon: Network, color: '#FFA500', label: 'settings.models.summary.vector' }
] as const satisfies readonly (MetadataTagOption & { value: Modality; inputTag?: ModelDisplayTag })[]

const INPUT_RECOGNITION_OPTIONS: readonly { capability: ModelCapability; modality: Modality }[] = [
  { capability: MODEL_CAPABILITY.IMAGE_RECOGNITION, modality: MODALITY.IMAGE },
  { capability: MODEL_CAPABILITY.AUDIO_RECOGNITION, modality: MODALITY.AUDIO },
  { capability: MODEL_CAPABILITY.VIDEO_RECOGNITION, modality: MODALITY.VIDEO }
]

function MetadataToggle({
  option,
  selected,
  onClick
}: {
  option: MetadataTagOption
  selected: boolean
  onClick: () => void
}) {
  const { t } = useTranslation()
  const label = t(option.label)
  const props = {
    size: 12,
    inactive: !selected,
    'aria-label': label,
    'aria-pressed': selected,
    className: 'min-h-6',
    onClick
  }
  if ('tag' in option) {
    return <ModelTag {...props} tag={option.tag} showTooltip />
  }
  const Icon = option.icon
  return (
    <CustomTag
      {...props}
      color={option.color}
      tooltip={label}
      icon={<Icon aria-hidden size={12} color="currentColor" className="text-current" />}
    />
  )
}

export function ModelMetadataControls({ value, onChange }: ModelMetadataControlsProps) {
  const { t } = useTranslation()
  const inputModalities = [
    ...new Set([
      ...(value.inputModalities ?? []),
      ...INPUT_RECOGNITION_OPTIONS.filter((option) => value.capabilities.includes(option.capability)).map(
        (option) => option.modality
      )
    ])
  ]

  return (
    <div className="space-y-4">
      <div
        role="group"
        aria-label={t('settings.models.add.capabilities.label')}
        className="grid grid-cols-[6rem_minmax(0,1fr)] items-start gap-3">
        <div className={`${drawerClasses.fieldTitle} pt-0.5`}>{t('settings.models.add.capabilities.label')}</div>
        <div className="flex flex-wrap gap-1.5">
          {CAPABILITY_OPTIONS.map((option) => (
            <MetadataToggle
              key={option.value}
              option={option}
              selected={value.capabilities.includes(option.value)}
              onClick={() => onChange({ capabilities: toggleModelValue(value.capabilities, option.value) })}
            />
          ))}
        </div>
      </div>
      {(['inputModalities', 'outputModalities'] as const).map((field) => {
        const modalities = field === 'inputModalities' ? inputModalities : value.outputModalities
        const label = t(
          field === 'inputModalities'
            ? 'settings.models.add.input_modalities.label'
            : 'settings.models.add.output_modalities.label'
        )
        return (
          <div
            key={field}
            role="group"
            aria-label={label}
            className="grid grid-cols-[6rem_minmax(0,1fr)] items-start gap-3">
            <div className={`${drawerClasses.fieldTitle} pt-0.5`}>{label}</div>
            <div className="flex flex-wrap gap-1.5">
              {MODALITY_OPTIONS.filter(
                (option) =>
                  field === 'outputModalities' ||
                  option.value !== MODALITY.VECTOR ||
                  modalities?.includes(MODALITY.VECTOR)
              ).map((option) => (
                <MetadataToggle
                  key={option.value}
                  option={
                    field === 'inputModalities' && 'inputTag' in option
                      ? { label: option.label, tag: option.inputTag }
                      : option
                  }
                  selected={modalities?.includes(option.value) ?? false}
                  onClick={() =>
                    onChange({
                      [field]: toggleModelValue(modalities, option.value),
                      ...(field === 'inputModalities'
                        ? {
                            capabilities: value.capabilities.filter(
                              (capability) =>
                                !INPUT_RECOGNITION_OPTIONS.some((option) => option.capability === capability)
                            )
                          }
                        : {})
                    })
                  }
                />
              ))}
            </div>
          </div>
        )
      })}
    </div>
  )
}
