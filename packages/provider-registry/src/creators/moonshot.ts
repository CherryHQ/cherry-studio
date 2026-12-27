import { fixedSamplingParameterSupport } from '../providers/parameterSupports'
import type { ReasoningEffort } from '../schemas/enums'
import { openaiCompatible } from './_api'
import { type CreatorModel, defineCreator } from './types'

const K3_EFFORTS: ReasoningEffort[] = ['low', 'high', 'max']

export default defineCreator({
  id: 'moonshot',
  name: 'Moonshot AI (Kimi)',
  fetchModels: openaiCompatible('moonshot', 'MOONSHOT_API_KEY'),
  modelsDevProviders: ['moonshotai', 'moonshotai-cn'],
  families: ['kimi'],
  idPrefixes: ['kimi', 'moonshot'],
  // https://platform.kimi.com/docs/guide/kimi-k3-1-pro-quickstart
  models: [
    {
      id: 'kimi-k3',
      // Preserve the 128k Messages cap: upstream now reports a 1M output ceiling
      // that would otherwise become the default `max_tokens` on the Anthropic
      // endpoint and leave no prompt headroom (see resolveOutputReservation).
      maxOutputTokens: 131072,
      parameterSupport: {
        ...fixedSamplingParameterSupport,
        topK: { supported: false },
        presencePenalty: false,
        frequencyPenalty: false,
        maxTokens: true,
        stopSequences: true,
        systemMessage: true
      }
    },
    {
      id: 'kimi-k3-fast',
      name: 'Kimi K3 Fast',
      reasoning: { controls: [{ kind: 'effort', values: K3_EFFORTS }] }
    },
    ...[
      { id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro', input: 2, output: 10 },
      { id: 'kimi-k3.1-pro-highspeed', name: 'Kimi K3.1 Pro Highspeed', input: 4, output: 20 }
    ].map<CreatorModel>(({ id, name, input, output }) => ({
      id,
      name,
      family: 'kimi-k3.1',
      capabilities: ['reasoning', 'function-call', 'image-recognition', 'video-recognition', 'structured-output'],
      inputModalities: ['text', 'image', 'video'],
      outputModalities: ['text'],
      contextWindow: 1_048_576,
      maxOutputTokens: 1_048_576,
      parameterSupport: {
        ...fixedSamplingParameterSupport,
        topK: { supported: false },
        presencePenalty: false,
        frequencyPenalty: false,
        maxTokens: true,
        stopSequences: true,
        systemMessage: true
      },
      reasoning: { controls: [{ kind: 'effort', values: K3_EFFORTS, default: 'max' }] },
      pricing: {
        input: { currency: 'USD', perMillionTokens: input },
        output: { currency: 'USD', perMillionTokens: output },
        cacheRead: { currency: 'USD', perMillionTokens: 0.2 },
        cacheWrite: { currency: 'USD', perMillionTokens: input }
      }
    })),
    // Kimi Code subscription model: https://www.kimi.com/code/docs/en/kimi-code/models.html
    {
      id: 'k3.2-flash',
      name: 'Kimi K3.2 Flash',
      family: 'kimi-k3.2',
      capabilities: ['reasoning', 'function-call', 'image-recognition', 'video-recognition'],
      inputModalities: ['text', 'image', 'video'],
      outputModalities: ['text'],
      contextWindow: 1_048_576,
      reasoning: { controls: [{ kind: 'effort', values: K3_EFFORTS, default: 'high' }] }
    },
    // TokenHub-served K2.8 Preview (1M context, multimodal, always-on reasoning via
    // reasoning_effort low/high/max, default max). No upstream listing carries it yet,
    // so the full metadata is hand-listed here.
    {
      id: 'kimi-k2-8-preview',
      name: 'Kimi K2.8 Preview',
      family: 'kimi-k2',
      capabilities: ['reasoning', 'function-call', 'image-recognition', 'video-recognition', 'structured-output'],
      inputModalities: ['text', 'image', 'video'],
      outputModalities: ['text'],
      contextWindow: 1_048_576,
      maxOutputTokens: 131072,
      parameterSupport: {
        ...fixedSamplingParameterSupport,
        topK: { supported: false },
        presencePenalty: false,
        frequencyPenalty: false,
        maxTokens: true,
        stopSequences: true,
        systemMessage: true
      },
      reasoning: { controls: [{ kind: 'effort', values: ['low', 'high', 'max'], default: 'max' }] }
    },
    // K2.7 Code Highspeed stays budget-only: upstream briefly reported an effort
    // vocabulary (none/low/medium/high) that would expose an Off selection the
    // Moonshot Chat Completions endpoint rejects (K2.7-code accepts only
    // thinking.type 'enabled'). Pinning budget-only preserves the existing
    // Moonshot contract; any TokenHub-specific vocabulary belongs on the
    // TokenHub offer, not the shared row.
    {
      id: 'kimi-k2-7-code-highspeed',
      name: 'Kimi K2.7 Code HighSpeed',
      family: 'kimi-code',
      capabilities: [
        'function-call',
        'reasoning',
        'image-recognition',
        'video-recognition',
        'structured-output',
        'file-input'
      ],
      inputModalities: ['text', 'image', 'video'],
      outputModalities: ['text'],
      contextWindow: 262144,
      maxOutputTokens: 262144,
      openWeights: true,
      reasoning: { controls: [{ kind: 'budget', min: 0, max: 30720 }] }
    }
  ],
  reasoningFamilies: [
    { pattern: '^k3[.-]2-flash$', effort: K3_EFFORTS, toggle: false },
    { pattern: '^kimi-k3[.-]1-pro(?:-highspeed)?$', effort: K3_EFFORTS, toggle: false },
    // K2.7-code only accepts thinking type 'enabled' (platform.kimi.com
    // claude-code guide: requests without it are rejected) — always-on, the
    // explicit `toggle: false` stops the generic toggle below.
    { pattern: '^kimi-k2[.-]7-code', toggle: false },
    // K2.8 Preview reasons K3-style: reasoning_effort low/high/max, always-on —
    // it must not inherit the K2 thinking toggle + thinking-budget knobs below.
    { pattern: '^kimi-k2[.-]8-preview$', effort: ['low', 'high', 'max'] },
    // K3 supports low/high/max thinking effort and can disable thinking; K3 Fast
    // exposes the same effort vocabulary but is always-on.
    { pattern: '^kimi-k3$', effort: ['low', 'high', 'max'], toggle: true },
    { pattern: '^kimi-k3-fast$', effort: K3_EFFORTS },
    // Kimi K2.5+ exposes the thinking toggle; kimi-k2-thinking is always-on.
    { pattern: '^kimi-k2[.-][5-9]\\d*', toggle: true },
    // The thinking budget is a K2.x-era knob — K3 controls depth via
    // `reasoning_effort` only (platform.kimi.com thinking-effort guide), and so
    // does the K2.8 Preview (excluded here so it keeps effort-only controls).
    { pattern: 'kimi-k2[.-][5-9]\\d*(?!-preview)', budget: { min: 0, max: 30720 }, template: true },
    // Membership profiles (no knobs): reasoning SKUs beyond the knob rules above.
    { pattern: '^kimi-k2-thinking(?:-turbo)?$|^kimi-k(?:2[.-][5-9]\\d*|[3-9]\\d*(?:[.-]\\d+)?)(?:-[\\w-]+)?$' }
  ]
})
