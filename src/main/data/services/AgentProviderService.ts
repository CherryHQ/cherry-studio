import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import { and, asc, eq, inArray, isNotNull, isNull, notExists, sql } from 'drizzle-orm'
import { v4 as uuidv4, v5 as uuidv5 } from 'uuid'

import { application } from '@application'
import { agentTable as agents } from '@data/db/schemas/agent'
import {
  type AgentProviderBindingRow,
  agentProviderBindingTable as bindings,
  type AgentProviderRow,
  agentProviderTable as providers,
  type LocalRuntimeRow,
  localRuntimeTable as runtimes
} from '@data/db/schemas/agentProvider'
import { agentSessionContextTable as contexts } from '@data/db/schemas/agentSessionContext'
import type { DbOrTx, DbType } from '@data/db/types'
import { timestampToISO } from '@data/services/utils/rowMappers'
import { mergeEnvironment } from '@main/utils/env'
import {
  getLocalAgentModelSelection,
  type LocalAgentAccount,
  LocalAgentAccountSchema,
  type LocalAgentModelSelection,
  LocalAgentModelSelectionSchema,
  type LocalAgentRuntime,
  localAgentModelConfig,
  StoredLocalAgentConfigurationSchema
} from '@shared/ai/localAgent'
import { supportsManagedDeepSeekHarnessGateway } from '@shared/ai/localAgentModel'
import { DataApiErrorFactory, toDataApiError } from '@shared/data/api/errors'
import type { CreateLocalAgentBindingDto, UpdateLocalAgentBindingDto } from '@shared/data/api/schemas/agents'
import type {
  CreateLocalRuntimeSettingsDto,
  LocalRuntimeEntity,
  UpdateLocalRuntimeSettingsDto
} from '@shared/data/api/schemas/localRuntimes'
import { getLocalAgentPreset } from '@shared/data/presets/localAgents'
import { CodeCli } from '@shared/types/codeCli'
import { isSensitiveKey } from '@shared/utils/redaction'

export type LocalRuntimeSettingsPatch = Omit<UpdateLocalRuntimeSettingsDto, 'account'> & {
  account?: LocalAgentAccount | null
  encryptedEnv?: string | null
}
export type LocalRuntimeCreateInput = {
  id?: string
  name: string
  settings: CreateLocalRuntimeSettingsDto & {
    encryptedEnv?: string | null
  }
}
export type LocalAgentBindingPatch = (CreateLocalAgentBindingDto | UpdateLocalAgentBindingDto) & {
  runtimeId?: string
}
export type LocalAgentProviderPrecondition = Pick<LocalAgentRuntime, 'providerId'> & {
  encryptedEnv: string | null
}
export interface LocalRuntimeUpdateResult {
  runtime: LocalRuntimeEntity
  previous: LocalRuntimeEntity
  affectedAgentIds: string[]
  providerChanged: boolean
  enabledChanged: boolean
}
export interface LocalRuntimeDeleteResult {
  deleted: boolean
  softDeleted: boolean
  affectedAgentIds: string[]
}

type ReadDb = Pick<DbType, 'select'>
type WriteDb = Pick<DbType, 'select' | 'insert' | 'update' | 'delete'>

function presetRuntimeId(presetId: string): string {
  return uuidv5(`cherry-local-runtime:${presetId}`, uuidv5.URL)
}

function extractProfileEnvVars(configuration: unknown): Record<string, string> | undefined {
  if (!configuration || typeof configuration !== 'object' || Array.isArray(configuration)) return undefined
  const envVars = (configuration as { env_vars?: unknown }).env_vars
  if (!envVars || typeof envVars !== 'object' || Array.isArray(envVars)) return undefined
  const entries = Object.entries(envVars as Record<string, unknown>).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string'
  )
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}

function providerCatalogFingerprint(provider: AgentProviderRow): string {
  return createHash('sha256')
    .update(JSON.stringify([provider.id, provider.encryptedEnv, provider.account]))
    .digest('base64url')
}

function providerConfiguration(provider: AgentProviderRow) {
  return {
    presetId: provider.presetId ?? undefined,
    executableOverride: provider.executable ?? undefined,
    args: provider.args ?? [],
    env: provider.env ?? {},
    account: provider.account ? LocalAgentAccountSchema.parse(provider.account) : undefined
  }
}

