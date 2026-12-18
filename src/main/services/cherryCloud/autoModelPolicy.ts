import type { infer as Infer } from 'zod'

import {
  type CherryCloudAutoPolicy,
  type CherryCloudAutoProfile,
  cherryCloudAutoProfileSchema,
  cherryCloudModelFeatureSchema
} from '@shared/ipc/schemas/cherryCloud'

import { autoModelPolicyEnvelopeSchema, autoModelPolicySchema } from './contracts'

export const AUTO_MODEL_POLICY_PATH = '/v1/auto-model/policy'
export const DEFAULT_AUTO_POLICY_REFRESH_MS = 300_000

const SUPPORTED_SCHEMA_VERSION = 1
const SUPPORTED_ROUTER_MODE = 'policy'
const PROFILE_ORDER = cherryCloudAutoProfileSchema.options

export interface ParsedAutoModelPolicy {
  /** Null when Auto is off, or uses a schema version or router mode this client does not support. */
  policy: CherryCloudAutoPolicy | null
  refreshMs: number
}

type WirePolicy = Infer<typeof autoModelPolicySchema>

function isProfile(value: string): value is CherryCloudAutoProfile {
  return (PROFILE_ORDER as readonly string[]).includes(value)
}

function normalizeProfiles(profiles: WirePolicy['profiles']): CherryCloudAutoPolicy['profiles'] {
  const result: CherryCloudAutoPolicy['profiles'] = {}
  for (const [name, profile] of Object.entries(profiles)) {
    // Later protocol versions may add profiles; this client has no turn kind to route to them.
    if (!isProfile(name)) continue
    result[name] = {
      candidates: profile.candidates.map((candidate) => ({
        modelId: candidate.model_id,
        displayName: candidate.display_name,
        endpointType: candidate.endpoint_type,
        health: candidate.health === 'degraded' ? 'degraded' : 'healthy',
        isFree: candidate.is_free ?? false,
        capabilities: candidate.capabilities ?? [],
        contextWindow: candidate.context_window,
        maxOutputTokens: candidate.max_output_tokens,
        minContextTokens: candidate.min_context_tokens ?? null,
        maxContextTokens: candidate.max_context_tokens ?? null,
        requiredCapabilities: candidate.required_capabilities ?? [],
        whenReasoning: candidate.when_reasoning || null
      })),
      fallbackModelIds: profile.fallback_model_ids ?? []
    }
  }
  return result
}

/** The server already falls back to the first non-empty profile; this guards a default this client cannot route. */
function resolveDefaultProfile(
  requested: string | null | undefined,
  profiles: CherryCloudAutoPolicy['profiles']
): CherryCloudAutoProfile | null {
  if (requested && isProfile(requested) && profiles[requested]?.candidates.length) return requested
  return PROFILE_ORDER.find((profile) => profiles[profile]?.candidates.length) ?? null
}

/** Reads a policy response body; throws only when the body is not a policy at all. */
export function parseAutoModelPolicy(body: unknown): ParsedAutoModelPolicy {
  const envelope = autoModelPolicyEnvelopeSchema.parse(body)
  const refreshMs = (envelope.refresh_interval_seconds ?? DEFAULT_AUTO_POLICY_REFRESH_MS / 1_000) * 1_000
  if (
    envelope.schema_version !== SUPPORTED_SCHEMA_VERSION ||
    envelope.router_mode !== SUPPORTED_ROUTER_MODE ||
    envelope.enabled !== true
  ) {
    return { policy: null, refreshMs }
  }
  const wire = autoModelPolicySchema.parse(body)
  const profiles = normalizeProfiles(wire.profiles)
  const defaultProfile = resolveDefaultProfile(wire.default_profile, profiles)
  if (!defaultProfile) return { policy: null, refreshMs }
  const { auto_model: autoModel } = wire
  return {
    refreshMs,
    policy: {
      version: [wire.scope, wire.plan_id ?? '', wire.revision].join('/'),
      policyHash: wire.policy_hash,
      autoModel: {
        displayName: autoModel.display_name,
        description: autoModel.description ?? null,
        isDefault: autoModel.is_default ?? false,
        isFree: autoModel.is_free ?? false,
        capabilities: autoModel.capabilities ?? [],
        contextWindow: autoModel.context_window,
        maxOutputTokens: autoModel.max_output_tokens,
        availableFeatures: (autoModel.available_features ?? []).flatMap((feature) => {
          const parsed = cherryCloudModelFeatureSchema.safeParse(feature)
          return parsed.success ? [parsed.data] : []
        })
      },
      defaultProfile,
      stickiness: {
        mode: wire.session_stickiness.mode,
        resetOnRevisionChange: wire.session_stickiness.reset_on_policy_revision_change ?? false
      },
      fallback: {
        maxAttempts: wire.fallback.max_attempts,
        retryOnErrors: wire.fallback.retry_on_errors ?? []
      },
      profiles
    }
  }
}

/** Policies are equal when they describe the same record and content; `policy_hash` changes with any content. */
export function sameAutoPolicy(a: CherryCloudAutoPolicy | null, b: CherryCloudAutoPolicy | null): boolean {
  return a === b || (a !== null && b !== null && a.version === b.version && a.policyHash === b.policyHash)
}

/** The `Retry-After` delay of a refused read, in seconds or an HTTP date. */
export function retryAfterMs(response: Response): number {
  const header = response.headers.get('Retry-After')
  if (!header) return 0
  const seconds = Number(header)
  const ms = Number.isFinite(seconds) ? seconds * 1_000 : Date.parse(header) - Date.now()
  return Number.isFinite(ms) ? Math.max(ms, 0) : 0
}
