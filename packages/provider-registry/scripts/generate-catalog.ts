#!/usr/bin/env tsx
/**
 * Generate `data/models.json` + `data/provider-models.json` from the hand-maintained registries
 * (`src/creators/` + `src/providers/`), enriched with models.dev / OpenRouter metadata. Both JSON files are
 * PURE ARTIFACTS — never hand-edit them.
 *
 *   MODELSDEV_CACHE=/tmp/md.json OPENROUTER_CACHE=/tmp/or.json \
 *     OPENROUTER_IMAGE_CACHE=/tmp/or-images.json \
 *     tsx scripts/generate-catalog.ts            # dry run (prints summary)
 *     tsx scripts/generate-catalog.ts --write    # write both JSON files
 *     tsx scripts/generate-catalog.ts --report   # also dump /tmp/gen-*.txt review files
 *     tsx scripts/generate-catalog.ts --write --model gemini-4-argon # refresh one canonical model
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import type { ZodType } from 'zod'

import { CREATORS } from '../src/creators'
import {
  matchReasoningControls,
  matchReasoningTogglePolicy,
  matchTokenLimits,
  matchWireDialect
} from '../src/patterns/reasoning-families'
import { matchReasoningMembership } from '../src/patterns/reasoning-membership'
import { PROVIDERS } from '../src/providers'
import type { ProviderEntry } from '../src/providers/types'
import { ProviderModelIndex } from '../src/registry-index'
import { SERVER_TOOL, type ServerTool } from '../src/schemas/enums'
import type { ModelConfig, ReasoningFamilyRule } from '../src/schemas/model'
import { ReasoningFamilyRuleSchema } from '../src/schemas/model'
import type { ProviderModelOverride } from '../src/schemas/provider-models'
import { stripHostReprefix } from '../src/utils/normalize'
import { deriveLegacyReasoningFields } from '../src/utils/reasoningControls'
import { getServiceTierCatalogErrors } from '../src/utils/serviceTierCatalog'
import { canonOf, deriveOverrideModelId, isModelsDevRoutingAlias, prefixHit } from './canonicalize'
import { sortKeys, stampAndSerialize } from './catalogSerialization.mjs'
import { scopeModelRefresh } from './scopeModelRefresh'
import {
  type CherryMeta,
  finalizeMeta,
  mergeMeta,
  mergeOpenRouterReasoningContracts,
  type ModelsDevApi,
  ModelsDevApiSchema,
  type OpenRouterApi,
  OpenRouterApiSchema,
  parseMdEntry,
  parseOpenRouterReasoning,
  parseOrEntry,
  parseOrCacheWrite,
  parseOrImageGeneration,
  readModelsDevSdk
} from './upstream'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const MODELS_PATH = process.env.MODELS_OUT || path.join(__dirname, '../data/models.json')
const PROVIDERS_PATH = path.join(__dirname, '../data/providers.json')
const PROVIDER_MODELS_PATH = path.join(__dirname, '../data/provider-models.json')
const REASONING_FAMILIES_GEN_PATH = path.join(__dirname, '../src/patterns/reasoning-families.gen.ts')
const SERVER_TOOL_MODELS_GEN_PATH = path.join(__dirname, '../src/patterns/server-tool-models.gen.ts')
const SERVER_TOOL_CONSTRAINTS_GEN_PATH = path.join(__dirname, '../src/patterns/server-tool-constraints.gen.ts')
const { values: args } = parseArgs({
  options: {
    write: { type: 'boolean' },
    report: { type: 'boolean' },
    model: { type: 'string', multiple: true },
    provider: { type: 'string' },
    'providers-only': { type: 'boolean' }
  }
})
const WRITE = args.write
const REPORT = args.report
// Each artifact's `version` is a hash of its own (version-less, key-sorted) content: equal content ⇒
// equal version, ANY content change ⇒ new version. Seeders (`PresetProviderSeeder` via `SeedRunner`)
// skip when the journal version matches, so a date stamp would let a same-day regeneration change
// content without changing version — and the seed would silently never run. Upstream (models.dev/
// OpenRouter) is read live by default; set MODELSDEV_CACHE / OPENROUTER_CACHE /
// OPENROUTER_IMAGE_CACHE to cache it during dev.
/**
 * Collect + validate every creator-declared reasoning family rule, in
 * CREATORS × declaration order (order IS the match priority — never sort).
 * Fails generation on an invalid rule (uncompilable pattern / no knobs).
 */
function collectReasoningFamilies(): ReasoningFamilyRule[] {
  const rules: ReasoningFamilyRule[] = []
  for (const creator of CREATORS) {
    for (const rule of creator.reasoningFamilies ?? []) {
      const parsed = ReasoningFamilyRuleSchema.safeParse(rule)
      if (!parsed.success) {
        throw new Error(`invalid reasoningFamilies rule in creator '${creator.id}': ${parsed.error.message}`)
      }
      rules.push(parsed.data)
    }
  }
  return rules
}

