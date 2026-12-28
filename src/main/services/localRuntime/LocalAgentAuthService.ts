import { createHash, randomUUID } from 'node:crypto'

import { shell } from 'electron'

import { application } from '@application'
import type {
  RuntimeAccountResult,
  RuntimeLoginHost,
  RuntimeLoginRequest,
  SubscriptionUsageResult
} from '@cherrystudio/agent-runtime'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { resolveLocalSessionBinding } from '@main/ai/agentSession/localContext'
import {
  logoutLocalAgent,
  readLocalAgentAccount,
  resolveLocalRuntimeAccount
} from '@main/ai/runtime/LocalRuntimeDriver'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import {
  getLocalAgentPreset,
  getLocalRuntimeCapabilities,
  type LocalAgentAccount,
  type LocalAgentConfiguration,
  type LocalAgentRuntime,
  supportsPresetSubscriptionUsage
} from '@shared/ai/localAgent'
import { ErrorCode, isDataApiError } from '@shared/data/api/errors'
import type { WindowId } from '@shared/ipc/types'
import { isSensitiveKey, redactLiteral } from '@shared/utils/redaction'

import { protectLocalAgentEnvironment, resolveLocalAgentCredentials } from '../localAgentCredentials'

const AUTH_TIMEOUT_MS = 300_000
const USAGE_DEADLINE_MS = 30_000
const AVAILABLE_COOLDOWN_MS = 5 * 60_000
// Memory-only negative TTL; never persisted so external config edits recover on restart.
const NEGATIVE_CACHE_TTL_MS = 30 * 60_000
const FAILURE_BACKOFF_BASE_MS = 30_000
const FAILURE_BACKOFF_MAX_MS = 15 * 60_000
const STARTUP_PREWARM_DELAY_MS = 2_000
const STARTUP_PREWARM_CONCURRENCY = 2
const PREWARM_CACHE_KEY = 'local_agent.subscription_usage.prewarm_agents' as const

type UsageSnapshot = SubscriptionUsageResult & { accountEmail?: string }
type AvailableSubscriptionUsage = Extract<UsageSnapshot, { status: 'available' }>
type CachedSubscriptionUsage = {
  owner: string
  agentId: string
  store?: string
  result: UsageSnapshot
  lastAvailable?: AvailableSubscriptionUsage
  updatedAt: number
  expiresAt: number
  failureStreak: number
}
type UsageProbeAttempt = {
  owner: string
  agentId: string
  controller: AbortController
}
type BrowserDecision = Awaited<ReturnType<NonNullable<RuntimeLoginHost['confirmBrowser']>>>
type AuthAttempt = {
  owner: string
  cancel(): Promise<void>
  consent?: { id: string; resolve(decision: BrowserDecision): void }
}

function credentialOwner(config: LocalAgentConfiguration & { providerId?: string }) {
  return config.providerId ?? config.presetId ?? config.executableOverride ?? 'custom-acp'
}

function nativeCredentialStore(config: LocalAgentConfiguration & { account?: LocalAgentAccount }) {
  const preset = getLocalAgentPreset(config.presetId)
  const method = [...(preset?.account?.methods ?? []), ...(preset?.auth?.methods ?? [])].find(
    ({ id }) => id === config.account?.methodId
  )
  if (method?.form === 'api-key' || method?.form === 'cloud') return
  // Cursor browser sign-in always selects the application-wide SDK credentials.
  if (preset?.protocol === 'cursor' && method?.form === 'browser') return preset.id
  if (
    (config.presetId && config.executableOverride) ||
    config.account?.profileRef ||
    Object.keys(config.env).some(
      (key) => isSensitiveKey(key) || /(^|_)(HOME|CONFIG_DIR|PROFILE|USERPROFILE|APPDATA)$/i.test(key)
    )
  )
    return
  return preset?.id ?? (config.executableOverride && `custom-acp:${config.executableOverride}`)
}

function accountId(status: RuntimeAccountResult | undefined) {
  return status?.status === 'signed-in' ? status.account?.id || status.account?.email || undefined : undefined
}

function readSessionAgentId(sessionId: string): string | undefined {
  try {
    return agentSessionService.getById(sessionId).agentId ?? undefined
  } catch (error) {
    if (isDataApiError(error) && error.code === ErrorCode.NOT_FOUND) return undefined
    throw error
  }
}

