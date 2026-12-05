import { isDeepStrictEqual } from 'node:util'

import { and, eq, inArray, isNotNull, notExists } from 'drizzle-orm'

import { application } from '@application'
import {
  agentProviderAuthorizationTable as authorizations,
  agentProviderBindingTable as bindings,
  agentProviderTable as providers
} from '@data/db/schemas/agentProvider'
import { agentSessionContextTable as contexts } from '@data/db/schemas/agentSessionContext'
import type { DbType } from '@data/db/types'
import {
  getLocalAgentModelSelection,
  type LocalAgentAccount,
  type LocalAgentConfiguration,
  LocalAgentAccountSchema,
  LocalAgentModelSelectionSchema,
  type LocalAgentRuntime,
  localAgentModelConfig,
  StoredLocalAgentConfigurationSchema
} from '@shared/ai/localAgent'
import { DataApiErrorFactory, toDataApiError } from '@shared/data/api/errors'
import type { UpdateAgentDto } from '@shared/data/api/schemas/agents'
import { getLocalAgentPreset } from '@shared/data/presets/localAgents'
import { isSensitiveKey } from '@shared/utils/redaction'

export const CLI_MANAGED_AUTHORIZATION = Symbol('cli-managed-authorization')

export type LocalAgentBindingPatch = NonNullable<UpdateAgentDto['localRuntime']> & {
  account?: LocalAgentAccount | null
  encryptedEnv?: string | null | typeof CLI_MANAGED_AUTHORIZATION
}
export type LocalAgentProviderPrecondition = Pick<LocalAgentRuntime, 'providerId'> & {
  encryptedEnv: string | null | undefined
  providerUpdatedAt?: number
}

type ProviderRow = typeof providers.$inferSelect
type BindingRow = typeof bindings.$inferSelect
type ReadDb = Pick<DbType, 'select'>

type LaunchConfig = Pick<LocalAgentConfiguration, 'presetId' | 'executableOverride' | 'args' | 'env'>

export function localAgentLaunchValues(config: LaunchConfig) {
  const preset = getLocalAgentPreset(config.presetId)
  const executable = config.executableOverride?.trim()
  const args = !executable && preset && isDeepStrictEqual(config.args, preset.args) ? [] : config.args
  const entries = Object.entries(config.env).filter(([key, value]) => preset?.env?.[key] !== value)
  return {
    presetId: config.presetId ?? null,
    executable: executable ?? null,
    args: args.length ? args : null,
    env: entries.length ? Object.fromEntries(entries) : null
  }
}

export function localAgentLaunchMatches(launch: ReturnType<typeof localAgentLaunchValues>, saved: LaunchConfig) {
  return (
    launch.presetId === (saved.presetId ?? null) &&
    launch.executable === (saved.executableOverride ?? null) &&
    isDeepStrictEqual(launch.args ?? [], saved.args) &&
    isDeepStrictEqual(launch.env ?? {}, saved.env)
  )
}