/** The reasoning-families runtime artifact: creator data compiled to a TS module. */
function buildReasoningFamiliesGen(): string {
  const lines = [
    '/**',
    ' * GENERATED FILE — DO NOT EDIT.',
    ' *',
    ' * Compiled from `Creator.reasoningFamilies` declarations (creators/*.ts)',
    ' * by scripts/generate-catalog.ts — edit the creator and run `pnpm generate`.',
    ' * Array order is match priority (CREATORS order × declaration order).',
    ' */',
    "import type { ReasoningFamilyRule } from '../schemas/model'",
    '',
    'export const REASONING_FAMILY_RULES: readonly ReasoningFamilyRule[] = ['
  ]
  for (const creator of CREATORS) {
    const rules = creator.reasoningFamilies ?? []
    if (rules.length === 0) continue
    lines.push(`  // ${creator.id}`)
    for (const rule of rules) lines.push(`  ${JSON.stringify(rule)},`)
  }
  lines.push(']', '')
  return lines.join('\n')
}

/**
 * Compile provider-owned server-tool selectors into per-declaration catalog model id sets.
 * Exact ids keep runtime availability deterministic and prevent a broad family
 * prefix from leaking onto newly discovered image/TTS/transcription siblings.
 * A provider may declare the same tool several times to split the serving scope
 * (model line × endpoint); each declaration compiles to its own entry so runtime
 * eligibility stays declaration-scoped.
 */
function collectProviderServerToolModels(
  models: Map<string, any>
): Record<string, Partial<Record<ServerTool, Array<{ ids: string[]; endpointTypes?: string[] }>>>> {
  const result: Record<string, Partial<Record<ServerTool, Array<{ ids: string[]; endpointTypes?: string[] }>>>> = {}
  for (const provider of PROVIDERS) {
    const providerModels = new Map(models)
    for (const override of provider.overrides ?? []) {
      if (!override.modelId || !override.name) continue
      const id = canonOf(override.modelId)
      if (!providerModels.has(id)) {
        providerModels.set(id, {
          ...override,
          id,
          capabilities: override.capabilities?.force ?? override.capabilities?.add
        })
      }
    }
    const tools: Partial<Record<ServerTool, Array<{ ids: string[]; endpointTypes?: string[] }>>> = {}
    for (const config of provider.serverTools ?? []) {
      if (config.modelScope !== 'model-dependent') continue
      if (!config.modelIdPrefixes?.length && !config.modelIds?.length) {
        throw new Error(`provider '${provider.id}' has model-dependent ${config.id} without model selectors`)
      }

      const exactModelIds = new Set(config.modelIds ?? [])
      const explicitImageIds = new Set(config.imageModelIds ?? [])
      const ids: string[] = []
      for (const model of providerModels.values()) {
        if (
          !exactModelIds.has(model.id) &&
          !(config.modelIdPrefixes ?? []).some((prefix) => prefixHit(model.id, prefix))
        ) {
          continue
        }

        const inputModalities = model.inputModalities ?? ['text']
        const outputModalities = model.outputModalities ?? ['text']
        if (!inputModalities.includes('text') || !outputModalities.includes('text')) continue
        if (
          config.id === SERVER_TOOL.WEB_SEARCH &&
          model.capabilities?.includes('image-generation') &&
          !explicitImageIds.has(model.id)
        ) {
          continue
        }
        ids.push(model.id)
      }
      if (ids.length > 0) {
        const entry = {
          ids: ids.sort(),
          ...(config.endpointTypes?.length ? { endpointTypes: [...config.endpointTypes] } : {})
        }
        ;(tools[config.id] ??= []).push(entry)
      }
    }
    if (Object.keys(tools).length > 0) result[provider.id] = tools
  }
  return result
}

/** Runtime artifact for provider-specific model-dependent server-tool eligibility. */
function buildServerToolModelsGen(models: Map<string, any>): string {
  const modelIds = collectProviderServerToolModels(models)
  return [
    '/**',
    ' * GENERATED FILE — DO NOT EDIT.',
    ' *',
    ' * Compiled from provider-owned server-tool model selectors',
    ' * by scripts/generate-catalog.ts — edit the provider and run `pnpm generate`.',
    ' */',
    "import type { EndpointType, ServerTool } from '../schemas/enums'",
    '',
    'export interface ServerToolModelDeclaration {',
    '  ids: readonly string[]',
    '  /** Endpoint protocols this declaration serves; absent ⇒ every configured endpoint. */',
    '  endpointTypes?: readonly EndpointType[]',
    '}',
    '',
    'export const PROVIDER_SERVER_TOOL_MODEL_IDS: Readonly<',
    '  Record<string, Partial<Record<ServerTool, readonly ServerToolModelDeclaration[]>>>',
    '> =',
    `  ${JSON.stringify(Object.fromEntries(Object.entries(modelIds).sort(([a], [b]) => a.localeCompare(b))), null, 2)}`,
    ''
  ].join('\n')
}

/**
 * Compile creator server-tool constraint declarations into exact catalog ids.
 * Mixing is prefix-based (like `collectServerToolModels`); effort constraints
 * are generation-only regex over the owning creator's ids, mirroring the
 * reasoning effort-vocabulary declarations.
 */