function rowToLocalRuntime(runtime: LocalRuntimeRow, provider: AgentProviderRow): LocalRuntimeEntity {
  const defaultModel = LocalAgentModelSelectionSchema.parse(runtime.defaultModel)
  return {
    ...providerConfiguration(provider),
    ...localAgentModelConfig(defaultModel),
    id: runtime.id,
    runtimeId: runtime.id,
    runtimeName: runtime.name,
    name: runtime.name,
    enabled: runtime.enabled && runtime.deletedAt === null,
    browserControl: runtime.defaultBrowserControl ?? undefined,
    providerId: runtime.currentProviderId,
    providerCatalogFingerprint: providerCatalogFingerprint(provider),
    createdAt: timestampToISO(runtime.createdAt),
    updatedAt: timestampToISO(runtime.updatedAt),
    ...(runtime.deletedAt != null ? { deletedAt: timestampToISO(runtime.deletedAt) } : {})
  }
}

function bindingConfiguration(
  binding: AgentProviderBindingRow,
  runtime: LocalRuntimeRow,
  provider: AgentProviderRow
): LocalAgentRuntime {
  const effectiveModel = binding.model
    ? LocalAgentModelSelectionSchema.parse(binding.model)
    : LocalAgentModelSelectionSchema.parse(runtime.defaultModel)
  const effectiveEnabled = binding.enabled && runtime.enabled && runtime.deletedAt === null
  return {
    ...providerConfiguration(provider),
    ...localAgentModelConfig(effectiveModel),
    runtimeId: runtime.id,
    runtimeName: runtime.name,
    enabled: effectiveEnabled,
    browserControl: binding.browserControl ?? runtime.defaultBrowserControl ?? undefined,
    providerId: runtime.currentProviderId,
    providerCatalogFingerprint: providerCatalogFingerprint(provider)
  }
}

class AgentProviderService {
  // ── Local Runtime queries ──────────────────────────────────────────────────

  listRuntimes(options?: { includeDeleted?: boolean }): LocalRuntimeEntity[] {
    return this.listRuntimesTx(application.get('DbService').getDb(), options)
  }

  listRuntimesTx(tx: ReadDb, options?: { includeDeleted?: boolean }): LocalRuntimeEntity[] {
    const query = tx
      .select({ runtime: runtimes, provider: providers })
      .from(runtimes)
      .innerJoin(providers, eq(providers.id, runtimes.currentProviderId))
    const rows = options?.includeDeleted
      ? query.orderBy(asc(runtimes.createdAt), asc(runtimes.id)).all()
      : query.where(isNull(runtimes.deletedAt)).orderBy(asc(runtimes.createdAt), asc(runtimes.id)).all()
    return rows.map(({ runtime, provider }) => rowToLocalRuntime(runtime, provider))
  }

  getRuntime(runtimeId: string, options?: { includeDeleted?: boolean }): LocalRuntimeEntity | undefined {
    return this.getRuntimeTx(application.get('DbService').getDb(), runtimeId, options)
  }

  getRuntimeTx(tx: ReadDb, runtimeId: string, options?: { includeDeleted?: boolean }): LocalRuntimeEntity | undefined {
    const row = this.getRuntimeRowTx(tx, runtimeId, options)
    return row ? rowToLocalRuntime(row.runtime, row.provider) : undefined
  }

  getRuntimeWithCredentials(
    runtimeId: string,
    options?: { includeDeleted?: boolean }
  ): (LocalRuntimeEntity & LocalAgentProviderPrecondition) | undefined {
    return this.getRuntimeWithCredentialsTx(application.get('DbService').getDb(), runtimeId, options)
  }

  getRuntimeWithCredentialsTx(
    tx: ReadDb,
    runtimeId: string,
    options?: { includeDeleted?: boolean }
  ): (LocalRuntimeEntity & LocalAgentProviderPrecondition) | undefined {
    const row = this.getRuntimeRowTx(tx, runtimeId, options)
    return row
      ? {
          ...rowToLocalRuntime(row.runtime, row.provider),
          encryptedEnv: row.provider.encryptedEnv
        }
      : undefined
  }

  getRuntimeByPresetId(presetId: string): LocalRuntimeEntity | undefined {
    return this.getRuntimeByPresetIdTx(application.get('DbService').getDb(), presetId)
  }

