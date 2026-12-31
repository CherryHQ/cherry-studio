/**
 * Translate OpenRouter's model-list reasoning metadata into the app's
 * provider-neutral runtime form.
 *
 * Parses directly from loose OpenAI-compatible listing entries so shared
 * `OpenAIModelSchema` stays permissive for other gateways whose `reasoning`
 * or `supported_parameters` fields use non-OpenRouter shapes.
 */
import * as z from 'zod'

import {
  deriveLegacyReasoningFields,
  REASONING_EFFORT,
  REASONING_FORMAT_PROFILES,
  type ReasoningControl,
  type ReasoningEffort
} from '@cherrystudio/provider-registry'
import { projectRuntimeReasoning } from '@main/data/services/ProviderRegistryService'
import type { RuntimeReasoning } from '@shared/data/types/model'

const OPENAI_CHAT_WIRE = REASONING_FORMAT_PROFILES['openai-chat'].wire
const KNOWN_EFFORTS: ReadonlySet<string> = new Set(Object.values(REASONING_EFFORT))

/** Every effort the gateway accepts in descending order — the vocabulary of `supported_efforts: null`. */
const GATEWAY_EFFORTS: readonly ReasoningEffort[] = [
  REASONING_EFFORT.MAX,
  REASONING_EFFORT.XHIGH,
  REASONING_EFFORT.HIGH,
  REASONING_EFFORT.MEDIUM,
  REASONING_EFFORT.LOW,
  REASONING_EFFORT.MINIMAL,
  REASONING_EFFORT.NONE
]

const REASONING_EFFORT_PARAMETER_TIERS: readonly ReasoningEffort[] = [
  REASONING_EFFORT.LOW,
  REASONING_EFFORT.MEDIUM,
  REASONING_EFFORT.HIGH
]

const OpenRouterReasoningBlockSchema = z.looseObject({
  mandatory: z.boolean().nullish(),
  supported_efforts: z.array(z.string()).nullish(),
  default_effort: z.string().nullish(),
  default_enabled: z.boolean().nullish(),
  supports_max_tokens: z.boolean().nullish()
})

function extractSupportedParameters(raw: unknown): Set<string> {
  if (Array.isArray(raw)) {
    return new Set(raw.filter((item): item is string => typeof item === 'string'))
  }
  if (raw && typeof raw === 'object') {
    return new Set(Object.keys(raw))
  }
  return new Set()
}

function normalizeEfforts(values: readonly string[] | null | undefined): ReasoningEffort[] {
  if (!values?.length) return []
  return Array.from(
    new Set(values.map((value) => value.trim().toLowerCase()).filter((value) => KNOWN_EFFORTS.has(value)))
  ) as ReasoningEffort[]
}

function declaredEfforts(
  descriptor: z.infer<typeof OpenRouterReasoningBlockSchema> | undefined,
  supportedParameters: ReadonlySet<string>
): ReasoningEffort[] {
  // Explicit `null` means "no allowlist — full gateway vocabulary"; omitted means unspecified.
  if (descriptor?.supported_efforts === null) return [...GATEWAY_EFFORTS]
  const explicit = normalizeEfforts(descriptor?.supported_efforts)
  if (explicit.length > 0) return explicit
  return supportedParameters.has('reasoning_effort') ? [...REASONING_EFFORT_PARAMETER_TIERS] : []
}

export interface OpenRouterReasoningMetadata {
  isReasoning: boolean
  reasoning?: RuntimeReasoning
}

export function parseOpenRouterReasoningMetadata(raw: unknown): OpenRouterReasoningMetadata {
  if (!raw || typeof raw !== 'object') return { isReasoning: false }
  const record = raw as Record<string, unknown>
  const parsedBlock = record.reasoning ? OpenRouterReasoningBlockSchema.safeParse(record.reasoning) : undefined
  const descriptor = parsedBlock?.success ? parsedBlock.data : undefined
  const supportedParameters = extractSupportedParameters(record.supported_parameters)

  const mandatory = descriptor?.mandatory === true
  const values = declaredEfforts(descriptor, supportedParameters).filter(
    (value) => !mandatory || value !== REASONING_EFFORT.NONE
  )

  const declaredDefault = descriptor?.default_effort?.trim().toLowerCase()
  const defaultEffort =
    declaredDefault && (values as readonly string[]).includes(declaredDefault)
      ? (declaredDefault as ReasoningEffort)
      : undefined

  const controls: ReasoningControl[] = []
  if (values.length > 0) {
    controls.push({ kind: 'effort', values, ...(defaultEffort ? { default: defaultEffort } : {}) })
  }

  const hasToggleSignal =
    descriptor?.mandatory === false ||
    (!mandatory &&
      values.length === 0 &&
      (descriptor?.default_enabled !== undefined ||
        descriptor?.supports_max_tokens !== undefined ||
        supportedParameters.has('reasoning')))
  if (hasToggleSignal) {
    const defaultEnabled = descriptor?.default_enabled
    controls.push({
      kind: 'toggle',
      ...(typeof defaultEnabled === 'boolean' ? { default: defaultEnabled } : {})
    })
  }

  if (controls.length === 0) return { isReasoning: mandatory }
  return {
    isReasoning: true,
    reasoning: projectRuntimeReasoning({ controls, ...deriveLegacyReasoningFields(controls) }, OPENAI_CHAT_WIRE)
  }
}

export function openRouterReasoningFromMetadata(raw: unknown): RuntimeReasoning | undefined {
  return parseOpenRouterReasoningMetadata(raw).reasoning
}