function collectServerToolConstraints(models: Map<string, any>): {
  functionMixingIds: string[]
  webSearchUnsupportedEfforts: Record<string, string[]>
} {
  const functionMixingIds: string[] = []
  const webSearchUnsupportedEfforts: Record<string, string[]> = {}
  for (const model of models.values()) {
    const creator = creatorById.get(model.ownedBy)
    if (!creator) continue
    if ((creator.serverToolFunctionMixing ?? []).some((prefix) => prefixHit(model.id, prefix))) {
      functionMixingIds.push(model.id)
    }
    for (const rule of creator.webSearchUnsupportedEfforts ?? []) {
      if (new RegExp(rule.pattern).test(model.id)) {
        webSearchUnsupportedEfforts[model.id] = [
          ...new Set([...(webSearchUnsupportedEfforts[model.id] ?? []), ...rule.efforts])
        ].sort()
      }
    }
  }
  return { functionMixingIds: functionMixingIds.sort(), webSearchUnsupportedEfforts }
}

/** Runtime artifact for per-model server-tool constraints. */
function buildServerToolConstraintsGen(models: Map<string, any>): string {
  const { functionMixingIds, webSearchUnsupportedEfforts } = collectServerToolConstraints(models)
  return [
    '/**',
    ' * GENERATED FILE — DO NOT EDIT.',
    ' *',
    ' * Compiled from `Creator.serverToolFunctionMixing` and `Creator.webSearchUnsupportedEfforts`',
    ' * declarations by scripts/generate-catalog.ts — edit the creator and run `pnpm generate`.',
    ' */',
    '',
    '/** Models whose provider-native tools coexist with function declarations in one request. */',
    'export const SERVER_TOOL_FUNCTION_MIXING_MODEL_IDS: readonly string[] =',
    `  ${JSON.stringify(functionMixingIds, null, 2)}`,
    '',
    '/** Reasoning efforts the provider-native web-search tool rejects, by model id. */',
    'export const WEB_SEARCH_UNSUPPORTED_EFFORTS: Readonly<Record<string, readonly string[]>> =',
    `  ${JSON.stringify(sortKeys(webSearchUnsupportedEfforts), null, 2)}`,
    ''
  ].join('\n')
}

// Canonicalization (`canonOf`) + prefix matching (`prefixHit`) live in `./canonicalize` so they can be
// unit-tested / reused without running this script's generation IIFE.

// A host listing (e.g. amazon-bedrock) re-lists OTHER creators' models as `[region.]vendor.model` arns.
// Almost all canonicalize fine — stripping the vendor leaves an id the creator's own idPrefix reclaims
// (`meta.llama4-scout` → `llama4-scout` → meta, `writer.palmyra-x4` → `palmyra-x4` → writer). The
// exception is a vendor whose bedrock ids are BARE (`deepseek.r1` → `r1`): the strip orphans them, so the
// host (amazon) wrongly claims them and they fold over the real `deepseek-r1`. Skip ONLY those — the
// creator supplies them via its own listing / OpenRouter instead.
const creatorById = new Map(CREATORS.map((l) => [l.id, l]))
const crossVendorHost = (id: string, ownerCreatorId: string | undefined) => {
  const vendor = id.match(/^(?:[a-z]+\.)*([a-z]+)\./)?.[1]
  const creator = vendor && vendor !== ownerCreatorId ? creatorById.get(vendor) : undefined
  return !!creator && !(creator.idPrefixes ?? []).some((p) => prefixHit(canonOf(id), p))
}

/** Load an upstream source (cache file or live URL) and validate its top-level shape with zod. */
async function load<T>(env: string, url: string, schema: ZodType<T>): Promise<T> {
  const cache = process.env[env]
  let raw: unknown
  if (cache) {
    raw = JSON.parse(fs.readFileSync(cache, 'utf8'))
  } else {
    const res = await fetch(url)
    if (!res.ok) throw new Error(`${url} -> ${res.status}`)
    raw = await res.json()
  }
  return schema.parse(raw)
}

// ── canonical metadata index: canonId → metadata UNIONED across every source ──
type IndexEntry = { meta: CherryMeta; providers: Set<string> }
type Index = Map<string, IndexEntry>

/**
 * Build the metadata index. models.dev is read ONLY for the creator providers a creator forward-declares
 * (clean listings); hosts/gateways are ignored — indiscriminate ingestion injected host-prefixed dup
 * ids. Open-weights breadth comes from OpenRouter (clean org/model ids), always read. Metadata is
 * unioned across sources (so one host under-reporting can't hide a capability another reports).
 */
