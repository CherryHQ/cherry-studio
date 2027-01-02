import crypto from 'node:crypto'
import type { FileHandle } from 'node:fs/promises'
import fs from 'node:fs/promises'
import path from 'node:path'

import { Document, isAlias, isMap, isPair, isScalar, isSeq, parseDocument, type Pair, type YAMLError } from 'yaml'

import { atomicWriteFile } from '@main/utils/file'
import { CLI_CONFIG_FILE_SPECS } from '@shared/cliConfig'
import { ENDPOINT_TYPE, type EndpointType, MODALITY, type Model, MODEL_CAPABILITY } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import type { DeepSeekHarnessAgentPreset } from '@shared/types/codeCli'
import { type AbsoluteFilePath, AbsoluteFilePathSchema } from '@shared/types/file'
import { formatApiHost, withoutTrailingApiVersion } from '@shared/utils/api'

export type DeepSeekHarnessMode = 'direct' | 'gateway'
export type DeepSeekHarnessProtocol = 'anthropic-messages' | 'openai-responses' | 'openai-completions'

export interface DeepSeekHarnessProjection {
  route: string
  credentialRef: string
  credentialValue: string
  displayName: string
  protocol: DeepSeekHarnessProtocol
  baseUrl: string
  model: Model
  modelId: string
  agentPreset: DeepSeekHarnessAgentPreset
  supportsDeveloperRole?: boolean
}

interface FileSnapshot {
  path: AbsoluteFilePath
  content?: string
}

export interface DeepSeekHarnessConfigReceipt {
  credentials: FileSnapshot & { written: string }
  settings: FileSnapshot & { written: string }
  profile: FileSnapshot & { written: string }
  headless: FileSnapshot & { written: string }
  acp: FileSnapshot & { written: string }
}

interface HeldLock {
  path: string
  handle: FileHandle
}

interface LockOwner {
  version: 1
  pid: number
  token: string
}

const SETTINGS_FILE = CLI_CONFIG_FILE_SPECS['dsh-settings'].path
const CREDENTIALS_FILE = CLI_CONFIG_FILE_SPECS['dsh-credentials'].path
const PROFILE_FILE = CLI_CONFIG_FILE_SPECS['dsh-profile'].path
const FILE_MODE = 0o600
const LOCK_TIMEOUT_MS = 2000
// DSH's credentials provider waits 30s for the shared `.credentials.yaml`
// lock because a record mutation can hold it across a provider/network round
// trip; Cherry writers of the same file must wait just as long or a
// legitimately held lock fails otherwise-working launches.
const CREDENTIALS_LOCK_TIMEOUT_MS = 30_000
const LOCK_INITIAL_DELAY_MS = 20
const LOCK_MAX_DELAY_MS = 200

const MANAGED_CREDENTIAL_REF_RE = /^CHERRY_STUDIO_CODEMATE_(?:[A-F0-9]{12}|GATEWAY)_API_KEY$/i
const CREDENTIAL_REF_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

const DIRECT_ENDPOINTS = [
  ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
  ENDPOINT_TYPE.OPENAI_RESPONSES,
  ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
] as const