function subscriptionRouteKey(config: LocalAgentRuntime, activeModel?: string) {
  const env = Object.keys(config.env)
    .sort()
    .map((key) => [key, config.env[key]])
  return createHash('sha256')
    .update(
      JSON.stringify([
        config.providerId,
        config.executableOverride,
        config.args,
        config.account,
        config.sourceModelId,
        activeModel ?? config.nativeModel,
        env
      ])
    )
    .digest('base64url')
}

function redactAuthMessage(message: string, config: LocalAgentConfiguration, secret?: string): string {
  let sanitized = message
  if (secret) sanitized = redactLiteral(sanitized, secret)
  for (const [key, value] of Object.entries(config.env)) {
    if (isSensitiveKey(key)) sanitized = redactLiteral(sanitized, value)
  }
  return sanitized
}

@Injectable('LocalAgentAuthService')
@ServicePhase(Phase.Background)
@DependsOn(['BinaryManager'])
export class LocalAgentAuthService extends BaseService {
  private shutdown = new AbortController()
  private readonly usageRequests = new Map<string, Promise<UsageSnapshot>>()
  private readonly usageAbortControllers = new Map<string, UsageProbeAttempt>()
  private readonly usageCache = new Map<string, CachedSubscriptionUsage>()
  private readonly storeGenerations = new Map<string, number>()
  private readonly accountGenerations = new Map<string, number>()
  private readonly authInvalidated = new Map<string, string | undefined>()
  private readonly agentGenerations = new Map<string, number>()
  private readonly pending = new Map<string, AuthAttempt>()

  protected override onReady(): void {
    const runtimeService = application.get('AgentSessionRuntimeService')
    if (runtimeService?.onTurnTerminal) {
      this.registerDisposable(
        runtimeService.onTurnTerminal((event) => {
          if (event.boundary !== 'turn') return
          const agentId = readSessionAgentId(event.sessionId)
          if (!agentId) return
          this.prewarmSubscriptionUsage(agentId, event.sessionId)
        })
      )
    }

    const startupTimer = setTimeout(() => {
      void this.runStartupPrewarm().catch(() => {})
    }, STARTUP_PREWARM_DELAY_MS)
    startupTimer.unref?.()
    this.registerDisposable(() => clearTimeout(startupTimer))
  }