function buildIndex(md: ModelsDevApi, or: OpenRouterApi): Index {
  const index: Index = new Map()
  const consider = (id: string, mapped: CherryMeta | null, provider: string) => {
    if (!mapped) return
    const k = canonOf(id)
    if (!k) return
    const e = index.get(k) ?? { meta: {}, providers: new Set<string>() }
    e.providers.add(provider)
    e.meta = mergeMeta(e.meta, mapped)
    index.set(k, e)
  }
  const ownerOf = new Map<string, string>()
  for (const l of CREATORS) for (const p of l.modelsDevProviders ?? []) ownerOf.set(p, l.id)
  for (const [p, v] of Object.entries(md)) {
    if (!ownerOf.has(p)) continue
    for (const [id, m] of Object.entries(v.models ?? {})) {
      if (isModelsDevRoutingAlias(p, id)) continue
      if (crossVendorHost(id, ownerOf.get(p))) continue
      consider(id, parseMdEntry(m), p)
    }
  }
  const openRouter = PROVIDERS.find((provider) => provider.id === 'openrouter')
  const openRouterStandalones = new Set(
    [
      ...(openRouter?.standaloneModelIds ?? []),
      ...(openRouter?.modelTemplates?.flatMap((template) => (template.name ? [template.modelId] : [])) ?? [])
    ].map(canonOf)
  )
  for (const m of or.data ?? []) {
    // Provider-declared standalone routes are not creator models.
    if (openRouterStandalones.has(canonOf(m.id))) continue
    consider(m.id, parseOrEntry(m), 'openrouter')
  }

  // Fold host/org re-prefixes WITHOUT a hand-list (stripHostReprefix uses the index as the oracle):
  // databricks-gemini-3-flash → gemini-3-flash, cerebras-llama-4-scout → llama-4-scout, etc. Brands like
  // minimax-m3/deepseek-chat stay (their stem isn't a real id). The dup's metadata merges into the real model.
  for (const canonId of [...index.keys()]) {
    const e = index.get(canonId)
    if (!e) continue
    const target = stripHostReprefix(canonId, (id) => id !== canonId && index.has(id))
    if (target === canonId) continue
    const t = index.get(target)!
    t.meta = mergeMeta(t.meta, e.meta)
    for (const p of e.providers) t.providers.add(p)
    index.delete(canonId)
  }
  return index
}

/** Assign each canonical id to its creator (→ `ownedBy`), most-explicit signal first. */
async function assignCreators(index: Index, md: ModelsDevApi): Promise<Map<string, string>> {
  // each creator's models.dev provider listing (the weakest, provider-listing pass)
  const creatorProviderIds = new Map<string, Set<string>>()
  for (const creator of CREATORS) {
    if (!creator.modelsDevProviders) continue
    const ids = new Set<string>()
    for (const p of creator.modelsDevProviders)
      for (const id of Object.keys(md[p]?.models ?? {}))
        if (!isModelsDevRoutingAlias(p, id) && !crossVendorHost(id, creator.id)) ids.add(canonOf(id))
    creatorProviderIds.set(creator.id, ids)
  }
  // each creator's own API list (most native; keyless → empty, falls back to the passes below)
  const creatorFetched = new Map<string, Set<string>>()
  for (const creator of CREATORS) {
    if (!creator.fetchModels) continue
    try {
      const fetched = await creator.fetchModels()
      creatorFetched.set(creator.id, new Set(fetched.map((f) => canonOf(f.id))))
      console.log(`  ${creator.id}: fetched ${fetched.length} from its own API`)
    } catch (e) {
      console.log(`  ${creator.id}: fetchModels → models.dev fallback (${(e as Error).message})`)
    }
  }

  const claimed = new Map<string, string>()
  const claim = (id: string, labId: string) => {
    if (!claimed.has(id)) claimed.set(id, labId)
  }
  // pass 1 — EXPLICIT identity (the id names the creator): fetchModels, manual, idPrefix.
  // `deepseek-r1-distill-qwen` → deepseek (id) beats alibaba (family `qwen` = base arch).
  for (const creator of CREATORS) {
    for (const id of creatorFetched.get(creator.id) ?? []) claim(id, creator.id)
    for (const lm of creator.models ?? []) claim(canonOf(lm.id), creator.id)
  }
  for (const canonId of index.keys()) {
    const mostSpecific = CREATORS.flatMap((creator) =>
      (creator.idPrefixes ?? []).filter((prefix) => prefixHit(canonId, prefix)).map((prefix) => ({ creator, prefix }))
    ).sort((a, b) => b.prefix.length - a.prefix.length)[0]
    if (mostSpecific) claim(canonId, mostSpecific.creator.id)
  }
  // pass 2 — FAMILY (base architecture, weaker than an explicit id).
  for (const creator of CREATORS) {
    if (!creator.families) continue
    for (const [canonId, e] of index) {
      const fam = e.meta.family
      if (fam && creator.families.some((f) => fam === f || fam.startsWith(f))) claim(canonId, creator.id)
    }
  }
  // pass 3 — PROVIDER LISTING (leftovers; `deepseek-v4-flash` hosted by DashScope is already deepseek's).
  // `creatorProviderIds` is built from the RAW models.dev listing, so it still contains ids that `buildIndex`
  // folded away as host re-prefix duplicates (DashScope's `Moonshot-Kimi-K2-Instruct` → `kimi-k2-instruct`).
  // Gate on the post-fold index so a host can't resurrect a folded duplicate under its own ownership.
  for (const creator of CREATORS)
    for (const id of creatorProviderIds.get(creator.id) ?? []) if (index.has(id)) claim(id, creator.id)
  return claimed
}