  getRuntimeByPresetIdTx(tx: ReadDb, presetId: string): LocalRuntimeEntity | undefined {
    const row = tx
      .select({ runtime: runtimes, provider: providers })
      .from(runtimes)
      .innerJoin(providers, eq(providers.id, runtimes.currentProviderId))
      .where(and(eq(runtimes.presetId, presetId), isNull(runtimes.deletedAt)))
      .orderBy(asc(runtimes.createdAt), asc(runtimes.id))
      .limit(1)
      .get()
    return row ? rowToLocalRuntime(row.runtime, row.provider) : undefined
  }

  listBoundAgentIds(runtimeId: string, options?: { activeOnly?: boolean }): string[] {
    return this.listBoundAgentIdsTx(application.get('DbService').getDb(), runtimeId, options)
  }

  listBoundAgentIdsTx(tx: ReadDb, runtimeId: string, options?: { activeOnly?: boolean }): string[] {
    const conditions = [eq(bindings.runtimeId, runtimeId)]
    if (options?.activeOnly) conditions.push(isNull(agents.deletedAt))
    return tx
      .select({ agentId: bindings.agentId })
      .from(bindings)
      .innerJoin(agents, eq(agents.id, bindings.agentId))
      .where(and(...conditions))
      .orderBy(asc(bindings.agentId))
      .all()
      .map((row) => row.agentId)
  }

  // ── Agent binding queries ──────────────────────────────────────────────────

  getBinding(agentId: string): (LocalAgentRuntime & LocalAgentProviderPrecondition) | undefined {
    return this.getBindingTx(application.get('DbService').getDb(), agentId)
  }

  getBindingTx(tx: ReadDb, agentId: string): (LocalAgentRuntime & LocalAgentProviderPrecondition) | undefined {
    const row = this.bindingRows(tx, [agentId])[0]
    return row
      ? {
          ...bindingConfiguration(row.binding, row.runtime, row.provider),
          encryptedEnv: row.provider.encryptedEnv
        }
      : undefined
  }

  getProjection(agentId: string): LocalAgentRuntime | undefined {
    return this.getProjectionTx(application.get('DbService').getDb(), agentId)
  }

  getProjectionTx(tx: ReadDb, agentId: string): LocalAgentRuntime | undefined {
    const row = this.bindingRows(tx, [agentId])[0]
    return row ? bindingConfiguration(row.binding, row.runtime, row.provider) : undefined
  }

  isEnabledTx(tx: ReadDb, agentId: string): boolean {
    return this.getProjectionTx(tx, agentId)?.enabled === true
  }

  getProjectionsTx(tx: ReadDb, agentIds: string[]): Map<string, LocalAgentRuntime> {
    return new Map(
      this.bindingRows(tx, agentIds).map(({ binding, runtime, provider }) => [
        binding.agentId,
        bindingConfiguration(binding, runtime, provider)
      ])
    )
  }

  getProviderConfiguration(providerId: string) {
    return this.getProviderConfigurationTx(application.get('DbService').getDb(), providerId)
  }

  getProviderConfigurationTx(tx: ReadDb, providerId: string) {
    const provider = this.getProviderTx(tx, providerId)
    return provider ? { ...providerConfiguration(provider), encryptedEnv: provider.encryptedEnv } : undefined
  }

  // ── Local Runtime mutations ────────────────────────────────────────────────