  async authenticate(
    requestId: string,
    draft: LocalAgentConfiguration,
    methodId: string,
    options?: Omit<RuntimeLoginRequest, 'methodId'>,
    senderId: WindowId | null = null,
    agentId?: string
  ): Promise<LocalAgentAccount> {
    this.shutdown.signal.throwIfAborted()
    const resolved = agentId ? agentProviderService.getBinding(agentId) : undefined
    const saved = resolved && resolveLocalAgentCredentials(resolved)
    if (agentId && (!saved || !agentService.agentExists(agentId))) throw new Error('Local agent is unavailable')
    const preset = getLocalAgentPreset((saved ?? draft).presetId)
    const declaredMethod = preset?.account?.methods?.find(({ id }) => id === methodId)
    const method = declaredMethod ?? preset?.auth?.methods.find(({ id }) => id === methodId)
    const clearEnvironment = declaredMethod?.form === 'browser' ? (declaredMethod.clearEnv ?? []) : []
    const fields =
      method?.form === 'api-key'
        ? [method.apiKey]
        : method?.form === 'cloud'
          ? [method.apiKey, method.project, method.location]
          : []
    const env = { ...(saved ?? draft).env }
    for (const field of fields) {
      if (Object.hasOwn(draft.env, field)) env[field] = draft.env[field]
    }
    for (const field of clearEnvironment) delete env[field]
    const config = { ...(saved ?? draft), env, account: { methodId } }
    const owner = credentialOwner(config)
    const key = JSON.stringify([senderId, requestId])
    if (this.pending.has(key) || [...this.pending.values()].some((attempt) => attempt.owner === owner))
      throw new Error('Authentication is already in progress')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('Authentication timed out')), AUTH_TIMEOUT_MS)
    this.bumpAccountGeneration(owner)
    const attempt: AuthAttempt = {
      owner,
      async cancel() {
        controller.abort(new Error('Authentication cancelled'))
        await work.catch(() => {})
      }
    }
    this.pending.set(key, attempt)
    const work = (async () => {
      await this.run(senderId, requestId, config, { methodId, ...options }, attempt, controller.signal)
      this.invalidateNativeStore(config)
      const account = await resolveLocalRuntimeAccount(config)
      const status = await account
        .readAccount?.(AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]))
        .catch(() => undefined)
      controller.signal.throwIfAborted()
      if (status?.status === 'signed-out') throw new Error('Authentication did not establish a login')
      const identity = accountId(status)
      const region = method?.form === 'cloud' ? env[method.location] : undefined
      const confirmation: LocalAgentAccount = {
        methodId,
        ...(options?.provider && preset?.providerLogin?.id === methodId && { service: options.provider }),
        ...(region && { region }),
        ...(identity && { accountId: identity })
      }
      if (agentId && resolved) {
        const { encryptedEnv, ...localRuntime } = protectLocalAgentEnvironment(
          { env, clearEnvironment: [...clearEnvironment] },
          agentId
        )
        const updated = agentService.updateAgent(
          agentId,
          { localRuntime },
          {
            localAccount: confirmation,
            encryptedLocalEnv: encryptedEnv,
            expectedLocalProvider: { providerId: resolved.providerId, encryptedEnv: resolved.encryptedEnv }
          }
        )
        if (!updated) throw new Error('Local agent is unavailable')
      }
      this.authInvalidated.delete(owner)
      return confirmation
    })()
    try {
      return await work
    } catch (error) {
      const cause = controller.signal.aborted ? controller.signal.reason : error
      throw new Error(
        redactAuthMessage(cause instanceof Error ? cause.message : String(cause), config, options?.secret)
      )
    } finally {
      this.bumpAccountGeneration(owner)
      clearTimeout(timer)
      this.pending.delete(key)
    }
  }

  async logout(draft: LocalAgentConfiguration, agentId?: string): Promise<void> {
    this.shutdown.signal.throwIfAborted()
    const resolved = agentId ? agentProviderService.getBinding(agentId) : undefined
    const saved = resolved && resolveLocalAgentCredentials(resolved)
    if (agentId && (!saved || !agentService.agentExists(agentId))) throw new Error('Local agent is unavailable')
    const config = saved ?? draft
    const owner = credentialOwner(config)
    if ([...this.pending.values()].some((attempt) => attempt.owner === owner))
      throw new Error('Authentication is already in progress')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('Request timed out')), 30_000)
    const key = JSON.stringify(['logout', randomUUID()])
    this.bumpAccountGeneration(owner)
    const attempt: AuthAttempt = {
      owner,
      async cancel() {
        controller.abort(new Error('Authentication cancelled'))
        await work.catch(() => {})
      }
    }
    this.pending.set(key, attempt)
    const work = (async () => {
      await logoutLocalAgent(config, controller.signal)
      this.invalidateNativeStore(config)
      controller.signal.throwIfAborted()
      if (agentId && resolved) {
        const updated = agentService.updateAgent(
          agentId,
          {},
          {
            localAccount: null,
            expectedLocalProvider: { providerId: resolved.providerId, encryptedEnv: resolved.encryptedEnv }
          }
        )
        if (!updated) throw new Error('Local agent is unavailable')
      }
      this.authInvalidated.delete(owner)
    })()
    try {
      await work
    } catch (error) {
      const cause = controller.signal.aborted ? controller.signal.reason : error
      throw new Error(redactAuthMessage(cause instanceof Error ? cause.message : String(cause), config))
    } finally {
      this.bumpAccountGeneration(owner)
      clearTimeout(timer)
      this.pending.delete(key)
    }
  }

  getAccountGeneration(config: LocalAgentConfiguration): number {
    const store = nativeCredentialStore(config)
    return (
      (this.accountGenerations.get(credentialOwner(config)) ?? 0) +
      (store ? (this.storeGenerations.get(store) ?? 0) : 0)
    )
  }

  recordAuthenticationFailure(config: LocalAgentConfiguration): void {
    const owner = credentialOwner(config)
    this.authInvalidated.set(owner, nativeCredentialStore(config))
    this.bumpAccountGeneration(owner)
  }

  clearAuthenticationFailure(config: LocalAgentConfiguration): void {
    this.authInvalidated.delete(credentialOwner(config))
  }

  isAuthenticationInvalidated(config: LocalAgentConfiguration): boolean {
    return this.authInvalidated.has(credentialOwner(config))
  }

  async readAccount(config: LocalAgentConfiguration): Promise<RuntimeAccountResult> {
    if (this.authInvalidated.has(credentialOwner(config))) return { status: 'signed-out' }
    return readLocalAgentAccount(config)
  }

  private invalidateNativeStore(config: LocalAgentConfiguration) {
    const store = nativeCredentialStore(config)
    if (!store) return
    this.storeGenerations.set(store, (this.storeGenerations.get(store) ?? 0) + 1)
    for (const [owner, failedStore] of this.authInvalidated) {
      if (failedStore === store) this.authInvalidated.delete(owner)
    }
    for (const [key, entry] of this.usageCache) {
      if (entry.store !== store) continue
      this.usageCache.delete(key)
      this.broadcastSubscriptionUsage(entry.agentId, { status: 'unavailable' })
    }
  }

  private bumpAccountGeneration(owner: string) {
    this.accountGenerations.set(owner, (this.accountGenerations.get(owner) ?? 0) + 1)
    for (const [key, entry] of this.usageCache) {
      if (entry.owner === owner) this.usageCache.delete(key)
    }
    for (const [key, attempt] of this.usageAbortControllers) {
      if (attempt.owner !== owner) continue
      attempt.controller.abort()
      this.usageAbortControllers.delete(key)
    }
  }

  invalidateAgentSubscriptionUsage(agentId: string) {
    this.agentGenerations.set(agentId, (this.agentGenerations.get(agentId) ?? 0) + 1)
    for (const [key, entry] of this.usageCache) {
      if (entry.agentId === agentId) this.usageCache.delete(key)
    }
    for (const [key, attempt] of this.usageAbortControllers) {
      if (attempt.agentId !== agentId) continue
      attempt.controller.abort()
      this.usageAbortControllers.delete(key)
    }
  }

  prewarmSubscriptionUsage(agentId: string, sessionId?: string): void {
    if (this.shutdown.signal.aborted) return
    void this.readSubscriptionUsage(agentId, sessionId).catch(() => {})
  }

  onLocalAgentEnabled(agentId: string): void {
    this.invalidateAgentSubscriptionUsage(agentId)
    if (!agentService.agentExists(agentId)) return
    const saved = agentProviderService.getBinding(agentId)
    const config = saved && resolveLocalAgentCredentials(saved)
    if (!config || !config.enabled || config.sourceModelViaGateway) return
    this.prewarmSubscriptionUsage(agentId)
  }

  onLocalAgentDisabled(agentId: string): void {
    this.invalidateAgentSubscriptionUsage(agentId)
    this.unmarkPrewarmAgent(agentId)
    this.broadcastSubscriptionUsage(agentId, { status: 'unsupported' })
  }

  private readPrewarmAgents(): Record<string, number> {
    return application.get('CacheService')?.getPersist?.(PREWARM_CACHE_KEY) ?? {}
  }

  private writePrewarmAgents(entries: Record<string, number>): void {
    application.get('CacheService')?.setPersist?.(PREWARM_CACHE_KEY, entries)
  }

  private markPrewarmAgent(agentId: string, observedAt: number): void {
    const current = this.readPrewarmAgents()
    this.writePrewarmAgents({ ...current, [agentId]: observedAt })
  }

  private unmarkPrewarmAgent(agentId: string): void {
    const current = this.readPrewarmAgents()
    if (!Object.hasOwn(current, agentId)) return
    const next = { ...current }
    delete next[agentId]
    this.writePrewarmAgents(next)
  }

  private broadcastSubscriptionUsage(agentId: string, usage: SubscriptionUsageResult): void {
    application.get('IpcApiService')?.broadcast?.('ai.local_agents.subscription_usage_updated', {
      agentId,
      usage
    })
  }

  private async runStartupPrewarm(): Promise<void> {
    if (this.shutdown.signal.aborted) return
    const prewarmAgents = this.readPrewarmAgents()
    const candidateIds = Object.keys(prewarmAgents)
    if (!candidateIds.length) return

    const eligibleIds: string[] = []
    const staleIds: string[] = []
    for (const agentId of candidateIds) {
      if (!agentService.agentExists(agentId)) {
        staleIds.push(agentId)
        continue
      }
      const saved = agentProviderService.getBinding(agentId)
      const config = saved && resolveLocalAgentCredentials(saved)
      if (config && config.enabled && !config.sourceModelViaGateway) {
        eligibleIds.push(agentId)
      } else {
        staleIds.push(agentId)
      }
    }

    if (staleIds.length) {
      const next = { ...prewarmAgents }
      for (const staleId of staleIds) delete next[staleId]
      this.writePrewarmAgents(next)
    }

    let nextIndex = 0
    const workerCount = Math.min(STARTUP_PREWARM_CONCURRENCY, eligibleIds.length)
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (!this.shutdown.signal.aborted && nextIndex < eligibleIds.length) {
          const id = eligibleIds[nextIndex++]
          await this.readSubscriptionUsage(id).catch(() => {})
        }
      })
    )
  }

  private async run(
    senderId: WindowId | null,
    requestId: string,
    config: LocalAgentConfiguration,
    request: RuntimeLoginRequest,
    attempt: AuthAttempt,
    signal: AbortSignal
  ) {
    const account = await resolveLocalRuntimeAccount(config)
    signal.throwIfAborted()
    if (!account.authenticate) throw new Error('Authentication is unavailable')
    await account.authenticate(
      request,
      {
        showPrompt: ({ url, code }) => {
          if (!senderId || signal.aborted) return
          const payload = {
            requestId,
            ...(url && { url: redactAuthMessage(url, config, request.secret) }),
            ...(code && { code: redactAuthMessage(code, config, request.secret) })
          }
          application.get('IpcApiService').send(senderId, 'ai.local_agents.auth_prompt', payload)
        },
        async openBrowser(url) {
          signal.throwIfAborted()
          const protocol = new URL(url).protocol
          if (protocol !== 'https:' && protocol !== 'http:') throw new Error('Invalid login URL')
          if (redactAuthMessage(url, config, request.secret) !== url) throw new Error('Invalid login URL')
          await shell.openExternal(url)
        },
        confirmBrowser: senderId
          ? async ({ url, message }, requestSignal) => {
              const consentSignal = AbortSignal.any([signal, requestSignal])
              if (consentSignal.aborted || attempt.consent) return 'cancel'
              const target = URL.parse(url)
              if (
                !target ||
                (target.protocol !== 'https:' && target.protocol !== 'http:') ||
                target.username ||
                target.password
              )
                throw new Error('Invalid login URL')
              const destination = target.href
              if (redactAuthMessage(destination, config, request.secret) !== destination)
                throw new Error('Invalid login URL')
              const id = randomUUID()
              const { promise, resolve } = Promise.withResolvers<BrowserDecision>()
              const cancel = () => resolve('cancel')
              const ipc = application.get('IpcApiService')
              attempt.consent = { id, resolve }
              consentSignal.addEventListener('abort', cancel, { once: true })
              try {
                ipc.send(senderId, 'ai.local_agents.auth_consent', {
                  requestId,
                  promptId: id,
                  prompt: { url: destination, message: redactAuthMessage(message, config, request.secret) }
                })
                const decision = await promise
                if (consentSignal.aborted) return 'cancel'
                if (decision === 'accept') await shell.openExternal(destination)
                return decision
              } finally {
                consentSignal.removeEventListener('abort', cancel)
                attempt.consent = undefined
                ipc.send(senderId, 'ai.local_agents.auth_consent', { requestId, promptId: id })
              }
            }
          : undefined
      },
      signal
    )
    signal.throwIfAborted()
  }

  async cancel(requestId: string, senderId: WindowId | null = null): Promise<void> {
    await this.pending.get(JSON.stringify([senderId, requestId]))?.cancel()
  }

  respondToBrowserConsent(requestId: string, promptId: string, decision: BrowserDecision, senderId: WindowId | null) {
    const consent = this.pending.get(JSON.stringify([senderId, requestId]))?.consent
    if (consent?.id === promptId) consent.resolve(decision)
  }

  async readSubscriptionUsage(
    agentId: string,
    sessionId?: string,
    options?: { force?: boolean }
  ): Promise<UsageSnapshot> {
    const resolveBinding = () => {
      if (!agentService.agentExists(agentId)) return undefined
      if (!sessionId) {
        const saved = agentProviderService.getBinding(agentId)
        return saved && resolveLocalAgentCredentials(saved)
      }
      if (readSessionAgentId(sessionId) !== agentId) return undefined
      const persisted = resolveLocalSessionBinding(sessionId, agentId)
      if (!persisted) return undefined
      const live = application.get('AgentSessionRuntimeService').getConnectedLocalRuntime(sessionId)
      if (!live) return persisted
      return live.providerId === persisted.providerId ? live : undefined
    }
    const config = resolveBinding()
    if (!config || config.sourceModelViaGateway) return { status: 'unsupported' }
    const sessionInfo = () =>
      sessionId ? application.get('AgentSessionRuntimeService').getLocalSessionView(sessionId).info : undefined
    const info = sessionInfo()
    if (!supportsPresetSubscriptionUsage(config) && !info?.subscriptionUsage) return { status: 'unsupported' }
    const activeModel = info?.activeModel?.id
    if (getLocalRuntimeCapabilities(config.presetId).requiresActiveModelForSubscriptionUsage && !activeModel)
      return { status: 'unsupported' }
    const runtime = activeModel ? { ...config, nativeModel: activeModel } : config
    const owner = credentialOwner(runtime)
    if ([...this.pending.values()].some((attempt) => attempt.owner === owner) || this.shutdown.signal.aborted)
      return { status: 'unavailable' }
    const generation = this.accountGenerations.get(owner)
    const store = nativeCredentialStore(config)
    const storeGeneration = store && this.storeGenerations.get(store)
    const agentGeneration = this.agentGenerations.get(agentId) ?? 0
    const routeKey = subscriptionRouteKey(config, activeModel)
    const key = JSON.stringify([agentId, routeKey, generation, storeGeneration, agentGeneration])
    const existing = this.usageRequests.get(key)
    if (existing) return existing

    const force = options?.force === true
    if (!force) {
      const cached = this.usageCache.get(key)
      if (cached && Date.now() < cached.expiresAt) {
        return cached.result.status === 'unavailable' && cached.lastAvailable ? cached.lastAvailable : cached.result
      }
    }

    const controller = new AbortController()
    const deadline = new AbortController()
    const deadlineTimer = setTimeout(() => deadline.abort(), USAGE_DEADLINE_MS)
    // Shutdown and invalidation discard the probe; a deadline is a settled failure that must
    // still feed backoff and the last available snapshot.
    const cancellation = AbortSignal.any([this.shutdown.signal, controller.signal])
    const signal = AbortSignal.any([cancellation, deadline.signal])
    const cacheOutcome = (result: UsageSnapshot): UsageSnapshot => {
      const settledAt = Date.now()
      const previous = this.usageCache.get(key)
      if (result.status === 'available') {
        this.usageCache.set(key, {
          owner,
          store,
          agentId,
          result,
          lastAvailable: result,
          updatedAt: settledAt,
          expiresAt: settledAt + AVAILABLE_COOLDOWN_MS,
          failureStreak: 0
        })
        this.markPrewarmAgent(agentId, settledAt)
        this.broadcastSubscriptionUsage(agentId, result)
        return result
      }
      if (result.status === 'unsupported' || result.status === 'signed-out') {
        this.usageCache.set(key, {
          owner,
          store,
          agentId,
          result,
          updatedAt: settledAt,
          expiresAt: settledAt + NEGATIVE_CACHE_TTL_MS,
          failureStreak: 0
        })
        this.unmarkPrewarmAgent(agentId)
        if (previous?.lastAvailable) this.broadcastSubscriptionUsage(agentId, result)
        return result
      }
      const failureStreak = (previous?.failureStreak ?? 0) + 1
      const backoffMs = Math.min(FAILURE_BACKOFF_BASE_MS * 2 ** (failureStreak - 1), FAILURE_BACKOFF_MAX_MS)
      this.usageCache.set(key, {
        owner,
        store,
        agentId,
        result,
        lastAvailable: previous?.lastAvailable,
        updatedAt: settledAt,
        expiresAt: settledAt + backoffMs,
        failureStreak
      })
      return !force && previous?.lastAvailable ? previous.lastAvailable : result
    }

    const read = async (): Promise<UsageSnapshot> => {
      let result: UsageSnapshot
      let accountVerification: 'ok' | 'mismatch' | 'inconclusive' = 'ok'
      try {
        const account = await resolveLocalRuntimeAccount(runtime)
        if (!account.readSubscriptionUsage) {
          result = { status: 'unsupported' }
        } else {
          let expectedAccount = config.account?.accountId
          let email: string | undefined
          const verifyAccount = async (): Promise<'match' | 'mismatch' | 'inconclusive' | 'deadline'> => {
            if (!account.readAccount) return expectedAccount ? 'mismatch' : 'match'
            const currentAccount = await account.readAccount(signal).catch(() => undefined)
            const identity = accountId(currentAccount)
            expectedAccount ??= identity
            if (identity === expectedAccount) {
              email = currentAccount?.account?.email
              return 'match'
            }
            if (!currentAccount || currentAccount.status === 'unknown') {
              return deadline.signal.aborted && !cancellation.aborted ? 'deadline' : 'inconclusive'
            }
            return 'mismatch'
          }
          const preCheck = await verifyAccount()
          if (preCheck === 'match') {
            result = await account.readSubscriptionUsage(signal)
            const postCheck = expectedAccount ? await verifyAccount() : 'match'
            if (result.status === 'available' && email) result = { ...result, accountEmail: email }
            if (postCheck !== 'match') {
              if (postCheck === 'mismatch' || postCheck === 'inconclusive') accountVerification = postCheck
              result = { status: 'unavailable' }
            }
          } else {
            if (preCheck === 'mismatch' || preCheck === 'inconclusive') accountVerification = preCheck
            result = { status: 'unavailable' }
          }
        }
      } catch {
        result = { status: 'unavailable' }
      }
      if (
        cancellation.aborted ||
        generation !== this.accountGenerations.get(owner) ||
        (store && storeGeneration !== this.storeGenerations.get(store)) ||
        agentGeneration !== (this.agentGenerations.get(agentId) ?? 0)
      ) {
        return { status: 'unavailable' }
      }
      const current = resolveBinding()
      const currentInfo = current ? sessionInfo() : undefined
      const currentModel = currentInfo?.activeModel?.id
      if (
        !current ||
        current.sourceModelViaGateway ||
        (!supportsPresetSubscriptionUsage(current) && !currentInfo?.subscriptionUsage) ||
        (getLocalRuntimeCapabilities(current.presetId).requiresActiveModelForSubscriptionUsage && !currentModel) ||
        subscriptionRouteKey(current, currentModel) !== routeKey
      ) {
        return { status: 'unavailable' }
      }
      if (accountVerification === 'mismatch') {
        this.usageCache.delete(key)
        return { status: 'unavailable' }
      }
      if (accountVerification === 'inconclusive') {
        return { status: 'unavailable' }
      }
      return cacheOutcome(result)
    }

    this.usageAbortControllers.set(key, { owner, agentId, controller })
    const work = read().finally(() => {
      clearTimeout(deadlineTimer)
      this.usageRequests.delete(key)
      const currentAttempt = this.usageAbortControllers.get(key)
      if (currentAttempt?.controller === controller) this.usageAbortControllers.delete(key)
    })
    this.usageRequests.set(key, work)
    return work
  }

  protected onInit() {
    this.shutdown = new AbortController()
  }

  protected async onStop() {
    this.shutdown.abort()
    for (const attempt of this.usageAbortControllers.values()) attempt.controller.abort()
    this.usageAbortControllers.clear()
    this.usageCache.clear()
    this.authInvalidated.clear()
    try {
      await Promise.all([...this.pending.values()].map((attempt) => attempt.cancel()))
      await Promise.all(this.usageRequests.values())
    } finally {
      this.pending.clear()
    }
  }
}