/** Build the models.json rows from the claims: enrich from the index, apply manual creator models, tag kind. */
function buildModels(index: Index, claimed: Map<string, string>): Map<string, any> {
  const models = new Map<string, any>()
  for (const [canonId, labId] of claimed) {
    const meta = index.has(canonId) ? finalizeMeta(index.get(canonId)!.meta) : {}
    models.set(canonId, { id: canonId, name: meta.name || canonId, ownedBy: labId, ...meta, metadata: {} })
  }
  // Only creator-backed controls are usable by ID-only reasoning inference.
  const familyRules = collectReasoningFamilies()
  for (const model of models.values()) {
    if (
      model.reasoning &&
      !matchReasoningMembership(model.id, familyRules) &&
      !/^gpt-5-\d+-chat-latest$/.test(model.id)
    ) {
      delete model.reasoning
    }
  }
  // manual creator models (add + override) — always win
  for (const creator of CREATORS) {
    for (const lm of creator.models ?? []) {
      const id = canonOf(lm.id)
      const existing = models.get(id) ?? { id, ownedBy: creator.id, metadata: {} }
      models.set(id, { ...existing, ...lm, id, ownedBy: creator.id, metadata: existing.metadata ?? {} })
    }
  }
  // Creator profile regexes are the membership authority. Upstream sometimes
  // labels non-reasoning siblings (for example Qwen coder SKUs) as adjustable;
  // strip those rows when they do not match their creator's profile rules.
  const reasoningRulesByCreator = new Map(CREATORS.map((creator) => [creator.id, creator.reasoningFamilies ?? []]))
  for (const m of models.values()) {
    if (!(m.capabilities ?? []).includes('reasoning')) continue
    const creatorRules = reasoningRulesByCreator.get(m.ownedBy) ?? []
    const belongsToReasoningProfile = matchReasoningMembership(m.id, creatorRules)
    const rejectedByCreatorPattern = matchReasoningTogglePolicy(m.id, creatorRules) === false
    if (belongsToReasoningProfile || !rejectedByCreatorPattern) continue
    delete m.reasoning
    m.capabilities = (m.capabilities ?? []).filter((capability: string) => capability !== 'reasoning')
  }
  // Family fill — reasoning-capable models with NO reasoning block at all
  // (models.dev has no reasoning_options for them) get their controls from
  // the creator-declared family rules. Ingest-time only: the knowledge ships
  // as data, never as a runtime capability source (#16598).
  for (const m of models.values()) {
    if (m.reasoning || !(m.capabilities ?? []).includes('reasoning') || !matchReasoningMembership(m.id, familyRules))
      continue
    const controls = matchReasoningControls(m.id, familyRules)
    if (controls) m.reasoning = { controls }
  }
  // Completion passes — models.dev frequently reports only the on/off toggle
  // for models whose family has richer knobs (glm's budget, claude-5.x's
  // effort tiers, the -latest aliases). A missing knob makes the request path
  // inert or budget-less, so merge the family-rule knowledge in when the
  // declaration lacks that control KIND (declared kinds always win).
  for (const m of models.values()) {
    const controls = m.reasoning?.controls
    if (!controls?.length) continue
    if (matchReasoningTogglePolicy(m.id, familyRules) === false) {
      for (let index = controls.length - 1; index >= 0; index -= 1) {
        if (controls[index].kind === 'toggle') controls.splice(index, 1)
      }
    }
    if (!controls.some((c: { kind: string }) => c.kind === 'budget')) {
      const limits = matchTokenLimits(m.id, familyRules)
      if (limits) controls.push({ kind: 'budget', min: limits.min, max: limits.max })
    }
    if (!controls.some((c: { kind: string }) => c.kind === 'effort')) {
      const inferred = matchReasoningControls(m.id, familyRules)?.find((c) => c.kind === 'effort')
      if (inferred) controls.unshift(inferred)
    }
  }
  // Reasoning normalization — `controls` is the source of truth: whenever a
  // model declares it (upstream ingest, creator hand-list, or heuristic fill),
  // the legacy pair (supportedEfforts / thinkingTokenLimits) + defaultEffort
  // are re-derived so the shipped JSON can never drift (locked by the catalog
  // invariant test).
  for (const m of models.values()) {
    const controls = m.reasoning?.controls
    if (!controls?.length) continue
    const wireDialect = matchWireDialect(m.id, familyRules)
    m.reasoning = { controls, ...deriveLegacyReasoningFields(controls), ...(wireDialect ? { wireDialect } : {}) }
  }
  // Tag embedding/rerank — models.dev mislabels these as text. `rerank` in the id wins; else `embed` in
  // the id, or the owning creator's declared `kind` (bge/voyage/jina/… whose ids don't say so). Embedders output `vector`.
  const creatorKind = new Map(CREATORS.map((l) => [l.id, l.kind]))
  for (const m of models.values()) {
    const kind = /rerank/i.test(m.id) ? 'rerank' : /embed/i.test(m.id) ? 'embedding' : creatorKind.get(m.ownedBy)
    if (kind !== 'embedding' && kind !== 'rerank') continue
    m.capabilities = [...new Set([...(m.capabilities ?? []), kind])]
    if (kind === 'embedding') m.outputModalities = ['vector']
    if (!m.inputModalities?.length) m.inputModalities = ['text']
  }
  // Server-tool eligibility is compiled separately from provider declarations.
  // Remove any stale/upstream web-search capability so it cannot become a
  // second runtime source of truth beside that eligibility table.
  for (const m of models.values()) {
    m.capabilities = (m.capabilities ?? []).filter((capability: string) => capability !== 'web-search')
  }
  return models
}