  createRuntimeTx(tx: WriteDb, input: LocalRuntimeCreateInput): LocalRuntimeEntity {
    const name = input.name.trim()
    if (!name) throw DataApiErrorFactory.invalidOperation('create local runtime', 'Runtime name is required')
    const { account, encryptedEnv, ...fields } = input.settings
    if (Object.keys(fields.env ?? {}).some(isSensitiveKey)) {
      throw DataApiErrorFactory.invalidOperation(
        'create local runtime',
        'Protected environment requires the local runtime command'
      )
    }

    // Reusing an existing preset runtime keeps preset identity idempotent when re-enabling.
    if (fields.presetId) {
      const existing = this.getRuntimeByPresetIdTx(tx, fields.presetId)
      if (existing) {
        return this.updateRuntimeTx(tx, existing.id, {
          name,
          settings: { ...fields, account, encryptedEnv }
        }).runtime
      }
    }

    const validation = StoredLocalAgentConfigurationSchema.safeParse({
      ...fields,
      args: fields.args ?? [],
      env: fields.env ?? {},
      enabled: fields.enabled ?? true
    })
    if (!validation.success) throw toDataApiError(validation.error)
    const config = validation.data
    if (Boolean(config.sourceModelViaGateway) !== Boolean(config.sourceModelId)) {
      throw DataApiErrorFactory.invalidOperation('create local runtime', 'Invalid Cherry model selection')
    }
    if (config.sourceModelId && config.nativeModel) {
      throw DataApiErrorFactory.invalidOperation('create local runtime', 'Select one model source')
    }

    const preset = getLocalAgentPreset(config.presetId)
    const args = !config.executableOverride && preset && isDeepStrictEqual(config.args, preset.args) ? [] : config.args
    const entries = Object.entries(config.env).filter(([key, value]) => preset?.env?.[key] !== value)
    const ordinaryEnv = Object.fromEntries(entries)
    const provider = tx
      .insert(providers)
      .values({
        presetId: config.presetId ?? null,
        executable: config.executableOverride ?? null,
        args: args.length ? args : null,
        env: entries.length ? ordinaryEnv : null,
        encryptedEnv: encryptedEnv ?? null,
        account: account ?? null
      })
      .returning()
      .get()

    const runtimeId = input.id ?? (config.presetId ? presetRuntimeId(config.presetId) : uuidv4())
    const runtime = tx
      .insert(runtimes)
      .values({
        id: runtimeId,
        name,
        presetId: config.presetId ?? null,
        currentProviderId: provider.id,
        enabled: config.enabled,
        defaultBrowserControl: config.browserControl ?? null,
        defaultModel: getLocalAgentModelSelection(config)
      })
      .returning()
      .get()

    return rowToLocalRuntime(runtime, provider)
  }

