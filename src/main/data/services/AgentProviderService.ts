import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import { and, asc, eq, inArray, isNull, ne, notExists, sql } from 'drizzle-orm'

import { application } from '@application'
import { agentTable as agents } from '@data/db/schemas/agent'
import { agentProviderBindingTable as bindings, agentProviderTable as providers } from '@data/db/schemas/agentProvider'
import { agentSessionContextTable as contexts } from '@data/db/schemas/agentSessionContext'
import type { DbType } from '@data/db/types'
import { mergeEnvironment } from '@main/utils/env'
import {
  getLocalAgentModelSelection,
  type LocalAgentAccount,
  LocalAgentAccountSchema,
  LocalAgentModelSelectionSchema,
  type LocalAgentRuntime,
  localAgentModelConfig,
  StoredLocalAgentConfigurationSchema
} from '@shared/ai/localAgent'
import { supportsManagedDeepSeekHarnessGateway } from '@shared/ai/localAgentModel'
import { DataApiErrorFactory, toDataApiError } from '@shared/data/api/errors'
import type { UpdateAgentDto } from '@shared/data/api/schemas/agents'
import { getLocalAgentPreset } from '@shared/data/presets/localAgents'
import { CodeCli } from '@shared/types/codeCli'
import { isSensitiveKey } from '@shared/utils/redaction'

export type LocalAgentBindingPatch = NonNullable<UpdateAgentDto['localRuntime']> & {
  account?: LocalAgentAccount | null
  encryptedEnv?: string | null
}
export type LocalAgentProviderPrecondition = Pick<LocalAgentRuntime, 'providerId'> & {
  encryptedEnv: string | null
}
export interface SetLocalBindingOptions {
  isCustomLocal?: boolean
}
export interface SetLocalBindingResult {
  runtime: LocalAgentRuntime
  cascadedAgentIds: string[]
}

type ProviderRow = typeof providers.$inferSelect
type BindingRow = typeof bindings.$inferSelect
type ReadDb = Pick<DbType, 'select'>