/**
 * Build providers.json from PROVIDERS: the connection config only (generation-only `modelsDevProvider` /
 * `fetchModels` / `overrides` / `modelTemplates` are dropped), with `description` templated as `"{name} - AI model provider"`.
 * Array order follows PROVIDERS; `sortKeys` orders each provider's keys.
 */
function buildProviders(): ProviderEntry[] {
  return PROVIDERS.map(
    // oxlint-disable-next-line no-unused-vars
    ({ modelsDevProvider, modelsDevEndpoint, fetchModels, standaloneModelIds, overrides, modelTemplates, ...conn }) => {
      const serverTools = conn.serverTools?.map((tool) => {
        const config = { ...tool }
        delete config.modelIdPrefixes
        delete config.modelIds
        delete config.imageModelIds
        return config
      })
      return {
        ...conn,
        ...(serverTools ? { serverTools } : {}),
        description: `${conn.name} - AI model provider`
      }
    }
  )
}

/**
 * Build provider-models.json from authored declarations and the served catalog.
 * Each provider contributes its manual `overrides` (curated pricing /
 * apiModelId maps / imageGeneration — what the runtime can't derive) plus, if it declares a
 * `modelsDevProvider`, one row per served model carrying that listing's PRICING. `modelId` resolves to a
 * base row or is standalone with a `name`.
 */
function buildProviderModels(
  md: ModelsDevApi,
  orModels: OpenRouterApi,
  orImageModels: OpenRouterApi,
  baseIds: Set<string>,
  previousOffers?: ProviderModelIndex
): { overrides: any[] } {
  const openRouter = PROVIDERS.find((provider) => provider.id === 'openrouter')
  const openRouterStandaloneIds = new Set(openRouter?.standaloneModelIds?.map(canonOf) ?? [])
  const openRouterTemplateIds = new Set(openRouter?.modelTemplates?.map(({ modelId }) => modelId) ?? [])
  const seen = new Set<string>()
  const rows: any[] = []
  const variantsKey = (o: any): string => (o.modelVariants ?? []).slice().sort().join(',')
  // Overrides key on `apiModelId` too, so one provider can serve the SAME canonical model under several
  // apiModelIds (e.g. tokenhub's dated 原厂直供 variants alongside the undated id) — `listProviderRegistryModels`
  // turns each surviving row into a distinct selectable model (its unique id derives from apiModelId).
  const addOverride = (raw: any): void => {
    const o = raw.apiModelId ? deriveOverrideModelId(raw) : raw
    const k = `${o.providerId} ${o.modelId} ${o.apiModelId ?? ''} ${variantsKey(o)}`
    if (seen.has(k)) return
    seen.add(k)
    rows.push(o)
  }
  for (const p of PROVIDERS) {
    const modelTemplates = p.modelTemplates ?? []
    const matchedTemplates = new Set<(typeof modelTemplates)[number]>()
    for (const override of p.overrides ?? []) addOverride({ providerId: p.id, ...override })
    const src = p.modelsDevProvider ? (md[p.modelsDevProvider]?.models ?? {}) : {}
    for (const [apiModelId, m] of Object.entries(src)) {
      if (p.modelsDevProvider && isModelsDevRoutingAlias(p.modelsDevProvider, apiModelId)) continue
      const parsed = parseMdEntry(m)
      if (!parsed?.pricing) continue // no pricing → runtime resolves to base, no row needed
      const meta = finalizeMeta(parsed)
      const modelId = canonOf(apiModelId)
      if (!modelId) continue
      const template = modelTemplates.find((override) => override.modelId === modelId)
      if (template) matchedTemplates.add(template)
      const endpoint = p.modelsDevEndpoint?.(readModelsDevSdk(m))
      const row: any = {
        providerId: p.id,
        modelId,
        apiModelId,
        pricing: meta.pricing,
        ...(endpoint ? { endpointTypes: [endpoint] } : {}),
        ...(meta.contextWindow || meta.maxOutputTokens
          ? { limits: { contextWindow: meta.contextWindow, maxOutputTokens: meta.maxOutputTokens } }
          : {}),
        ...template
      }
      if (!baseIds.has(modelId)) {
        if (!meta.name) continue
        row.name ??= meta.name // vendor-exclusive → standalone
      }
      addOverride(row)
    }
    for (const template of modelTemplates) {
      if (matchedTemplates.has(template)) continue
      const previous = previousOffers?.findOverride(p.id, template.modelId)
      addOverride({
        ...(previous?.modelId === template.modelId ? previous : undefined),
        providerId: p.id,
        ...template
      })
    }
  }

  // OpenRouter publishes endpoint-specific controls. Attach them to the exact
  // provider-model row; creator metadata remains provider-neutral.
  for (const entry of orModels.data ?? []) {
    const support = parseOpenRouterReasoning(entry)
    const meta = parseOrEntry(entry)
    const cacheWrite = meta?.pricing && parseOrCacheWrite(entry)
    if (!support && !cacheWrite) continue
    const modelId = canonOf(entry.id)
    if (!modelId) continue

    const exact =
      rows.find((row) => row.providerId === 'openrouter' && row.apiModelId === entry.id) ??
      rows.find((row) => row.providerId === 'openrouter' && row.modelId === modelId && !row.apiModelId)
    if (exact) {
      if (cacheWrite) exact.pricing = { ...(exact.pricing ?? meta?.pricing), cacheWrite }
      if (support) exact.reasoningContracts = mergeOpenRouterReasoningContracts(support, exact.reasoningContracts)
      continue
    }

    if (!baseIds.has(modelId) && !meta?.name) continue
    addOverride({
      providerId: 'openrouter',
      modelId,
      apiModelId: entry.id,
      ...(!baseIds.has(modelId) ? { name: meta?.name } : {}),
      ...(cacheWrite ? { pricing: { ...meta?.pricing, cacheWrite } } : {}),
      ...(support ? { reasoningContracts: mergeOpenRouterReasoningContracts(support, undefined) } : {})
    })
  }
  // OpenRouter's dedicated image catalog publishes typed, per-model parameter descriptors. Keep
  // these as provider overrides: the same canonical model can expose different controls through
  // another provider, and the raw org/model id must remain the API id used for lookup and requests.
  for (const model of orImageModels.data ?? []) {
    const imageGeneration = parseOrImageGeneration(model)
    const modelId = canonOf(model.id)
    if (!imageGeneration || !modelId) continue
    const meta = parseOrEntry(model)
    const existing =
      rows.find((row) => row.providerId === 'openrouter' && row.apiModelId === model.id) ??
      rows.find(
        (row) =>
          (!baseIds.has(modelId) || openRouterTemplateIds.has(modelId)) &&
          row.providerId === 'openrouter' &&
          row.modelId === modelId &&
          row.apiModelId === undefined
      )
    const imageRow = {
      providerId: 'openrouter',
      modelId,
      apiModelId: model.id,
      ...(!baseIds.has(modelId)
        ? {
            name: existing?.name ?? model.name ?? model.id,
            ownedBy: openRouterStandaloneIds.has(modelId) ? 'openrouter' : (existing?.ownedBy ?? model.id.split('/')[0])
          }
        : {}),
      capabilities: { add: ['image-generation'] },
      endpointTypes: ['openai-image-generation'],
      ...(meta?.inputModalities ? { inputModalities: meta.inputModalities } : {}),
      ...(meta?.outputModalities ? { outputModalities: meta.outputModalities } : {}),
      imageGeneration
    }
    // `/models` may already have contributed pricing for this exact OpenRouter model. Enrich that
    // row in place so its pricing and the image catalog's controls coexist instead of first-wins
    // deduplication silently dropping one side.
    if (existing) Object.assign(existing, imageRow)
    else addOverride(imageRow)
  }
  rows.sort((a, b) => `${a.providerId} ${a.modelId}`.localeCompare(`${b.providerId} ${b.modelId}`))
  return { overrides: rows }
}