const PROTOCOL_BY_ENDPOINT: Record<(typeof DIRECT_ENDPOINTS)[number], DeepSeekHarnessProtocol> = {
  [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: 'anthropic-messages',
  [ENDPOINT_TYPE.OPENAI_RESPONSES]: 'openai-responses',
  [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: 'openai-completions'
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isAlreadyExists(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'EEXIST'
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

function parseLockOwner(content: string): LockOwner | undefined {
  try {
    const owner = JSON.parse(content) as Partial<LockOwner>
    if (
      owner.version === 1 &&
      Number.isSafeInteger(owner.pid) &&
      Number(owner.pid) > 0 &&
      typeof owner.token === 'string' &&
      owner.token.length > 0
    ) {
      return owner as LockOwner
    }
  } catch {
    // Locks from DSH or older Cherry versions have no ownership metadata.
  }
  return undefined
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

async function reclaimOrphanedLock(lockPath: string): Promise<boolean> {
  let observed: string
  try {
    observed = await fs.readFile(lockPath, 'utf8')
  } catch (error) {
    if (isMissing(error)) return true
    throw error
  }

  const owner = parseLockOwner(observed)
  if (!owner || isProcessAlive(owner.pid)) return false

  try {
    if ((await fs.readFile(lockPath, 'utf8')) !== observed) return false
    await fs.unlink(lockPath)
    return true
  } catch (error) {
    if (isMissing(error)) return true
    throw error
  }
}

async function createLock(lockPath: string): Promise<HeldLock> {
  const handle = await fs.open(lockPath, 'wx', FILE_MODE)
  try {
    const owner: LockOwner = { version: 1, pid: process.pid, token: crypto.randomUUID() }
    await handle.writeFile(JSON.stringify(owner), 'utf8')
    return { path: lockPath, handle }
  } catch (error) {
    await handle.close().catch(() => {})
    await fs.unlink(lockPath).catch(() => {})
    throw error
  }
}

function lockTimeoutMsFor(filePath: string): number {
  return path.basename(filePath) === CREDENTIALS_FILE ? CREDENTIALS_LOCK_TIMEOUT_MS : LOCK_TIMEOUT_MS
}

async function acquireLock(filePath: string): Promise<HeldLock> {
  const lockPath = `${filePath}.lock`
  const timeoutMs = lockTimeoutMsFor(filePath)
  const startedAt = Date.now()
  let backoff = LOCK_INITIAL_DELAY_MS

  while (true) {
    try {
      return await createLock(lockPath)
    } catch (error) {
      if (!isAlreadyExists(error)) throw error
      if (await reclaimOrphanedLock(lockPath)) continue
      const elapsed = Date.now() - startedAt
      if (elapsed >= timeoutMs) {
        throw new Error(`Timed out waiting for DeepSeek Harness config lock: ${path.basename(lockPath)}`)
      }
      await delay(Math.min(backoff, timeoutMs - elapsed))
      backoff = Math.min(backoff * 2, LOCK_MAX_DELAY_MS)
    }
  }
}

async function acquireConfigLocks(...paths: string[]): Promise<HeldLock[]> {
  const locks: HeldLock[] = []
  try {
    for (const file of paths) locks.push(await acquireLock(file))
    return locks
  } catch (error) {
    await releaseLocks(locks)
    throw error
  }
}

async function releaseLocks(locks: HeldLock[]): Promise<void> {
  let releaseError: unknown
  for (const lock of [...locks].reverse()) {
    try {
      await lock.handle.close()
      await fs.unlink(lock.path)
    } catch (error) {
      releaseError ??= error
    }
  }
  if (releaseError) throw releaseError
}

async function readSnapshot(filePath: AbsoluteFilePath): Promise<FileSnapshot> {
  try {
    return { path: filePath, content: await fs.readFile(filePath, 'utf8') }
  } catch (error) {
    if (isMissing(error)) return { path: filePath }
    throw error
  }
}

function parseMappingDocument(snapshot: FileSnapshot): Document {
  const document = snapshot.content === undefined ? new Document({}) : parseDocument(snapshot.content)
  if (document.errors.length > 0) {
    throw new Error(
      `Invalid DeepSeek Harness YAML in ${path.basename(snapshot.path)}: ${describeYamlError(document.errors[0])}`
    )
  }
  if (document.contents === null) document.contents = document.createNode({})
  if (!isMap(document.contents)) {
    throw new Error(`DeepSeek Harness ${path.basename(snapshot.path)} must contain a YAML mapping`)
  }
  return document
}

function describeYamlError(error: YAMLError): string {
  const at = error.linePos?.[0]
  const location = at ? ` at line ${at.line}, column ${at.col}` : ''
  return `${error.code}${location}`
}

function projectModelInput(model: Model): Array<'text' | 'image'> {
  const declared = model.inputModalities?.filter(
    (modality): modality is 'text' | 'image' => modality === MODALITY.TEXT || modality === MODALITY.IMAGE
  )
  if (declared?.length) return declared

  const input: Array<'text' | 'image'> = ['text']
  if (model.capabilities.includes(MODEL_CAPABILITY.IMAGE_RECOGNITION)) input.push('image')
  return input
}

function projectReasoningEfforts(model: Model): false | Record<string, string | null> | undefined {
  const selectable = model.reasoning?.selectableEfforts ?? []
  const efforts: Record<string, string | null> = {}
  for (const effort of selectable) {
    if (effort === 'none') efforts.off = null
    else if (effort !== 'auto' && effort !== 'ultra') efforts[effort] = effort
  }
  const thinkingLevels = Object.keys(efforts).filter((effort) => effort !== 'off')
  if (thinkingLevels.length > 0) return efforts
  if (selectable.length > 0 && !selectable.includes('auto')) return false
  return undefined
}

function updateManagedModel(
  document: Document,
  projection: Pick<DeepSeekHarnessProjection, 'model' | 'modelId' | 'route'> & {
    protocol?: DeepSeekHarnessProtocol
    supportsDeveloperRole?: boolean
  },
  modelsPath: (string | number)[]
): void {
  if (!document.hasIn(modelsPath)) document.setIn(modelsPath, document.createNode([]))
  const models = document.getIn(modelsPath, true)
  if (!isSeq(models)) throw new Error(`DeepSeek Harness route ${projection.route} has a non-list models field`)

  let model = models.items.find((item) => isMap(item) && item.get('id') === projection.modelId)
  if (!model) {
    model = document.createNode({ id: projection.modelId })
    models.add(model)
  }
  if (!isMap(model)) throw new Error(`DeepSeek Harness route ${projection.route} contains an invalid model entry`)

  model.set('id', projection.modelId)
  model.set('name', projection.model.name || projection.modelId)
  const { contextWindow, maxOutputTokens } = projection.model
  if (contextWindow && contextWindow > 0 && Number.isInteger(contextWindow)) model.set('contextWindow', contextWindow)
  else model.delete('contextWindow')
  if (maxOutputTokens && maxOutputTokens > 0 && Number.isInteger(maxOutputTokens))
    model.set('maxTokens', maxOutputTokens)
  else model.delete('maxTokens')
  model.set('input', projectModelInput(projection.model))
  const reasoningEfforts = projectReasoningEfforts(projection.model)
  if (reasoningEfforts === undefined) model.delete('reasoningEfforts')
  else model.set('reasoningEfforts', reasoningEfforts)
  const supportsOpenAiCompat =
    projection.protocol === 'openai-completions' || projection.protocol === 'openai-responses'
  if (supportsOpenAiCompat && projection.supportsDeveloperRole !== undefined) {
    const existingCompat = model.get('compat', true)
    if (isMap(existingCompat)) {
      existingCompat.set('supportsDeveloperRole', projection.supportsDeveloperRole)
    } else {
      model.set('compat', document.createNode({ supportsDeveloperRole: projection.supportsDeveloperRole }))
    }
  } else {
    const existingCompat = model.get('compat', true)
    if (isMap(existingCompat)) {
      existingCompat.delete('supportsDeveloperRole')
      if (existingCompat.items.length === 0) model.delete('compat')
    } else if (!supportsOpenAiCompat && projection.protocol !== undefined) {
      model.delete('compat')
    }
  }
}

function updateManagedProvider(
  document: Document,
  projection: DeepSeekHarnessProjection,
  routePath: (string | number)[]
) {
  if (document.hasIn(routePath)) {
    const credentialRef = document.getIn([...routePath, 'apiKeyEnv'])
    if (credentialRef !== projection.credentialRef) {
      throw new Error(`DeepSeek Harness route ${projection.route} is not owned by CodeMate`)
    }
  }

  document.setIn([...routePath, 'apiKeyEnv'], projection.credentialRef)
  document.setIn([...routePath, 'displayName'], projection.displayName)
  document.setIn([...routePath, 'api'], projection.protocol)
  document.setIn([...routePath, 'baseURL'], projection.baseUrl)
  document.deleteIn([...routePath, 'headers'])
  updateManagedModel(document, projection, [...routePath, 'models'])
}

function renderSettings(snapshot: FileSnapshot, projection: DeepSeekHarnessProjection): string {
  const document = parseMappingDocument(snapshot)
  updateManagedProvider(document, projection, ['llm-pi-ai', 'providers', projection.route])
  document.delete('agent-default-model')
  if (projection.agentPreset !== 'inherit') {
    document.setIn(['agent-presets', 'default'], projection.agentPreset)
  }
  return document.toString()
}

function parseProfileDocument(snapshot: FileSnapshot) {
  const document =
    snapshot.content === undefined
      ? new Document([])
      : parseDocument(snapshot.content, {
          customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value) => value }]
        })
  if (document.errors.length)
    throw new Error(
      `Invalid DeepSeek Harness YAML in ${path.basename(snapshot.path)}: ${describeYamlError(document.errors[0])}`
    )
  if (document.contents === null) document.contents = document.createNode([])
  if (!isSeq(document.contents))
    throw new Error(`DeepSeek Harness ${path.basename(snapshot.path)} must contain a YAML sequence`)
  return { document, entries: document.contents }
}

function renderProfile(
  snapshot: FileSnapshot,
  projection: DeepSeekHarnessProjection,
  id = 'agent-default-model',
  catalogs: unknown[] = []
): string {
  const { document, entries } = parseProfileDocument(snapshot)
  let index = entries.items.findLastIndex(
    (item) =>
      isMap(item) &&
      item.get('id') === id &&
      !item.has('insert') &&
      (!item.has('name') || item.get('name') === `@deepseek-ai/dsh-${id}`)
  )
  if (index < 0) {
    index = entries.items.length
    entries.add(document.createNode({ id, config: {} }))
  }
  document.setIn([index, 'config', 'provider'], projection.route)
  document.setIn([index, 'config', 'model'], projection.modelId)
  document.deleteIn([index, 'config', 'reasoningEffort'])
  let providerIndex = entries.items.findLastIndex(
    (item) => isMap(item) && item.get('id') === 'llm-pi-ai' && !item.has('insert')
  )
  if (providerIndex < 0) {
    providerIndex = entries.items.length
    entries.add(document.createNode({ id: 'llm-pi-ai', config: {} }))
  }
  const providersPath = [providerIndex, 'config', 'providers']
  // DSH migrates settings into just the active profile; retain its catalogs in the shared home layer.
  for (const catalog of catalogs) {
    if (!isMap(catalog)) continue
    for (const { key, value } of catalog.items) {
      if (!isMap(value)) continue
      const credentialRef = value.get('apiKeyEnv')
      if (typeof credentialRef !== 'string' || !MANAGED_CREDENTIAL_REF_RE.test(credentialRef)) continue
      const routePath = [...providersPath, String(key)]
      if (!document.hasIn(routePath)) document.setIn(routePath, value.clone())
      else {
        if (document.getIn([...routePath, 'apiKeyEnv']) !== credentialRef)
          throw new Error(`DeepSeek Harness route ${String(key)} is not owned by CodeMate`)
        const sourceModels = value.get('models')
        const targetModels = document.getIn([...routePath, 'models'])
        if (isSeq(sourceModels) && targetModels === undefined)
          document.setIn([...routePath, 'models'], sourceModels.clone())
        else if (isSeq(sourceModels) && isSeq(targetModels)) {
          for (const model of sourceModels.items) {
            if (isMap(model) && !targetModels.items.some((item) => isMap(item) && item.get('id') === model.get('id')))
              targetModels.add(model.clone())
          }
        }
      }
    }
  }
  updateManagedProvider(document, projection, [...providersPath, projection.route])
  return document.toString()
}

function renderGatewayPatch(
  sources: readonly (readonly [id: string, file: FileSnapshot & { written: string }])[],
  projection: Pick<DeepSeekHarnessProjection, 'route' | 'baseUrl' | 'modelId' | 'model'>,
  credentialRef: string,
  catalog?: readonly { apiModel: { id: string }; model: Model }[],
  options?: { replaceRouteModels?: boolean }
): string {
  const patch = new Document([])
  // Cordis replaces plugin configs wholesale; carry forward each effective config.
  for (const [id, file] of sources) {
    const { entries } = parseProfileDocument({ path: file.path, content: file.written })
    const entry = entries.items.findLast((item) => isMap(item) && item.get('id') === id && !item.has('insert'))
    if (!isMap(entry)) throw new Error(`Missing DeepSeek Harness ${id} configuration`)
    patch.add(patch.createNode({ id, config: entry.get('config', true)?.clone() }))
  }
  const provider = [sources.length - 1, 'config', 'providers', projection.route]
  patch.setIn([...provider, 'baseURL'], projection.baseUrl)
  patch.setIn([...provider, 'apiKeyEnv'], credentialRef)
  if (options?.replaceRouteModels) {
    patch.setIn([...provider, 'models'], patch.createNode([]))
    updateManagedModel(patch, projection, [...provider, 'models'])
  }
  for (const { apiModel, model } of catalog ?? []) {
    updateManagedModel(patch, { route: projection.route, modelId: apiModel.id, model }, [...provider, 'models'])
  }
  return patch.toString()
}

/**
 * Renders a `--patch` overlay that routes one DSH process to the Cherry gateway. The user's DSH home is
 * read but never written; `plugin` is the profile entry that selects the model.
 */
export async function renderDeepSeekHarnessGatewayPatch(
  configDir: AbsoluteFilePath,
  projection: DeepSeekHarnessProjection,
  plugin: 'acp' | 'agent-default-model',
  credentialRef: string,
  catalog?: readonly { apiModel: { id: string }; model: Model }[],
  options?: { replaceRouteModels?: boolean }
): Promise<string> {
  const files = configFiles(configDir)
  const [settings, profile, acp] = await Promise.all([
    readSnapshot(files.settings),
    readSnapshot(files.profile),
    readSnapshot(files.acp)
  ])
  const rendered = { ...profile, written: renderHomeProfile(profile, settings, acp, projection) }
  const selection = plugin === 'acp' ? { ...acp, written: renderProfile(acp, projection, 'acp') } : rendered
  return renderGatewayPatch(
    [
      [plugin, selection],
      ['llm-pi-ai', rendered]
    ],
    projection,
    credentialRef,
    catalog?.filter(({ apiModel }) => apiModel.id !== projection.modelId),
    options
  )
}

/** Writes only the user's chosen agent preset, for selections whose model reaches DSH through a patch. */
export async function writeDeepSeekHarnessAgentPreset(
  configDir: AbsoluteFilePath,
  agentPreset: DeepSeekHarnessProjection['agentPreset']
): Promise<void> {
  if (agentPreset === 'inherit') return
  const { settings: settingsPath } = configFiles(configDir)
  await withDeepSeekHarnessConfigLock(configDir, async () => {
    const document = parseMappingDocument(await readSnapshot(settingsPath))
    if (document.getIn(['agent-presets', 'default']) === agentPreset) return
    document.setIn(['agent-presets', 'default'], agentPreset)
    await atomicWriteFile(settingsPath, document.toString(), { mode: FILE_MODE })
  })
}

function renderHeadlessProfile(snapshot: FileSnapshot): string {
  const { document, entries } = parseProfileDocument(snapshot)
  for (const id of ['credentials', 'authorization', 'deepseek-account']) {
    const entry = entries.items.findLast((item) => isMap(item) && item.get('id') === id && !item.has('insert'))
    if (isMap(entry)) entry.set('disabled', false)
    else document.add(document.createNode({ id, disabled: false }))
  }
  return document.toString()
}

/** Anchor definitions and alias resolutions collected in document order. */
interface YamlAnchorIndex {
  anchors: Map<string, unknown>
  aliasTargets: Map<object, unknown>
  referencedTargets: Set<object>
  unresolvedAliasSources: Set<string>
  aliases: Array<{ node: object; source: string; target: unknown }>
}

function createYamlAnchorIndex(): YamlAnchorIndex {
  return {
    anchors: new Map(),
    aliasTargets: new Map(),
    referencedTargets: new Set(),
    unresolvedAliasSources: new Set(),
    aliases: []
  }
}

function collectYamlAnchors(node: unknown, index: YamlAnchorIndex, seen = new Set<unknown>()): void {
  if (!node || typeof node !== 'object' || seen.has(node)) return
  seen.add(node)
  if (isAlias(node)) {
    // An alias binds to the most recent anchor definition preceding it, so a
    // redefined anchor must not resolve aliases that appeared before it.
    const target = index.anchors.get(node.source)
    index.aliases.push({ node, source: node.source, target })
    if (target === undefined) index.unresolvedAliasSources.add(node.source)
    else if (typeof target === 'object' && target !== null) {
      index.aliasTargets.set(node, target)
      index.referencedTargets.add(target)
    }
    const aliasAnchor = yamlNodeAnchor(node)
    if (aliasAnchor) index.anchors.set(aliasAnchor, node)
    return
  }
  const anchor = yamlNodeAnchor(node)
  if (anchor) index.anchors.set(anchor, node)
  if (isMap(node)) {
    for (const pair of node.items) {
      collectYamlAnchors(pair.key, index, seen)
      collectYamlAnchors(pair.value, index, seen)
    }
  } else if (isSeq(node)) {
    for (const item of node.items) collectYamlAnchors(item, index, seen)
  }
}

function buildYamlAnchorIndex(root: unknown): YamlAnchorIndex {
  const index = createYamlAnchorIndex()
  collectYamlAnchors(root, index)
  return index
}

function yamlNodeAnchor(node: unknown): string | undefined {
  const anchor = (node as { anchor?: unknown } | null | undefined)?.anchor
  return typeof anchor === 'string' && anchor.length > 0 ? anchor : undefined
}

/** True when some alias resolves to this exact node (not a same-named redefinition). */
function isReferencedYamlAnchor(node: unknown, index: YamlAnchorIndex): boolean {
  if (!node || typeof node !== 'object') return false
  if (index.referencedTargets.has(node)) return true
  const anchor = yamlNodeAnchor(node)
  return anchor !== undefined && index.unresolvedAliasSources.has(anchor)
}

function collectYamlSubtree(node: unknown, subtree: Set<object>, anchorNames: Set<string>): void {
  if (!node || typeof node !== 'object' || subtree.has(node)) return
  subtree.add(node)
  const anchor = yamlNodeAnchor(node)
  if (anchor) anchorNames.add(anchor)
  if (isAlias(node)) return
  if (isMap(node)) {
    for (const pair of node.items) {
      collectYamlSubtree(pair.key, subtree, anchorNames)
      collectYamlSubtree(pair.value, subtree, anchorNames)
    }
  } else if (isSeq(node)) {
    for (const item of node.items) collectYamlSubtree(item, subtree, anchorNames)
  }
}

/**
 * Aliases inside the subtree are discarded or rewritten together with it, so
 * only an alias outside the subtree whose target lies inside can break.
 */
function hasExternalYamlAliasReference(roots: readonly unknown[], index: YamlAnchorIndex): boolean {
  const subtree = new Set<object>()
  const anchorNames = new Set<string>()
  for (const root of roots) collectYamlSubtree(root, subtree, anchorNames)
  return index.aliases.some(
    (alias) =>
      !subtree.has(alias.node) &&
      (alias.target === undefined
        ? anchorNames.has(alias.source)
        : typeof alias.target === 'object' && alias.target !== null && subtree.has(alias.target))
  )
}

/** Follows aliases to the exact node each alias resolves to under the index. */
function resolveYamlNode(node: unknown, index: YamlAnchorIndex): unknown {
  let current = node
  const seen = new Set<string>()
  while (isAlias(current)) {
    if (seen.has(current.source)) return current
    seen.add(current.source)
    const target =
      (typeof current === 'object' && current !== null ? index.aliasTargets.get(current) : undefined) ??
      index.anchors.get(current.source)
    if (target === undefined) return current
    current = target
  }
  return current
}

/** Resolves a YAML node (following aliases) to its scalar value or the node itself. */
function resolveYamlNodeValue(node: unknown, index: YamlAnchorIndex): unknown {
  const resolved = resolveYamlNode(node, index)
  return isScalar(resolved) ? resolved.value : resolved
}

/**
 * Finds the effective entry for a key, resolving alias keys the way DSH's
 * `toJS()` does. YAMLMap's string-keyed lookups only match plain scalar keys,
 * so an alias key (`*k : value`) is invisible to them and a plain-keyed
 * `set`/`setIn` would append a shadowing duplicate instead of seeing the
 * existing entry. When several entries resolve to the key, the last one is
 * the one `toJS()` exposes.
 */
function findYamlMapPair(mapNode: unknown, key: string, index: YamlAnchorIndex): Pair | undefined {
  if (!isMap(mapNode)) return undefined
  let found: Pair | undefined
  for (const pair of mapNode.items) {
    if (isPair(pair) && resolveYamlNodeValue(pair.key, index) === key) found = pair
  }
  return found
}

function removeYamlMapPair(mapNode: unknown, pair: Pair): void {
  if (!isMap(mapNode)) return
  const pairIndex = mapNode.items.indexOf(pair)
  if (pairIndex >= 0) mapNode.items.splice(pairIndex, 1)
}

/**
 * Rewrites the pair's own value in place — an existing scalar keeps its node
 * (and anchor), any other node is replaced — mirroring what YAMLMap.set does
 * for an existing key without going through a string-keyed lookup that
 * cannot see an alias key.
 */
function setYamlMapPairValue(document: Document, pair: Pair, value: string | number): void {
  if (isScalar(pair.value)) pair.value.value = value
  else pair.value = document.createNode(value)
}

/** The credentials document's `version` value, following an alias key or value if present. */
function getCredentialsVersion(document: Document): unknown {
  const index = buildYamlAnchorIndex(document.contents)
  const pair = findYamlMapPair(document.contents, 'version', index)
  return pair ? resolveYamlNodeValue(pair.value, index) : undefined
}

/**
 * Repairs a `version: 1` credentials document in place so DSH 0.1.1 accepts it:
 * resets a scalar `refs` but never discards a sequence/collection, drops stale
 * managed top-level keys Cherry used to write there, and nests any other valid
 * top-level string entry under `refs:`. A usable nested string wins on conflict,
 * a null/empty nested entry is replaced by the top-level value unless an alias
 * outside that entry references its anchor (rewriting an anchored scalar in
 * place would rewrite every such alias), and any other nested value (or a
 * top-level entry still anchored for an outside alias) is left untouched, as
 * is any document whose root map or `refs` section itself anchors an outside
 * alias. Keys are resolved through aliases (`findYamlMapPair`), so an
 * alias-keyed `refs` entry is seen — and updated in place — instead of being
 * shadowed by a duplicate plain entry. Passes repeat until stable so an
 * anchor-holder entry that precedes the alias-keyed entry referencing it
 * does not survive just because its alias was discarded later in the pass.
 * Returns whether the document was mutated.
 */
function healVersionedCredentialsDocument(document: Document): boolean {
  let mutated = false
  const anchorIndex = buildYamlAnchorIndex(document.contents)
  // Mutating an anchored root map would rewrite every alias referencing it.
  if (isReferencedYamlAnchor(document.contents, anchorIndex)) return false
  if (!isMap(document.contents)) return mutated
  let passMutated = true
  while (passMutated) {
    passMutated = false
    const passIndex = buildYamlAnchorIndex(document.contents)
    const refsPair = findYamlMapPair(document.contents, 'refs', passIndex)
    const refsRaw = refsPair?.value
    const refsNode = refsPair ? resolveYamlNode(refsRaw, passIndex) : undefined
    let refsUnrepairable = false
    if (!isMap(refsNode)) {
      if (refsPair === undefined || refsNode == null || (isScalar(refsNode) && refsNode.value == null)) {
        // Absent or null `refs` is valid to DSH; create it lazily only when nesting,
        // unless the null node is an anchor other entries still reference.
        refsUnrepairable = hasExternalYamlAliasReference([refsRaw], passIndex)
      } else if (isScalar(refsNode) && !hasExternalYamlAliasReference([refsRaw], passIndex)) {
        // A scalar holds no structured user data, so resetting it cannot discard any.
        if (refsPair) refsPair.value = document.createNode({})
        mutated = true
        passMutated = true
      } else {
        // A sequence, collection, or referenced anchor could hold user data.
        refsUnrepairable = true
      }
    }
    for (const pair of [...document.contents.items]) {
      // Rebuild per entry so aliases discarded with an earlier entry stop counting.
      const index = buildYamlAnchorIndex(document.contents)
      const key = resolveYamlNodeValue(pair.key, index)
      if (typeof key !== 'string') continue
      if (key === 'version' || key === 'refs' || key === 'records') continue
      const externallyAnchored = hasExternalYamlAliasReference([pair.key, pair.value], index)
      if (MANAGED_CREDENTIAL_REF_RE.test(key)) {
        if (!externallyAnchored) {
          removeYamlMapPair(document.contents, pair)
          mutated = true
          passMutated = true
        }
        continue
      }
      if (refsUnrepairable) continue
      const value = resolveYamlNodeValue(pair.value, index)
      if (typeof value !== 'string' || value.length === 0 || !CREDENTIAL_REF_RE.test(key)) continue
      const refsNowPair = findYamlMapPair(document.contents, 'refs', index)
      const refsNow = refsNowPair ? resolveYamlNode(refsNowPair.value, index) : undefined
      const nestedPair = isMap(refsNow) ? findYamlMapPair(refsNow, key, index) : undefined
      const nestedRaw = nestedPair?.value
      const hasNested = nestedPair !== undefined
      const nestedValue = hasNested ? resolveYamlNodeValue(nestedRaw, index) : undefined
      const nestedUsable = typeof nestedValue === 'string' && nestedValue.length > 0
      const nestedEmpty = hasNested && (nestedValue == null || nestedValue === '')
      // A non-string, non-empty nested entry is user data; preserve both entries.
      if (hasNested && !nestedUsable && !nestedEmpty) continue
      // Rewriting an existing anchored scalar in place would rewrite every
      // outside alias referencing it (e.g. a grant record payload) to the
      // top-level value. Preserve both.
      if (nestedEmpty && hasExternalYamlAliasReference([nestedRaw], index)) continue
      // The nested entry may alias this very anchor; deleting it would break the alias.
      if (nestedUsable && externallyAnchored) continue
      // Adding to an anchored `refs` map in place rewrites aliases to the section itself.
      if (!nestedUsable && isReferencedYamlAnchor(refsNow, index)) continue
      let refsMap = isMap(refsNow) ? refsNow : undefined
      if (!refsMap) {
        const created = document.createNode({})
        if (refsNowPair) refsNowPair.value = created
        else document.contents.set('refs', created)
        refsMap = created
      }
      if (!nestedUsable) {
        if (nestedPair) setYamlMapPairValue(document, nestedPair, value)
        else refsMap.set(key, value)
      }
      if (!externallyAnchored) removeYamlMapPair(document.contents, pair)
      mutated = true
      passMutated = true
      // Anything else (non-strings, empty values, invalid names) cannot live in
      // `refs:` either; leave it for DSH to report rather than destroying data.
    }
  }
  return mutated
}

function renderCredentials(snapshot: FileSnapshot, credentialRef: string, credentialValue: string): string {
  const document = parseMappingDocument(snapshot)
  if (!CREDENTIAL_REF_RE.test(credentialRef)) {
    throw new Error(`DeepSeek Harness credential reference ${JSON.stringify(credentialRef)} is invalid`)
  }
  if (snapshot.content === undefined) {
    // Fresh file: start the versioned layout DSH 0.1.1 reads. Existing empty
    // or comments-only files stay flat so DSH 0.1.0 keeps reading them.
    document.set('version', 1)
    document.set('refs', document.createNode({}))
  }
  // DSH 0.1.1 nests entries under `version: 1` + `refs:` and rejects unknown
  // top-level keys. Any other document stays flat: pre-0.1.1 builds read it,
  // and 0.1.1 migrates it itself.
  if (getCredentialsVersion(document) === 1) {
    healVersionedCredentialsDocument(document)
    let anchorIndex = buildYamlAnchorIndex(document.contents)
    let refsPair = findYamlMapPair(document.contents, 'refs', anchorIndex)
    let refs = refsPair ? resolveYamlNode(refsPair.value, anchorIndex) : undefined
    if (refsPair === undefined || refs == null || (isScalar(refs) && refs.value == null)) {
      // Replacing a referenced anchored null would leave its aliases unresolved.
      if (!hasExternalYamlAliasReference([refsPair?.value], anchorIndex)) {
        const created = document.createNode({})
        if (refsPair) refsPair.value = created
        else document.set('refs', created)
        refs = created
      }
    }
    if (!isMap(refs)) {
      throw new Error(`DeepSeek Harness ${path.basename(snapshot.path)} refs must contain a YAML mapping`)
    }
    anchorIndex = buildYamlAnchorIndex(document.contents)
    refsPair = findYamlMapPair(document.contents, 'refs', anchorIndex)
    if (refsPair) refs = resolveYamlNode(refsPair.value, anchorIndex)
    if (!isMap(refs)) {
      throw new Error(`DeepSeek Harness ${path.basename(snapshot.path)} refs must contain a YAML mapping`)
    }
    const existingPair = findYamlMapPair(refs, credentialRef, anchorIndex)
    const existing = existingPair?.value
    const existingValue = existingPair ? resolveYamlNodeValue(existing, anchorIndex) : undefined
    if (existingValue !== credentialValue && isReferencedYamlAnchor(document.contents, anchorIndex)) {
      throw new Error(
        `DeepSeek Harness ${path.basename(snapshot.path)} document is anchored and referenced elsewhere; refusing to overwrite it`
      )
    }
    // Writing into an anchored `refs` map in place rewrites aliases to the section itself.
    if (existingValue !== credentialValue && isReferencedYamlAnchor(refs, anchorIndex)) {
      throw new Error(
        `DeepSeek Harness ${path.basename(snapshot.path)} refs section is anchored and referenced elsewhere; refusing to overwrite it`
      )
    }
    if (existingPair) {
      // Rewriting an existing anchored scalar in place would rewrite every
      // alias to the new secret. Refuse instead of silently corrupting the
      // referencing entry.
      if (hasExternalYamlAliasReference([existing], anchorIndex) && existingValue !== credentialValue) {
        throw new Error(
          `DeepSeek Harness ${path.basename(snapshot.path)} refs entry ${credentialRef} is anchored and referenced elsewhere; refusing to overwrite it`
        )
      }
      if (existingValue !== credentialValue) setYamlMapPairValue(document, existingPair, credentialValue)
    } else {
      refs.set(credentialRef, credentialValue)
    }
  } else {
    const anchorIndex = buildYamlAnchorIndex(document.contents)
    const existingPair = findYamlMapPair(document.contents, credentialRef, anchorIndex)
    const existing = existingPair?.value
    const existingValue = existingPair ? resolveYamlNodeValue(existing, anchorIndex) : undefined
    if (existingValue !== credentialValue && isReferencedYamlAnchor(document.contents, anchorIndex)) {
      throw new Error(
        `DeepSeek Harness ${path.basename(snapshot.path)} document is anchored and referenced elsewhere; refusing to overwrite it`
      )
    }
    // Rewriting an anchored scalar in place rewrites every alias to the new secret.
    if (existingPair && hasExternalYamlAliasReference([existing], anchorIndex) && existingValue !== credentialValue) {
      throw new Error(
        `DeepSeek Harness ${path.basename(snapshot.path)} entry ${credentialRef} is anchored and referenced elsewhere; refusing to overwrite it`
      )
    }
    if (existingValue !== credentialValue) {
      if (existingPair) setYamlMapPairValue(document, existingPair, credentialValue)
      else document.set(credentialRef, credentialValue)
    }
  }
  return document.toString()
}

/**
 * Removes crash-causing top-level entries from an existing `.credentials.yaml`
 * without writing a new secret. Gateway launches otherwise never touch the
 * file, so stale pollution from older Cherry builds would linger there
 * forever. Missing, flat, and already-healthy files are left untouched.
 */
export async function healDeepSeekHarnessCredentials(configDir: AbsoluteFilePath): Promise<boolean> {
  const { credentials: credentialsPath } = configFiles(configDir)
  // Credential-only healing needs just the credentials lock; taking every
  // profile lock would let an unrelated lock block gateway launches.
  return withDeepSeekHarnessConfigFilesLock(configDir, [CREDENTIALS_FILE], async () => {
    const snapshot = await readSnapshot(credentialsPath)
    if (snapshot.content === undefined) return false
    const document = parseMappingDocument(snapshot)
    if (getCredentialsVersion(document) !== 1) return false
    if (!healVersionedCredentialsDocument(document)) return false
    await atomicWriteFile(credentialsPath, document.toString(), { mode: FILE_MODE })
    return true
  })
}

async function restoreSnapshot(snapshot: FileSnapshot): Promise<void> {
  if (snapshot.content === undefined) {
    await fs.unlink(snapshot.path).catch((error) => {
      if (!isMissing(error)) throw error
    })
  } else {
    await atomicWriteFile(snapshot.path, snapshot.content, { mode: FILE_MODE })
  }
}

async function restoreSnapshots(...snapshots: FileSnapshot[]): Promise<void> {
  const failures: unknown[] = []
  for (const snapshot of snapshots) {
    await restoreSnapshot(snapshot).catch((error) => failures.push(error))
  }
  if (failures.length > 0) throw new AggregateError(failures, 'Failed to restore DeepSeek Harness config files')
}

function sameSnapshotContent(snapshot: FileSnapshot, expected: string): boolean {
  return snapshot.content === expected
}

export function resolveDeepSeekHarnessEndpoint(
  provider: Provider,
  model: Model
): { endpoint: EndpointType; protocol: DeepSeekHarnessProtocol; baseUrl: string } {
  const isSupported = (endpoint: EndpointType | undefined): endpoint is (typeof DIRECT_ENDPOINTS)[number] =>
    Boolean(endpoint && DIRECT_ENDPOINTS.includes(endpoint as (typeof DIRECT_ENDPOINTS)[number]))
  const hasBaseUrl = (endpoint: EndpointType): boolean => Boolean(provider.endpointConfigs?.[endpoint]?.baseUrl)
  const declaredModelEndpoints = model.endpointTypes?.length ? model.endpointTypes.filter(isSupported) : undefined
  const endpoint = declaredModelEndpoints
    ? declaredModelEndpoints.find(hasBaseUrl)
    : isSupported(provider.defaultChatEndpoint) && hasBaseUrl(provider.defaultChatEndpoint)
      ? provider.defaultChatEndpoint
      : DIRECT_ENDPOINTS.find(hasBaseUrl)

  if (!endpoint) throw new Error(`Provider ${provider.id} has no DeepSeek Harness compatible endpoint`)
  const rawBaseUrl = provider.endpointConfigs?.[endpoint]?.baseUrl
  if (!rawBaseUrl) throw new Error(`Provider ${provider.id} has no API host configured for ${endpoint}`)
  const baseUrl =
    endpoint === ENDPOINT_TYPE.ANTHROPIC_MESSAGES
      ? withoutTrailingApiVersion(formatApiHost(rawBaseUrl, false))
      : formatApiHost(rawBaseUrl)
  return { endpoint, protocol: PROTOCOL_BY_ENDPOINT[endpoint], baseUrl }
}

export function createDeepSeekHarnessDirectIdentity(
  providerId: string,
  protocol: DeepSeekHarnessProtocol
): {
  route: string
  credentialRef: string
} {
  const hash = crypto.createHash('sha256').update(`${providerId}\0${protocol}`).digest('hex').slice(0, 12)
  return {
    route: `cherry-studio-codemate-${hash}`,
    credentialRef: `CHERRY_STUDIO_CODEMATE_${hash.toUpperCase()}_API_KEY`
  }
}

async function withDeepSeekHarnessConfigFilesLock<T>(
  configDir: string,
  files: readonly string[],
  write: () => Promise<T>
): Promise<T> {
  const paths = files.map((file) => path.join(configDir, file))
  for (const file of paths) await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const locks = await acquireConfigLocks(...paths)
  try {
    return await write()
  } finally {
    await releaseLocks(locks)
  }
}

export async function withDeepSeekHarnessConfigLock<T>(configDir: string, write: () => Promise<T>): Promise<T> {
  return withDeepSeekHarnessConfigFilesLock(
    configDir,
    [CREDENTIALS_FILE, SETTINGS_FILE, PROFILE_FILE, 'profiles/headless/package.json', 'profiles/acp/package.json'],
    write
  )
}

function configFiles(configDir: AbsoluteFilePath) {
  const file = (...segments: string[]) => AbsoluteFilePathSchema.parse(path.join(configDir, ...segments))
  return {
    credentials: file(CREDENTIALS_FILE),
    settings: file(SETTINGS_FILE),
    profile: file(PROFILE_FILE),
    headless: file('profiles', 'headless', PROFILE_FILE),
    acp: file('profiles', 'acp', PROFILE_FILE)
  }
}

function renderHomeProfile(
  profile: FileSnapshot,
  settings: FileSnapshot,
  acp: FileSnapshot,
  projection: DeepSeekHarnessProjection
): string {
  return renderProfile(profile, projection, 'agent-default-model', [
    parseMappingDocument(settings).getIn(['llm-pi-ai', 'providers']),
    ...parseProfileDocument(acp).entries.items.flatMap((item) =>
      isMap(item) && item.get('id') === 'llm-pi-ai' && !item.has('insert') ? [item.getIn(['config', 'providers'])] : []
    )
  ])
}

export async function writeDeepSeekHarnessConfig(
  configDir: AbsoluteFilePath,
  projection: DeepSeekHarnessProjection
): Promise<DeepSeekHarnessConfigReceipt> {
  const {
    credentials: credentialsPath,
    settings: settingsPath,
    profile: profilePath,
    headless: headlessPath,
    acp: acpPath
  } = configFiles(configDir)
  return withDeepSeekHarnessConfigLock(configDir, async () => {
    const credentials = await readSnapshot(credentialsPath)
    const settings = await readSnapshot(settingsPath)
    const profile = await readSnapshot(profilePath)
    const headless = await readSnapshot(headlessPath)
    const acp = await readSnapshot(acpPath)
    const writtenCredentials = renderCredentials(credentials, projection.credentialRef, projection.credentialValue)
    const writtenSettings = renderSettings(settings, projection)
    const writtenProfile = renderHomeProfile(profile, settings, acp, projection)
    const writtenHeadless = renderHeadlessProfile(headless)
    const writtenAcp = renderProfile(acp, projection, 'acp')

    try {
      await atomicWriteFile(credentialsPath, writtenCredentials, { mode: FILE_MODE })
      await atomicWriteFile(settingsPath, writtenSettings, { mode: FILE_MODE })
      await atomicWriteFile(profilePath, writtenProfile, { mode: FILE_MODE })
      await atomicWriteFile(headlessPath, writtenHeadless, { mode: FILE_MODE })
      await atomicWriteFile(acpPath, writtenAcp, { mode: FILE_MODE })
    } catch (error) {
      try {
        await restoreSnapshots(acp, headless, profile, settings, credentials)
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'Failed to roll back DeepSeek Harness config transaction')
      }
      throw error
    }

    return {
      credentials: { ...credentials, written: writtenCredentials },
      settings: { ...settings, written: writtenSettings },
      profile: { ...profile, written: writtenProfile },
      headless: { ...headless, written: writtenHeadless },
      acp: { ...acp, written: writtenAcp }
    }
  })
}

export async function rollbackDeepSeekHarnessConfig(receipt: DeepSeekHarnessConfigReceipt): Promise<boolean> {
  const snapshots = [receipt.credentials, receipt.settings, receipt.profile, receipt.headless, receipt.acp]
  const locks = await acquireConfigLocks(
    ...snapshots.map((snapshot) =>
      snapshot === receipt.headless || snapshot === receipt.acp
        ? path.join(path.dirname(snapshot.path), 'package.json')
        : snapshot.path
    )
  )
  try {
    for (const snapshot of snapshots) {
      if (!sameSnapshotContent(await readSnapshot(snapshot.path), snapshot.written)) return false
    }
    await restoreSnapshots(...snapshots.toReversed())
    return true
  } finally {
    await releaseLocks(locks)
  }
}
