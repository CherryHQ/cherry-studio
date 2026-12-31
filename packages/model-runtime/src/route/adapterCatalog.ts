/**
 * Zero-SDK declarative adapter catalog.
 *
 * All built-in adapter IDs, aliases, and protocol variants are derived from this
 * single `const` table so routing never depends on instantiating or importing
 * `ai` / `@ai-sdk/*` packages.
 */

export interface AdapterCatalogEntry {
  readonly tier: 'core' | 'custom' | 'portable-cloud' | 'cloud'
  readonly aliases?: readonly string[]
  readonly variants?: readonly ('chat' | 'responses' | 'anthropic')[]
  readonly supportsImageGeneration?: boolean
}

export const BUILTIN_ADAPTER_META = {
  // Core adapters
  openai: {
    tier: 'core',
    aliases: ['openai-response'],
    variants: ['chat'],
    supportsImageGeneration: true
  },
  anthropic: {
    tier: 'core',
    aliases: ['claude'],
    supportsImageGeneration: false
  },
  azure: {
    tier: 'core',
    aliases: ['azure-openai'],
    variants: ['responses', 'anthropic'],
    supportsImageGeneration: true
  },
  google: {
    tier: 'core',
    aliases: ['google-ai', 'gemini', 'google-gemini'],
    supportsImageGeneration: true
  },
  xai: {
    tier: 'core',
    aliases: ['grok'],
    variants: ['responses'],
    supportsImageGeneration: true
  },
  deepseek: {
    tier: 'core',
    supportsImageGeneration: false
  },
  openrouter: {
    tier: 'core',
    supportsImageGeneration: true
  },
  'openai-compatible': {
    tier: 'core',
    supportsImageGeneration: true
  },
  cherryin: {
    tier: 'core',
    variants: ['chat'],
    supportsImageGeneration: true
  },

  // Portable custom adapters
  gateway: {
    tier: 'custom',
    aliases: ['ai-gateway'],
    supportsImageGeneration: true
  },
  ollama: {
    tier: 'custom',
    supportsImageGeneration: true
  },
  minimax: {
    tier: 'custom',
    aliases: ['minimax-global'],
    supportsImageGeneration: true
  },
  moonshot: {
    tier: 'custom',
    aliases: ['moonshot-global'],
    supportsImageGeneration: false
  },
  aihubmix: {
    tier: 'custom',
    supportsImageGeneration: true
  },
  newapi: {
    tier: 'custom',
    aliases: ['new-api', 'o3'],
    supportsImageGeneration: true
  },
  ppio: {
    tier: 'custom',
    supportsImageGeneration: true
  },
  dmxapi: {
    tier: 'custom',
    supportsImageGeneration: true
  },
  silicon: {
    tier: 'custom',
    supportsImageGeneration: true
  },
  zhipu: {
    tier: 'custom',
    supportsImageGeneration: true
  },
  ovms: {
    tier: 'custom',
    supportsImageGeneration: true
  },
  modelscope: {
    tier: 'custom',
    supportsImageGeneration: true
  },
  dashscope: {
    tier: 'custom',
    aliases: ['bailian'],
    supportsImageGeneration: true
  },
  qwencloud: {
    tier: 'custom',
    supportsImageGeneration: true
  },
  tokenhub: {
    tier: 'custom',
    supportsImageGeneration: true
  },

  // Portable cloud HTTP adapters
  perplexity: {
    tier: 'portable-cloud',
    supportsImageGeneration: false
  },
  mistral: {
    tier: 'portable-cloud',
    supportsImageGeneration: false
  },
  'open-responses': {
    tier: 'portable-cloud',
    supportsImageGeneration: false
  },
  huggingface: {
    tier: 'portable-cloud',
    aliases: ['hf', 'hugging-face'],
    supportsImageGeneration: true
  },
  cerebras: {
    tier: 'portable-cloud',
    supportsImageGeneration: false
  },
  groq: {
    tier: 'portable-cloud',
    supportsImageGeneration: false
  },
  togetherai: {
    tier: 'portable-cloud',
    aliases: ['together'],
    supportsImageGeneration: true
  },
  doubao: {
    tier: 'portable-cloud',
    supportsImageGeneration: true
  },
  voyage: {
    tier: 'portable-cloud',
    aliases: ['voyageai'],
    supportsImageGeneration: false
  },

  // Heavy enterprise / OAuth cloud adapters (optional providers-cloud pack)
  bedrock: {
    tier: 'cloud',
    aliases: ['aws-bedrock'],
    supportsImageGeneration: true
  },
  'google-vertex': {
    tier: 'cloud',
    aliases: ['vertexai'],
    supportsImageGeneration: true
  },
  'google-vertex-anthropic': {
    tier: 'cloud',
    aliases: ['vertexai-anthropic'],
    supportsImageGeneration: true
  },
  'google-vertex-maas': {
    tier: 'cloud',
    aliases: ['vertexai-maas'],
    supportsImageGeneration: false
  },
  'github-copilot-openai-compatible': {
    tier: 'cloud',
    aliases: ['copilot', 'github-copilot'],
    supportsImageGeneration: false
  }
} as const satisfies Record<string, AdapterCatalogEntry>

export type BuiltinBaseAdapterId = keyof typeof BUILTIN_ADAPTER_META

type AdapterVariantId<K extends BuiltinBaseAdapterId> = (typeof BUILTIN_ADAPTER_META)[K] extends {
  readonly variants: readonly (infer V extends string)[]
}
  ? `${K}-${V}`
  : never

export type BuiltinAdapterId =
  | BuiltinBaseAdapterId
  | { [K in BuiltinBaseAdapterId]: AdapterVariantId<K> }[BuiltinBaseAdapterId]

/** Maps every canonical adapter ID, alias, and variant to its canonical ID (or variant ID). */
export const BUILTIN_ADAPTER_IDS: Readonly<Record<string, BuiltinAdapterId>> = (() => {
  const map: Record<string, BuiltinAdapterId> = {}
  for (const [id, entry] of Object.entries(BUILTIN_ADAPTER_META) as Array<
    [BuiltinBaseAdapterId, AdapterCatalogEntry]
  >) {
    map[id] = id
    for (const alias of entry.aliases ?? []) {
      map[alias] = id
    }
    for (const variant of entry.variants ?? []) {
      const variantId = `${id}-${variant}` as BuiltinAdapterId
      map[variantId] = variantId
    }
  }
  return Object.freeze(map)
})()
