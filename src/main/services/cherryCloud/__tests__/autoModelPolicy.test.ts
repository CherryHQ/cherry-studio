import { describe, expect, it } from 'vitest'

import { parseAutoModelPolicy } from '../autoModelPolicy'

const candidate = (modelId: string) => ({
  model_id: modelId,
  display_name: modelId,
  endpoint_type: 'openai-chat-completions',
  context_window: 32_000,
  max_output_tokens: 2_048
})

const policy = (profiles: Record<string, unknown>, defaultProfile = 'chat') => ({
  schema_version: 1,
  enabled: true,
  scope: 'global',
  revision: 2,
  policy_hash: '8a92145fd90cdf0a',
  refresh_interval_seconds: 300,
  router_mode: 'policy',
  auto_model: { display_name: 'Auto', context_window: 32_000, max_output_tokens: 2_048 },
  default_profile: defaultProfile,
  session_stickiness: { mode: 'none' },
  fallback: { max_attempts: 3, retry_on_errors: [] },
  profiles
})

describe('parseAutoModelPolicy', () => {
  // Protocol: when the configured default profile is pruned empty, fall back to chat, agent, translate, quick.
  it('routes the default to the first profile that still has candidates', () => {
    const parsed = parseAutoModelPolicy(
      policy(
        {
          chat: { candidates: [], fallback_model_ids: [] },
          agent: { candidates: [candidate('agent-model')], fallback_model_ids: [] },
          classifier: { candidates: [candidate('later-model')], fallback_model_ids: [] }
        },
        'chat'
      )
    )

    expect(parsed.policy?.defaultProfile).toBe('agent')
    expect(Object.keys(parsed.policy?.profiles ?? {})).toEqual(['chat', 'agent'])
  })

  it('offers no Auto when no profile this client can route has a candidate', () => {
    const parsed = parseAutoModelPolicy(
      policy({ classifier: { candidates: [candidate('later-model')], fallback_model_ids: [] } })
    )

    expect(parsed).toEqual({ policy: null, refreshMs: 300_000 })
  })
})