export function localAgentAccountMatches(
  current: LocalAgentAccount | null | undefined,
  next: LocalAgentAccount | null | undefined
): boolean {
  if (next === undefined) return true
  return (
    !!current?.accountId &&
    current.accountId === next?.accountId &&
    (next?.profileRef === undefined || next.profileRef === current.profileRef)
  )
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
  encryptedEnv: string | null | undefined
): LocalAgentRuntime {
  return {
    ...providerConfiguration(provider),
    ...localAgentModelConfig(LocalAgentModelSelectionSchema.parse(binding.model)),
    enabled: binding.enabled,
    browserControl: binding.browserControl ?? undefined,
    providerId: binding.providerId,
    authorizationStatus: encryptedEnv === undefined ? undefined : encryptedEnv === null ? 'cleared' : 'saved'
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
          ...bindingConfiguration(row.binding, row.provider, row.authorization?.encryptedEnv),
          encryptedEnv: row.authorization?.encryptedEnv,
          providerUpdatedAt: row.provider.updatedAt
        }
      : undefined
  }

  isEnabledTx(tx: ReadDb, agentId: string): boolean {
    return (
      tx.select({ enabled: bindings.enabled }).from(bindings).where(eq(bindings.agentId, agentId)).get()?.enabled ===
      true
    )
  }

  getProjectionsTx(tx: ReadDb, agentIds: string[]): Map<string, LocalAgentRuntime> {
    return new Map(
      this.bindingRows(tx, agentIds).map(({ binding, provider, authorization }) => [
        binding.agentId,
        bindingConfiguration(binding, provider, authorization?.encryptedEnv)
      ])
    )
  }

  getProviderConfiguration(providerId: string) {
    return this.getProviderConfigurationTx(application.get('DbService').getDb(), providerId)
  }

  getProviderConfigurationTx(tx: ReadDb, providerId: string) {
    const row = this.getProviderTx(tx, providerId)
    return (
      row && {
        ...providerConfiguration(row.provider),
        encryptedEnv: row.authorization?.encryptedEnv,
        providerUpdatedAt: row.provider.updatedAt
      }
    )
  }

  setBindingTx(
    tx: Pick<DbType, 'select' | 'insert' | 'update' | 'delete'>,
    agentId: string,
    patch: LocalAgentBindingPatch,
    expected?: LocalAgentProviderPrecondition
  ): LocalAgentRuntime {
    const { providerId, account, clearEnvironment, encryptedEnv, ...fields } = patch
    const existing = this.bindingRows(tx, [agentId])[0]
    if (
      expected &&
      (existing?.provider.id !== expected.providerId ||
        existing.authorization?.encryptedEnv !== expected.encryptedEnv ||
        (expected.providerUpdatedAt !== undefined && existing.provider.updatedAt !== expected.providerUpdatedAt))
    ) {
      throw DataApiErrorFactory.conflict('Local agent connection changed during sign-in', 'Agent provider')
    }
    const selection = providerId ? this.getProviderTx(tx, providerId) : existing
    if (providerId && !selection) throw DataApiErrorFactory.notFound('Agent provider', providerId)
    const selected = selection?.provider
    const current = selected ? providerConfiguration(selected) : undefined
    if (Object.keys(fields.env ?? {}).some(isSensitiveKey) || clearEnvironment?.some(isSensitiveKey)) {
      throw DataApiErrorFactory.invalidOperation(
        'save local settings',
        'Protected environment requires the local Agent settings command'
      )
    }
    const env = { ...(fields.env ?? current?.env) }
    for (const key of clearEnvironment ?? []) delete env[key]
    const previousModel =
      existing && selected?.id === existing.provider.id ? localAgentModelConfig(existing.binding.model) : {}
    const validation = StoredLocalAgentConfigurationSchema.safeParse({
      presetId: current?.presetId,
      executableOverride: current?.executableOverride,
      ...previousModel,
      browserControl: existing?.binding.browserControl ?? undefined,
      ...fields,
      args: fields.args ?? current?.args ?? [],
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
    const launch = localAgentLaunchValues(config)
    const launchUnchanged = current && localAgentLaunchMatches(launch, current)
    const previousAccount = selected?.account ?? null
    const reuse = selected && launchUnchanged && localAgentAccountMatches(previousAccount, account)
    const sameTarget =
      config.presetId === current?.presetId && config.executableOverride === current?.executableOverride
    const nextAccount =
      account === undefined
        ? reuse
          ? previousAccount
          : sameTarget && previousAccount
            ? { methodId: previousAccount.methodId }
            : null
        : account && {
            ...account,
            ...(launchUnchanged &&
              previousAccount?.profileRef &&
              !account.profileRef && {
                profileRef: previousAccount.profileRef
              }),
            ...(reuse && previousAccount?.accountId && !account.accountId && { accountId: previousAccount.accountId })
          }
    const nextEnvelope = encryptedEnv === CLI_MANAGED_AUTHORIZATION ? undefined : encryptedEnv
    const authorizationChanged = encryptedEnv !== undefined && nextEnvelope !== selection?.authorization?.encryptedEnv
    let provider: ProviderRow
    if (!reuse) {
      provider = tx
        .insert(providers)
        .values({ ...launch, account: nextAccount })
        .returning()
        .get()
    } else if (authorizationChanged || expected || !isDeepStrictEqual(previousAccount, nextAccount)) {
      provider = tx
        .update(providers)
        .set({ account: nextAccount, updatedAt: Math.max(Date.now(), selected.updatedAt + 1) })
        .where(eq(providers.id, selected.id))
        .returning()
        .get()
    } else {
      provider = selected
    }
    if (encryptedEnv === CLI_MANAGED_AUTHORIZATION) {
      tx.delete(authorizations).where(eq(authorizations.providerId, provider.id)).run()
    } else if (encryptedEnv !== undefined && (!reuse || authorizationChanged)) {
      tx.insert(authorizations)
        .values({ providerId: provider.id, encryptedEnv })
        .onConflictDoUpdate({ target: authorizations.providerId, set: { encryptedEnv } })
        .run()
    }

    const binding = {
      agentId,
      providerId: provider.id,
      enabled: config.enabled,
      browserControl: config.browserControl ?? null,
      model: getLocalAgentModelSelection(config)
    }
    tx.insert(bindings).values(binding).onConflictDoUpdate({ target: bindings.agentId, set: binding }).run()
    if (existing && existing.provider.id !== provider.id) this.pruneUnreferencedTx(tx)
    const savedEnvelope = encryptedEnv === undefined && reuse ? selection.authorization?.encryptedEnv : nextEnvelope
    return bindingConfiguration(binding, provider, savedEnvelope)
  }

  clearAuthorization(providerId: string) {
    return application.get('DbService').withWriteTx((tx) => {
      if (!tx.select({ id: providers.id }).from(providers).where(eq(providers.id, providerId)).get()) return undefined
      const cleared =
        tx.update(authorizations).set({ encryptedEnv: null }).where(eq(authorizations.providerId, providerId)).run()
          .changes > 0
      const agentIds = cleared
        ? tx
            .select({ id: bindings.agentId })
            .from(bindings)
            .where(eq(bindings.providerId, providerId))
            .all()
            .map(({ id }) => id)
        : []
      return { cleared, agentIds }
    })
  }

  /** Clears unbound authorization and removes connections with no remaining references. */
  pruneUnreferencedTx(tx: Pick<DbType, 'select' | 'update' | 'delete'>): void {
    tx.update(authorizations)
      .set({ encryptedEnv: null })
      .where(
        and(
          isNotNull(authorizations.encryptedEnv),
          notExists(
            tx.select({ id: bindings.agentId }).from(bindings).where(eq(bindings.providerId, authorizations.providerId))
          )
        )
      )
      .run()
    tx.delete(providers)
      .where(
        and(
          notExists(tx.select({ id: bindings.agentId }).from(bindings).where(eq(bindings.providerId, providers.id))),
          notExists(tx.select({ id: contexts.id }).from(contexts).where(eq(contexts.localProviderId, providers.id)))
        )
      )
      .run()
  }

  private bindingRows(tx: ReadDb, agentIds: string[]) {
    if (!agentIds.length) return []
    return tx
      .select({ binding: bindings, provider: providers, authorization: authorizations })
      .from(bindings)
      .innerJoin(providers, eq(providers.id, bindings.providerId))
      .leftJoin(authorizations, eq(authorizations.providerId, providers.id))
      .where(inArray(bindings.agentId, agentIds))
      .all()
  }

  private getProviderTx(tx: ReadDb, providerId: string) {
    return tx
      .select({ provider: providers, authorization: authorizations })
      .from(providers)
      .leftJoin(authorizations, eq(authorizations.providerId, providers.id))
      .where(eq(providers.id, providerId))
      .get()
  }
}

export const agentProviderService = new AgentProviderService()
