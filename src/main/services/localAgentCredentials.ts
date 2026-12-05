import { isDeepStrictEqual } from 'node:util'

import { safeStorage } from 'electron'
import { omit } from 'es-toolkit'

import {
  agentProviderService,
  CLI_MANAGED_AUTHORIZATION,
  type LocalAgentBindingPatch,
  localAgentAccountMatches,
  localAgentLaunchMatches,
  localAgentLaunchValues
} from '@data/services/AgentProviderService'
import {
  type LocalAgentAccount,
  LocalAgentConfigurationSchema,
  type LocalAgentConfiguration
} from '@shared/ai/localAgent'
import { isSensitiveKey } from '@shared/utils/redaction'

function decodeEnvironment(encryptedEnv: string) {
  const text = safeStorage.decryptString(Buffer.from(encryptedEnv, 'base64'))
  return LocalAgentConfigurationSchema.shape.env.parse(JSON.parse(text))
}

export function resolveLocalAgentCredentials<
  T extends { env: Record<string, string>; encryptedEnv: string | null | undefined; providerUpdatedAt?: number }
>(provider: T): Omit<T, 'encryptedEnv' | 'providerUpdatedAt'> {
  const { encryptedEnv } = provider
  const config = omit(provider, ['encryptedEnv', 'providerUpdatedAt'])
  if (typeof encryptedEnv !== 'string') return config
  return { ...config, env: { ...config.env, ...decodeEnvironment(encryptedEnv) } }
}

export function assertLocalAgentAuthorized(encryptedEnv: string | null | undefined): void {
  if (encryptedEnv === null) {
    throw Object.assign(
      new Error('Authentication required. Sign in or configure credentials again to use this local Agent connection.'),
      {
        name: 'AuthenticationError',
        code: 'authentication-required'
      }
    )
  }
}

export function protectLocalAgentEnvironment<
  T extends {
    env?: Record<string, string>
    providerId?: string
    presetId?: LocalAgentConfiguration['presetId']
    args?: string[]
    account?: LocalAgentAccount | null
    executableOverride?: string
    clearEnvironment?: string[]
  }
>(settings: T, agentId?: string, confirmedLogin = false): T & Pick<LocalAgentBindingPatch, 'encryptedEnv'> {
  const entries = Object.entries(settings.env ?? {})
  const secrets = entries.filter(([key]) => isSensitiveKey(key))
  const clearSecrets = settings.clearEnvironment?.filter(isSensitiveKey) ?? []
  if (!secrets.length && !clearSecrets.length && !confirmedLogin) return settings

  const stored = settings.providerId
    ? agentProviderService.getProviderConfiguration(settings.providerId)
    : agentId
      ? agentProviderService.getBinding(agentId)
      : undefined
  const ordinaryEnv = settings.env && Object.fromEntries(entries.filter(([key]) => !isSensitiveKey(key)))
  const env = { ...(ordinaryEnv ?? stored?.env) }
  for (const key of settings.clearEnvironment ?? []) delete env[key]
  const launch = localAgentLaunchValues({
    presetId: stored?.presetId,
    executableOverride: stored?.executableOverride,
    ...settings,
    args: settings.args ?? stored?.args ?? [],
    env
  })
  const reuse =
    stored && localAgentLaunchMatches(launch, stored) && localAgentAccountMatches(stored.account, settings.account)
  const currentEnvelope = reuse ? stored.encryptedEnv : undefined
  const previous = typeof currentEnvelope === 'string' ? decodeEnvironment(currentEnvelope) : {}
  const protectedEnv = { ...previous, ...Object.fromEntries(secrets) }
  for (const key of clearSecrets) delete protectedEnv[key]

  let encryptedEnv: LocalAgentBindingPatch['encryptedEnv']
  if (confirmedLogin && currentEnvelope !== undefined && !Object.keys(protectedEnv).length) {
    encryptedEnv = CLI_MANAGED_AUTHORIZATION
  } else if (!isDeepStrictEqual(previous, protectedEnv)) {
    encryptedEnv = Object.keys(protectedEnv).length ? encryptEnvironment(protectedEnv) : null
  }

  return {
    ...settings,
    env: ordinaryEnv,
    clearEnvironment: settings.clearEnvironment?.filter((key) => !isSensitiveKey(key)),
    encryptedEnv
  }
}

function encryptEnvironment(env: Record<string, string>): string {
  if (
    !safeStorage.isEncryptionAvailable() ||
    (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')
  ) {
    throw new Error('Secure storage is unavailable for local Agent credentials')
  }
  return safeStorage.encryptString(JSON.stringify(env)).toString('base64')
}