function isCustomLocalConfiguration(configuration: unknown): boolean {
  return Boolean(
    configuration &&
    typeof configuration === 'object' &&
    !Array.isArray(configuration) &&
    (configuration as { local_profile?: unknown }).local_profile === true
  )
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

function providerConfiguration(provider: ProviderRow) {
  return {
    presetId: provider.presetId ?? undefined,
    executableOverride: provider.executable ?? undefined,
    args: provider.args ?? [],
    env: provider.env ?? {},
    account: provider.account ? LocalAgentAccountSchema.parse(provider.account) : undefined
  }
}

function bindingConfiguration(
  binding: BindingRow,
  provider: ProviderRow,
  effectiveEnabled = binding.enabled
): LocalAgentRuntime {
  return {
    ...providerConfiguration(provider),
    ...localAgentModelConfig(LocalAgentModelSelectionSchema.parse(binding.model)),
    enabled: effectiveEnabled,
    browserControl: binding.browserControl ?? undefined,
    providerId: binding.providerId,
    providerCatalogFingerprint: createHash('sha256')
      .update(JSON.stringify([provider.id, provider.encryptedEnv, provider.account]))
      .digest('base64url')
  }
}

function assertNoCustomLocalProviderMutations(patch: LocalAgentBindingPatch): void {
  if (
    patch.executableOverride !== undefined ||
    Boolean(patch.clearEnvironment?.length) ||
    patch.account !== undefined ||
    patch.encryptedEnv !== undefined ||
    Boolean(patch.args?.length) ||
    Boolean(patch.env && Object.keys(patch.env).length > 0)
  ) {
    throw DataApiErrorFactory.invalidOperation(
      'save local binding',
      'Custom local agents cannot modify shared provider launch or account settings'
    )
  }
}

class AgentProviderService {
  getBinding(agentId: string) {
    return this.getBindingTx(application.get('DbService').getDb(), agentId)
  }

  getBindingTx(tx: ReadDb, agentId: string): (LocalAgentRuntime & LocalAgentProviderPrecondition) | undefined {
    const row = this.bindingRows(tx, [agentId])[0]
    return row
      ? {
          ...bindingConfiguration(row.binding, row.provider, row.effectiveEnabled),
          encryptedEnv: row.provider.encryptedEnv
        }
      : undefined
  }

  getProjection(agentId: string): LocalAgentRuntime | undefined {
    return this.getProjectionTx(application.get('DbService').getDb(), agentId)
  }

  getProjectionTx(tx: ReadDb, agentId: string): LocalAgentRuntime | undefined {
    const row = this.bindingRows(tx, [agentId])[0]
    return row ? bindingConfiguration(row.binding, row.provider, row.effectiveEnabled) : undefined
  }

  isEnabledTx(tx: ReadDb, agentId: string): boolean {
    return this.getProjectionTx(tx, agentId)?.enabled === true
  }

  getProjectionsTx(tx: ReadDb, agentIds: string[]): Map<string, LocalAgentRuntime> {
    return new Map(
      this.bindingRows(tx, agentIds).map(({ binding, provider, effectiveEnabled }) => [
        binding.agentId,
        bindingConfiguration(binding, provider, effectiveEnabled)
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

  findReusablePresetProviderId(presetId: string): string | undefined {
    return this.findReusablePresetProviderIdTx(application.get('DbService').getDb(), presetId)
  }

  findReusablePresetProviderIdTx(tx: ReadDb, presetId: string): string | undefined {
    return tx
      .select({ id: providers.id })
      .from(providers)
      .innerJoin(bindings, eq(bindings.providerId, providers.id))
      .where(eq(providers.presetId, presetId))
      .orderBy(asc(providers.id))
      .limit(1)
      .get()?.id
  }

  listSiblingAgentIdsByProviderTx(tx: ReadDb, providerId: string, excludeAgentId?: string): string[] {
    return tx
      .select({ agentId: bindings.agentId, configuration: agents.configuration })
      .from(bindings)
      .innerJoin(agents, eq(agents.id, bindings.agentId))
      .where(
        excludeAgentId
          ? and(eq(bindings.providerId, providerId), ne(bindings.agentId, excludeAgentId))
          : eq(bindings.providerId, providerId)
      )
      .orderBy(asc(bindings.agentId))
      .all()
      .filter((row) => isCustomLocalConfiguration(row.configuration))
      .map((row) => row.agentId)
  }

  listActiveCustomProfileIdsByProviderTx(tx: ReadDb, providerId: string, excludeAgentId?: string): string[] {
    return tx
      .select({ agentId: bindings.agentId, configuration: agents.configuration })
      .from(bindings)
      .innerJoin(agents, eq(agents.id, bindings.agentId))
      .where(
        and(
          eq(bindings.providerId, providerId),
          isNull(agents.deletedAt),
          ...(excludeAgentId ? [ne(bindings.agentId, excludeAgentId)] : [])
        )
      )
      .orderBy(asc(bindings.agentId))
      .all()
      .filter((row) => isCustomLocalConfiguration(row.configuration))
      .map((row) => row.agentId)
  }

  isPresetProviderTx(tx: ReadDb, providerId: string): boolean {
    return (
      tx.select({ presetId: providers.presetId }).from(providers).where(eq(providers.id, providerId)).get()?.presetId !=
      null
    )
  }

  hasAnyBaseAgentByProviderTx(tx: ReadDb, providerId: string): boolean {
    return tx
      .select({ configuration: agents.configuration })
      .from(bindings)
      .innerJoin(agents, eq(agents.id, bindings.agentId))
      .where(eq(bindings.providerId, providerId))
      .all()
      .some((row) => !isCustomLocalConfiguration(row.configuration))
  }

  setBindingTx(
    tx: Pick<DbType, 'select' | 'insert' | 'update' | 'delete'>,
    agentId: string,
    patch: LocalAgentBindingPatch,
    expected?: LocalAgentProviderPrecondition,
    options?: SetLocalBindingOptions
  ): LocalAgentRuntime {
    return this.setBindingWithCascadeTx(tx, agentId, patch, expected, options).runtime
  }

  setBindingWithCascadeTx(
    tx: Pick<DbType, 'select' | 'insert' | 'update' | 'delete'>,
    agentId: string,
    patch: LocalAgentBindingPatch,
    expected?: LocalAgentProviderPrecondition,
    options?: SetLocalBindingOptions
  ): SetLocalBindingResult {
    const isCustomLocal = options?.isCustomLocal === true
    if (isCustomLocal) assertNoCustomLocalProviderMutations(patch)

    const { providerId, account, clearEnvironment, encryptedEnv, ...fields } = patch
    const existing = this.bindingRows(tx, [agentId])[0]
    if (
      expected &&
      (existing?.provider.id !== expected.providerId || existing.provider.encryptedEnv !== expected.encryptedEnv)
    ) {
      throw DataApiErrorFactory.conflict('Local agent connection changed during sign-in', 'Agent provider')
    }
    const selected = providerId ? this.getProviderTx(tx, providerId) : existing?.provider
    if (providerId && !selected) throw DataApiErrorFactory.notFound('Agent provider', providerId)
    if (isCustomLocal && !selected) {
      throw DataApiErrorFactory.invalidOperation(
        'save local binding',
        'Custom local agents require an existing provider'
      )
    }
    if (isCustomLocal && !existing && selected) {
      const providerActive = this.activeBaseProviderIds(tx, [selected.id]).has(selected.id)
      if (!providerActive) {
        throw DataApiErrorFactory.invalidOperation('create local agent', 'The selected local runtime is disabled')
      }
    }

    const current = selected ? providerConfiguration(selected) : undefined
    if (Object.keys(fields.env ?? {}).some(isSensitiveKey) || clearEnvironment?.some(isSensitiveKey)) {
      throw DataApiErrorFactory.invalidOperation(
        'save local settings',
        'Protected environment requires the local Agent settings command'
      )
    }
    const env = isCustomLocal ? { ...current?.env } : { ...(fields.env ?? current?.env) }
    if (!isCustomLocal) {
      for (const key of clearEnvironment ?? []) delete env[key]
    }
    // Only new custom profiles inherit defaults from their base; recreating a preset uses request/default policy.
    const templateBinding = existing
      ? selected?.id === existing.provider.id
        ? existing.binding
        : undefined
      : isCustomLocal && selected
        ? this.selectTemplateBindingTx(tx, selected.id, agentId)
        : undefined
    const previousModel = templateBinding ? localAgentModelConfig(templateBinding.model) : {}
    const validation = StoredLocalAgentConfigurationSchema.safeParse({
      presetId: current?.presetId,
      executableOverride: current?.executableOverride,
      ...previousModel,
      browserControl: existing?.binding.browserControl ?? templateBinding?.browserControl ?? undefined,
      ...fields,
      ...(isCustomLocal
        ? {
            presetId: current?.presetId,
            executableOverride: current?.executableOverride
          }
        : {}),
      args: isCustomLocal ? (current?.args ?? []) : (fields.args ?? current?.args ?? []),
      enabled: fields.enabled ?? existing?.binding.enabled ?? false,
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

    let provider = selected
    let cascadedAgentIds: string[] = []
    if (!isCustomLocal) {
      const preset = getLocalAgentPreset(config.presetId)
      const args =
        !config.executableOverride && preset && isDeepStrictEqual(config.args, preset.args) ? [] : config.args
      const entries = Object.entries(env).filter(([key, value]) => preset?.env?.[key] !== value)
      const ordinaryEnv = Object.fromEntries(entries)
      const launch = {
        presetId: config.presetId ?? null,
        executable: config.executableOverride ?? null,
        args: args.length ? args : null,
        env: entries.length ? ordinaryEnv : null
      }
      const launchUnchanged =
        selected &&
        isDeepStrictEqual(launch, {
          presetId: selected.presetId,
          executable: selected.executable,
          args: selected.args,
          env: selected.env
        })
      const sameTarget =
        config.presetId === current?.presetId && config.executableOverride === current?.executableOverride
      const nextEncryptedEnv =
        encryptedEnv === undefined ? (sameTarget ? (selected?.encryptedEnv ?? null) : null) : encryptedEnv
      const launchChanged = !launchUnchanged || nextEncryptedEnv !== selected?.encryptedEnv
      const previousAccount = selected?.account ?? null
      const launchAccount = sameTarget && previousAccount ? { methodId: previousAccount.methodId } : null
      const nextAccount: LocalAgentAccount | null =
        account === undefined ? (launchChanged ? launchAccount : previousAccount) : account
      const accountChanged = !isDeepStrictEqual(selected?.account ?? null, nextAccount)
      const signingIn = expected && sameTarget && account !== undefined
      const providerValues = { ...launch, encryptedEnv: nextEncryptedEnv, account: nextAccount }
      if (!provider || (!launchUnchanged && !signingIn)) {
        provider = tx.insert(providers).values(providerValues).returning().get()
      } else if (launchChanged || accountChanged) {
        provider = tx.update(providers).set(providerValues).where(eq(providers.id, provider.id)).returning().get()
      }
      const priorProviderId =
        existing?.provider.id ?? (config.presetId && selected?.presetId === config.presetId ? selected.id : undefined)
      if (priorProviderId && priorProviderId !== provider.id) {
        const siblingIds = this.listSiblingAgentIdsByProviderTx(tx, priorProviderId, agentId)
        if (siblingIds.length > 0) {
          tx.update(bindings).set({ providerId: provider.id }).where(inArray(bindings.agentId, siblingIds)).run()
        }
        cascadedAgentIds = siblingIds
      } else if (launchChanged || accountChanged || existing?.binding.enabled !== config.enabled) {
        cascadedAgentIds = this.listSiblingAgentIdsByProviderTx(tx, provider.id, agentId)
      }
    }

    const resolvedProvider = provider!
    const binding = {
      agentId,
      providerId: resolvedProvider.id,
      enabled: config.enabled,
      browserControl: config.browserControl ?? null,
      model: getLocalAgentModelSelection(config)
    }
    tx.insert(bindings).values(binding).onConflictDoUpdate({ target: bindings.agentId, set: binding }).run()
    const replacedProviderId =
      existing?.provider.id ?? (config.presetId && selected?.presetId === config.presetId ? selected.id : undefined)
    if (replacedProviderId && replacedProviderId !== resolvedProvider.id) this.pruneUnreferencedTx(tx)

    const effectiveEnabled = isCustomLocal
      ? config.enabled && this.activeBaseProviderIds(tx, [resolvedProvider.id]).has(resolvedProvider.id)
      : config.enabled
    return {
      runtime: bindingConfiguration(binding, resolvedProvider, effectiveEnabled),
      cascadedAgentIds
    }
  }

  clearGatewayModelsTx(tx: Pick<DbType, 'update'>, modelIds: readonly string[]): void {
    tx.update(bindings)
      .set({ model: { kind: 'native-default' } })
      .where(
        and(
          sql`json_valid(${bindings.model})`,
          sql`json_extract(${bindings.model}, '$.kind') = 'cherry'`,
          inArray(sql`json_extract(${bindings.model}, '$.modelId')`, modelIds)
        )
      )
      .run()
  }

  /**
   * Reconcile DeepSeek Harness agents against their effective launch environment
   * (shared provider + profile `configuration.env_vars`), clearing any persisted Cherry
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
    for (const row of rows) {
      if (row.provider.presetId !== CodeCli.DEEPSEEK_HARNESS) continue
      const providerConfig = providerConfiguration(row.provider)
      const effectiveEnv = mergeEnvironment(providerConfig.env, extractProfileEnvVars(row.configuration))
      if (supportsManagedDeepSeekHarnessGateway({ ...providerConfig, env: effectiveEnv })) continue
      ineligibleAgentIds.push(row.binding.agentId)
      if (LocalAgentModelSelectionSchema.parse(row.binding.model).kind === 'cherry') {
        clearedBindingAgentIds.push(row.binding.agentId)
      }
    }
    if (clearedBindingAgentIds.length > 0) {
      tx.update(bindings)
        .set({ model: { kind: 'native-default' } })
        .where(inArray(bindings.agentId, clearedBindingAgentIds))
        .run()
    }
    return { ineligibleAgentIds, clearedBindingAgentIds }
  }

  /** Deletes connections no Agent binds and no session context resumes, with their protected environment. */
  pruneUnreferencedTx(tx: Pick<DbType, 'select' | 'delete'>): void {
    tx.delete(providers)
      .where(
        and(
          notExists(tx.select({ id: bindings.agentId }).from(bindings).where(eq(bindings.providerId, providers.id))),
          notExists(tx.select({ id: contexts.id }).from(contexts).where(eq(contexts.localProviderId, providers.id)))
        )
      )
      .run()
  }

  private selectTemplateBindingTx(tx: ReadDb, providerId: string, excludeAgentId: string): BindingRow | undefined {
    const row = tx
      .select({ binding: bindings })
      .from(bindings)
      .innerJoin(agents, eq(agents.id, bindings.agentId))
      .where(
        and(
          eq(bindings.providerId, providerId),
          ne(bindings.agentId, excludeAgentId),
          sql`coalesce(json_extract(${agents.configuration}, '$.local_profile'), 0) != 1`
        )
      )
      .orderBy(
        sql`CASE WHEN ${agents.deletedAt} IS NULL THEN 0 ELSE 1 END`,
        asc(agents.createdAt),
        asc(bindings.agentId)
      )
      .limit(1)
      .get()
    return row?.binding
  }

  private activeBaseProviderIds(tx: ReadDb, providerIds: readonly string[]): Set<string> {
    if (providerIds.length === 0) return new Set()
    const rows = tx
      .select({ providerId: bindings.providerId, configuration: agents.configuration })
      .from(bindings)
      .innerJoin(agents, eq(agents.id, bindings.agentId))
      .where(
        and(
          inArray(bindings.providerId, [...new Set(providerIds)]),
          eq(bindings.enabled, true),
          isNull(agents.deletedAt)
        )
      )
      .all()

    // A retained provider can outlive its last base through a profile or historical session.
    return new Set(rows.filter((row) => !isCustomLocalConfiguration(row.configuration)).map((row) => row.providerId))
  }

  private bindingRows(tx: ReadDb, agentIds: string[]) {
    if (!agentIds.length) return []
    const rows = tx
      .select({ binding: bindings, provider: providers, configuration: agents.configuration })
      .from(bindings)
      .innerJoin(providers, eq(providers.id, bindings.providerId))
      .leftJoin(agents, eq(agents.id, bindings.agentId))
      .where(inArray(bindings.agentId, agentIds))
      .all()
    if (!rows.length) return []
    const activeBases = this.activeBaseProviderIds(
      tx,
      rows.filter((row) => isCustomLocalConfiguration(row.configuration)).map((row) => row.provider.id)
    )
    return rows.map((row) => {
      const isCustom = isCustomLocalConfiguration(row.configuration)
      const effectiveEnabled = row.binding.enabled && (!isCustom || activeBases.has(row.provider.id))
      return {
        binding: row.binding,
        provider: row.provider,
        configuration: row.configuration,
        effectiveEnabled
      }
    })
  }

  private getProviderTx(tx: ReadDb, providerId: string) {
    return tx.select().from(providers).where(eq(providers.id, providerId)).get()
  }
}

export const agentProviderService = new AgentProviderService()