  updateRuntimeTx(
    tx: WriteDb,
    runtimeId: string,
    patch: { name?: string; settings?: LocalRuntimeSettingsPatch },
    expected?: LocalAgentProviderPrecondition
  ): LocalRuntimeUpdateResult {
    const existing = this.getRuntimeRowTx(tx, runtimeId, { includeDeleted: true })
    if (!existing) throw DataApiErrorFactory.notFound('Local runtime', runtimeId)
    const { runtime: currentRuntime, provider: currentProvider } = existing
    const previous = rowToLocalRuntime(currentRuntime, currentProvider)

    if (
      expected &&
      (currentProvider.id !== expected.providerId || currentProvider.encryptedEnv !== expected.encryptedEnv)
    ) {
      throw DataApiErrorFactory.conflict('Local agent connection changed during sign-in', 'Agent provider')
    }

    const settings = patch.settings ?? {}
    const { account, clearEnvironment, encryptedEnv, ...fields } = settings
    if (Object.keys(fields.env ?? {}).some(isSensitiveKey) || clearEnvironment?.some(isSensitiveKey)) {
      throw DataApiErrorFactory.invalidOperation(
        'save local runtime',
        'Protected environment requires the local runtime command'
      )
    }

    const currentProviderConfig = providerConfiguration(currentProvider)
    const env = { ...(fields.env ?? currentProviderConfig.env) }
    for (const key of clearEnvironment ?? []) delete env[key]

    const modelExplicitlyPatched =
      Object.hasOwn(fields, 'nativeModel') ||
      Object.hasOwn(fields, 'sourceModelId') ||
      Object.hasOwn(fields, 'sourceModelViaGateway')
    const currentDefaultModel = LocalAgentModelSelectionSchema.parse(currentRuntime.defaultModel)
    const baseModel = modelExplicitlyPatched ? {} : localAgentModelConfig(currentDefaultModel)
    const browserControl = Object.hasOwn(fields, 'browserControl')
      ? fields.browserControl
      : (currentRuntime.defaultBrowserControl ?? undefined)

    const validation = StoredLocalAgentConfigurationSchema.safeParse({
      presetId: currentProviderConfig.presetId,
      executableOverride: currentProviderConfig.executableOverride,
      ...baseModel,
      browserControl,
      ...fields,
      args: fields.args ?? currentProviderConfig.args,
      enabled: fields.enabled ?? (currentRuntime.enabled && currentRuntime.deletedAt === null),
      env
    })
    if (!validation.success) throw toDataApiError(validation.error)
    const config = validation.data
    if (Boolean(config.sourceModelViaGateway) !== Boolean(config.sourceModelId)) {
      throw DataApiErrorFactory.invalidOperation('save local model', 'Invalid Cherry model selection')
    }
    if (config.sourceModelId && config.nativeModel) {
      throw DataApiErrorFactory.invalidOperation('save local model', 'Select one model source')
    }

    const preset = getLocalAgentPreset(config.presetId)
    const args = !config.executableOverride && preset && isDeepStrictEqual(config.args, preset.args) ? [] : config.args
    const entries = Object.entries(env).filter(([key, value]) => preset?.env?.[key] !== value)
    const ordinaryEnv = Object.fromEntries(entries)
    const launch = {
      presetId: config.presetId ?? null,
      executable: config.executableOverride ?? null,
      args: args.length ? args : null,
      env: entries.length ? ordinaryEnv : null
    }
    const launchUnchanged = isDeepStrictEqual(launch, {
      presetId: currentProvider.presetId,
      executable: currentProvider.executable,
      args: currentProvider.args,
      env: currentProvider.env
    })
    const sameTarget =
      config.presetId === currentProviderConfig.presetId &&
      config.executableOverride === currentProviderConfig.executableOverride
    const nextEncryptedEnv =
      encryptedEnv === undefined ? (sameTarget ? currentProvider.encryptedEnv : null) : encryptedEnv
    const launchChanged = !launchUnchanged || nextEncryptedEnv !== currentProvider.encryptedEnv
    const previousAccount = currentProvider.account ?? null
    const launchAccount = sameTarget && previousAccount ? { methodId: previousAccount.methodId } : null
    const nextAccount: LocalAgentAccount | null =
      account === undefined ? (launchChanged ? launchAccount : previousAccount) : account
    const accountChanged = !isDeepStrictEqual(previousAccount, nextAccount)
    const signingIn = Boolean(expected && sameTarget && account !== undefined)
    const providerValues = { ...launch, encryptedEnv: nextEncryptedEnv, account: nextAccount }

    let nextProvider = currentProvider
    if (!launchUnchanged && !signingIn) {
      nextProvider = tx.insert(providers).values(providerValues).returning().get()
    } else if (launchChanged || accountChanged) {
      nextProvider = tx
        .update(providers)
        .set(providerValues)
        .where(eq(providers.id, currentProvider.id))
        .returning()
        .get()
    }

    const nextName = patch.name !== undefined ? patch.name.trim() : currentRuntime.name
    if (!nextName) throw DataApiErrorFactory.invalidOperation('save local runtime', 'Runtime name is required')
    const nextDeletedAt = config.enabled ? null : currentRuntime.deletedAt
    const updatedRuntime = tx
      .update(runtimes)
      .set({
        name: nextName,
        presetId: config.presetId ?? null,
        currentProviderId: nextProvider.id,
        enabled: config.enabled,
        defaultBrowserControl: config.browserControl ?? null,
        defaultModel: getLocalAgentModelSelection(config),
        deletedAt: nextDeletedAt,
        updatedAt: Math.max(Date.now(), currentRuntime.updatedAt + 1)
      })
      .where(eq(runtimes.id, runtimeId))
      .returning()
      .get()

    if (nextProvider.id !== currentProvider.id) this.pruneUnreferencedTx(tx)

    const next = rowToLocalRuntime(updatedRuntime, nextProvider)
    const affectedAgentIds = this.listBoundAgentIdsTx(tx, runtimeId)
    return {
      runtime: next,
      previous,
      affectedAgentIds,
      providerChanged: nextProvider.id !== currentProvider.id,
      enabledChanged: next.enabled !== previous.enabled
    }
  }

  deleteRuntimeTx(tx: WriteDb, runtimeId: string): LocalRuntimeDeleteResult {
    const existing = this.getRuntimeRowTx(tx, runtimeId, { includeDeleted: true })
    if (!existing) return { deleted: false, softDeleted: false, affectedAgentIds: [] }
    if (existing.runtime.presetId != null) {
      throw DataApiErrorFactory.invalidOperation(
        'delete local runtime',
        'Preset runtimes cannot be deleted; disable them instead'
      )
    }

    const affectedAgentIds = this.listBoundAgentIdsTx(tx, runtimeId)
    if (affectedAgentIds.length === 0) {
      tx.delete(runtimes).where(eq(runtimes.id, runtimeId)).run()
      this.pruneUnreferencedTx(tx)
      return { deleted: true, softDeleted: false, affectedAgentIds: [] }
    }

    const now = Date.now()
    tx.update(runtimes)
      .set({ enabled: false, deletedAt: now, updatedAt: Math.max(now, existing.runtime.updatedAt + 1) })
      .where(eq(runtimes.id, runtimeId))
      .run()
    return { deleted: true, softDeleted: true, affectedAgentIds }
  }