void (async () => {
  if (args.provider) {
    const provider = PROVIDERS.find(({ id }) => id === args.provider)
    if (
      !provider ||
      provider.modelsDevProvider ||
      provider.modelTemplates?.length ||
      args.model ||
      args['providers-only']
    ) {
      throw new Error('--provider requires a provider with source-declared offers and no other scope options')
    }
    if (!WRITE) return

    const { models } = JSON.parse(fs.readFileSync(MODELS_PATH, 'utf8'))
    const { overrides } = JSON.parse(fs.readFileSync(PROVIDER_MODELS_PATH, 'utf8'))
    const providerModels = buildProviderModels({}, {}, {}, new Set(models.map((model: { id: string }) => model.id)))
    const selected = [
      ...overrides.filter((row: { providerId: string }) => row.providerId !== provider.id),
      ...providerModels.overrides.filter((row) => row.providerId === provider.id)
    ].sort((a, b) => `${a.providerId} ${a.modelId}`.localeCompare(`${b.providerId} ${b.modelId}`))
    const errors = getServiceTierCatalogErrors(buildProviders(), selected)
    if (errors.length > 0) throw new Error(`Invalid service tier catalog:\n${errors.join('\n')}`)

    fs.writeFileSync(PROVIDER_MODELS_PATH, stampAndSerialize({ overrides: selected }))
    const byId = new Map<string, any>(models.map((model: { id: string }) => [model.id, model]))
    fs.writeFileSync(SERVER_TOOL_MODELS_GEN_PATH, buildServerToolModelsGen(byId))
    return
  }
  if (args['providers-only']) {
    if (WRITE) {
      const { models } = JSON.parse(fs.readFileSync(MODELS_PATH, 'utf8'))
      fs.writeFileSync(PROVIDERS_PATH, stampAndSerialize({ providers: buildProviders() }))
      fs.writeFileSync(
        SERVER_TOOL_MODELS_GEN_PATH,
        buildServerToolModelsGen(new Map(models.map((model: { id: string }) => [model.id, model])))
      )
    }
    return
  }
  const md = await load('MODELSDEV_CACHE', 'https://models.dev/api.json', ModelsDevApiSchema)
  const [orModels, orImageModels] = await Promise.all([
    load('OPENROUTER_CACHE', 'https://openrouter.ai/api/v1/models', OpenRouterApiSchema),
    load('OPENROUTER_IMAGE_CACHE', 'https://openrouter.ai/api/v1/images/models', OpenRouterApiSchema)
  ])
  const or: OpenRouterApi = { data: [...(orModels.data ?? []), ...(orImageModels.data ?? [])] }

  const index = buildIndex(md, or)
  const claimed = await assignCreators(index, md)
  let models = buildModels(index, claimed)
  const previousModels: ModelConfig[] = JSON.parse(
    fs.readFileSync(path.join(__dirname, '../data/models.json'), 'utf8')
  ).models
  const previousOffers: ProviderModelOverride[] = JSON.parse(fs.readFileSync(PROVIDER_MODELS_PATH, 'utf8')).overrides
  const previousModelById = new Map(previousModels.map((model) => [model.id, model]))
  const knownBaseIds = new Set([...models.keys(), ...previousModelById.keys()])
  let pm = buildProviderModels(md, orModels, orImageModels, knownBaseIds, new ProviderModelIndex(previousOffers))
  for (const { modelId } of pm.overrides) {
    const previous = previousModelById.get(modelId)
    if (!models.has(modelId) && previous) models.set(modelId, previous)
  }
  if (args.model?.length) {
    const scoped = scopeModelRefresh(
      {
        models: JSON.parse(fs.readFileSync(MODELS_PATH, 'utf8')).models,
        overrides: previousOffers
      },
      { models: [...models.values()], overrides: pm.overrides },
      args.model
    )
    models = new Map(scoped.models.map((model) => [model.id, model]))
    pm = {
      overrides: scoped.overrides.sort((a, b) =>
        `${a.providerId} ${a.modelId}`.localeCompare(`${b.providerId} ${b.modelId}`)
      )
    }
    console.log(`refreshing only: ${args.model.join(', ')}`)
  }

  const unassigned = [...index.keys()].filter((k) => !claimed.has(k))
  console.log(`creators: ${CREATORS.length}`)
  console.log(`canonical models in md∪OR: ${index.size}`)
  console.log(`assigned to a creator: ${models.size}`)
  console.log(`unassigned (no creator claims — dropped): ${unassigned.length}`)
  const byOwner: Record<string, number> = {}
  for (const m of models.values()) byOwner[m.ownedBy] = (byOwner[m.ownedBy] || 0) + 1
  console.log(
    'per-creator:',
    Object.entries(byOwner)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([o, n]) => `${o}:${n}`)
      .join('  ')
  )
  if (REPORT) {
    const lines = unassigned.map((k) => `${index.get(k)!.meta.family || '-'}\t${k}`).sort()
    fs.writeFileSync('/tmp/gen-unassigned.txt', lines.join('\n') + '\n')
    fs.writeFileSync('/tmp/gen-assigned.txt', [...models.keys()].sort().join('\n') + '\n')
  }

  if (!WRITE) {
    console.log('\nDRY RUN — re-run with --write to generate, --report for /tmp review files.')
    return
  }

  const serverToolModelsGen = buildServerToolModelsGen(models)
  const list = [...models.values()]
    .sort((a, b) => {
      const aKey = `${a.ownedBy ?? ''}\0${a.id}`
      const bKey = `${b.ownedBy ?? ''}\0${b.id}`
      return aKey < bKey ? -1 : aKey > bKey ? 1 : 0
    })
    .map((m) => {
      const metadata = m.metadata
      const rest = { ...m }
      delete rest.metadata
      return { ...rest, ...(metadata ? { metadata } : {}) }
    })
  const providers = buildProviders()
  const serviceTierErrors = getServiceTierCatalogErrors(providers, pm.overrides)
  if (serviceTierErrors.length > 0) {
    throw new Error(`Invalid service tier catalog:\n${serviceTierErrors.join('\n')}`)
  }

  fs.writeFileSync(MODELS_PATH, stampAndSerialize({ models: list }))
  console.log(`\nWROTE ${MODELS_PATH} (${list.length} models).`)

  fs.writeFileSync(PROVIDERS_PATH, stampAndSerialize({ providers }))
  console.log(`WROTE ${PROVIDERS_PATH} (${providers.length} providers).`)

  fs.writeFileSync(PROVIDER_MODELS_PATH, stampAndSerialize(pm))
  console.log(`WROTE ${PROVIDER_MODELS_PATH} (${pm.overrides.length} rows).`)

  const familiesGen = buildReasoningFamiliesGen()
  fs.writeFileSync(REASONING_FAMILIES_GEN_PATH, familiesGen)
  console.log(`WROTE ${REASONING_FAMILIES_GEN_PATH}.`)

  fs.writeFileSync(SERVER_TOOL_MODELS_GEN_PATH, serverToolModelsGen)
  console.log(`WROTE ${SERVER_TOOL_MODELS_GEN_PATH}.`)

  fs.writeFileSync(SERVER_TOOL_CONSTRAINTS_GEN_PATH, buildServerToolConstraintsGen(models))
  console.log(`WROTE ${SERVER_TOOL_CONSTRAINTS_GEN_PATH}.`)
})()