  // ── Agent binding mutations ────────────────────────────────────────────────

  setAgentBindingTx(tx: WriteDb, agentId: string, patch: LocalAgentBindingPatch): LocalAgentRuntime {
    const existing = this.bindingRows(tx, [agentId])[0]
    const runtimeId = patch.runtimeId ?? existing?.binding.runtimeId
    if (!runtimeId) {
      throw DataApiErrorFactory.invalidOperation('save local binding', 'Local agents require a runtimeId')
    }
    const target = this.getRuntimeRowTx(tx, runtimeId, { includeDeleted: true })
    if (!target) throw DataApiErrorFactory.notFound('Local runtime', runtimeId)
    if (!existing && (!target.runtime.enabled || target.runtime.deletedAt !== null)) {
      throw DataApiErrorFactory.invalidOperation('create local agent', 'The selected local runtime is disabled')
    }

    const enabled = patch.enabled ?? existing?.binding.enabled ?? true
    const browserControl = Object.hasOwn(patch, 'browserControl')
      ? (patch.browserControl ?? null)
      : (existing?.binding.browserControl ?? null)

    const modelExplicitlyPatched =
      Object.hasOwn(patch, 'nativeModel') ||
      Object.hasOwn(patch, 'sourceModelId') ||
      Object.hasOwn(patch, 'sourceModelViaGateway')

    let model: LocalAgentModelSelection | null = existing?.binding.model ?? null
    if (modelExplicitlyPatched) {
      const hasCherry = Boolean(patch.sourceModelId) || Boolean(patch.sourceModelViaGateway)
      if (Boolean(patch.sourceModelViaGateway) !== Boolean(patch.sourceModelId)) {
        throw DataApiErrorFactory.invalidOperation('save local model', 'Invalid Cherry model selection')
      }
      if (patch.sourceModelId && patch.nativeModel) {
        throw DataApiErrorFactory.invalidOperation('save local model', 'Select one model source')
      }
      if (hasCherry && patch.sourceModelId) {
        model = { kind: 'cherry', modelId: patch.sourceModelId }
      } else if (patch.nativeModel) {
        model = { kind: 'native', modelId: patch.nativeModel }
      } else if (patch.nativeModel === null && patch.sourceModelId == null && patch.sourceModelViaGateway == null) {
        // Explicit null clears per-agent override back to runtime default.
        model = null
      } else {
        model = { kind: 'native-default' }
      }
    }

    const binding: AgentProviderBindingRow = {
      agentId,
      runtimeId: target.runtime.id,
      enabled,
      browserControl,
      model
    }
    tx.insert(bindings).values(binding).onConflictDoUpdate({ target: bindings.agentId, set: binding }).run()
    return bindingConfiguration(binding, target.runtime, target.provider)
  }

  clearGatewayModelsTx(tx: Pick<DbType, 'update'>, modelIds: readonly string[]): void {
    if (modelIds.length === 0) return
    tx.update(bindings)
      .set({ model: { kind: 'native-default' } })
      .where(
        and(
          isNotNull(bindings.model),
          sql`json_valid(${bindings.model})`,
          sql`json_extract(${bindings.model}, '$.kind') = 'cherry'`,
          inArray(sql`json_extract(${bindings.model}, '$.modelId')`, modelIds)
        )
      )
      .run()
    tx.update(runtimes)
      .set({ defaultModel: { kind: 'native-default' } })
      .where(
        and(
          sql`json_valid(${runtimes.defaultModel})`,
          sql`json_extract(${runtimes.defaultModel}, '$.kind') = 'cherry'`,
          inArray(sql`json_extract(${runtimes.defaultModel}, '$.modelId')`, modelIds)
        )
      )
      .run()
  }

  /**
   * Reconcile DeepSeek Harness agents against their effective launch environment
   * (runtime provider + agent `configuration.env_vars`), clearing any persisted Cherry
   * gateway binding that no longer runs on the managed default ACP profile.
   */
  reconcileDeepSeekHarnessGatewayTx(
    tx: Pick<DbType, 'select' | 'update'>,
    agentIds: readonly string[]
  ): { ineligibleAgentIds: string[]; clearedBindingAgentIds: string[] } {
    const uniqueIds = [...new Set(agentIds)]
    if (uniqueIds.length === 0) return { ineligibleAgentIds: [], clearedBindingAgentIds: [] }
    const rows = this.bindingRows(tx, uniqueIds)
    const ineligibleAgentIds: string[] = []
    const clearedBindingAgentIds: string[] = []
    const ineligibleRuntimeIds = new Set<string>()
    for (const row of rows) {
      if (row.provider.presetId !== CodeCli.DEEPSEEK_HARNESS) continue
      const providerConfig = providerConfiguration(row.provider)
      const effectiveEnv = mergeEnvironment(providerConfig.env, extractProfileEnvVars(row.configuration))
      if (!supportsManagedDeepSeekHarnessGateway(providerConfig)) {
        if (LocalAgentModelSelectionSchema.parse(row.runtime.defaultModel).kind === 'cherry') {
          ineligibleRuntimeIds.add(row.runtime.id)
        }
      }
      if (supportsManagedDeepSeekHarnessGateway({ ...providerConfig, env: effectiveEnv })) continue
      ineligibleAgentIds.push(row.binding.agentId)
      if (row.binding.model && LocalAgentModelSelectionSchema.parse(row.binding.model).kind === 'cherry') {
        clearedBindingAgentIds.push(row.binding.agentId)
      }
    }
    if (clearedBindingAgentIds.length > 0) {
      tx.update(bindings)
        .set({ model: { kind: 'native-default' } })
        .where(inArray(bindings.agentId, clearedBindingAgentIds))
        .run()
    }
    if (ineligibleRuntimeIds.size > 0) {
      tx.update(runtimes)
        .set({ defaultModel: { kind: 'native-default' } })
        .where(inArray(runtimes.id, [...ineligibleRuntimeIds]))
        .run()
    }
    return { ineligibleAgentIds, clearedBindingAgentIds }
  }

  /**
   * Prunes soft-deleted runtimes with zero bindings and provider snapshots with no runtime or
   * session-context references.
   */
  pruneUnreferencedTx(tx: Pick<DbOrTx, 'select' | 'delete'>): void {
    tx.delete(runtimes)
      .where(
        and(
          isNotNull(runtimes.deletedAt),
          notExists(tx.select({ id: bindings.agentId }).from(bindings).where(eq(bindings.runtimeId, runtimes.id)))
        )
      )
      .run()
    tx.delete(providers)
      .where(
        and(
          notExists(tx.select({ id: runtimes.id }).from(runtimes).where(eq(runtimes.currentProviderId, providers.id))),
          notExists(tx.select({ id: contexts.id }).from(contexts).where(eq(contexts.localProviderId, providers.id)))
        )
      )
      .run()
  }

  // ── Internal helpers ───────────────────────────────────────────────────────

  private getRuntimeRowTx(tx: ReadDb, runtimeId: string, options?: { includeDeleted?: boolean }) {
    const conditions = [eq(runtimes.id, runtimeId)]
    if (!options?.includeDeleted) conditions.push(isNull(runtimes.deletedAt))
    return tx
      .select({ runtime: runtimes, provider: providers })
      .from(runtimes)
      .innerJoin(providers, eq(providers.id, runtimes.currentProviderId))
      .where(and(...conditions))
      .limit(1)
      .get()
  }

  private bindingRows(tx: ReadDb, agentIds: string[]) {
    if (!agentIds.length) return []
    return tx
      .select({
        binding: bindings,
        runtime: runtimes,
        provider: providers,
        configuration: agents.configuration
      })
      .from(bindings)
      .innerJoin(runtimes, eq(runtimes.id, bindings.runtimeId))
      .innerJoin(providers, eq(providers.id, runtimes.currentProviderId))
      .leftJoin(agents, eq(agents.id, bindings.agentId))
      .where(inArray(bindings.agentId, agentIds))
      .all()
  }

  private getProviderTx(tx: ReadDb, providerId: string) {
    return tx.select().from(providers).where(eq(providers.id, providerId)).get()
  }
}

export const agentProviderService = new AgentProviderService()
