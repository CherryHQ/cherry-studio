import * as z from 'zod'

import type { SubscriptionUsageWindow } from '@cherrystudio/agent-runtime'
import {
  acpSubscriptionUsageFailure,
  type AcpAccountReader,
  type AcpSubscriptionUsageReader
} from '@cherrystudio/agent-runtime-acp/v1'

function rpcErrorCode(error: unknown): number | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'number' ? error.code : undefined
}

function hasGrokEndpointEnv(env: Readonly<Record<string, string | undefined>>): boolean {
  return Boolean(env.XAI_API_KEY || env.GROK_API_KEY || env.XAI_BASE_URL || env.GROK_BASE_URL || env.CURSOR_API_KEY)
}

function readDefaultAuthMethodId(initialized: Parameters<AcpAccountReader>[1]): string | undefined {
  const value =
    initialized._meta && 'defaultAuthMethodId' in initialized._meta ? initialized._meta.defaultAuthMethodId : undefined
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

const authReply = z.object({
  _meta: z
    .object({
      email: z.string().nullish()
    })
    .nullish()
})

export const readGrokAccount: AcpAccountReader = async (agent, response, { env }) => {
  const methods = response.authMethods ?? []
  const defaultMethodId = readDefaultAuthMethodId(response)
  if (defaultMethodId === 'xai.api_key') return { status: 'unknown' }
  if (defaultMethodId === 'cached_token' || (!defaultMethodId && methods.some(({ id }) => id === 'cached_token'))) {
    try {
      const reply = authReply.safeParse(await agent.request('authenticate', { methodId: 'cached_token' }))
      const email = reply.data?._meta?.email?.trim()
      return { status: 'signed-in', ...(email ? { account: { email } } : {}) }
    } catch (error) {
      return { status: rpcErrorCode(error) === -32000 ? 'signed-out' : 'unknown' }
    }
  }
  if (methods.some(({ id }) => id === 'xai.api_key')) return { status: 'unknown' }
  if (hasGrokEndpointEnv(env)) return { status: 'unknown' }
  return { status: methods.some(({ id }) => id === 'grok.com') ? 'signed-out' : 'unknown' }
}

const amount = z.object({ val: z.number() }).nullish()
const billing = z.object({
  config: z
    .object({
      creditUsagePercent: z.number().nonnegative().nullish(),
      used: amount,
      monthlyLimit: amount,
      onDemandUsed: amount,
      onDemandCap: amount,
      currentPeriod: z.object({ type: z.string().nullish(), end: z.string().nullish() }).nullish(),
      billingPeriodEnd: z.string().nullish()
    })
    .nullish()
})

const onDemandUsage = z.object({
  kind: z.string().nullish(),
  usedCents: z.number().nonnegative().nullish(),
  limitCents: z.number().nonnegative().nullish()
})

const planUsageFields = z.object({
  period: z.string().nullish(),
  usedPercent: z.number().nonnegative().nullish(),
  resetsAtMs: z.number().positive().nullish(),
  resetsAt: z.string().nullish(),
  onDemand: onDemandUsage.nullish(),
  payAsYouGo: onDemandUsage.nullish()
})

const accountUsage = z.object({
  kind: z.string(),
  usage: planUsageFields.nullish()
})

const UNSUPPORTED_ACCOUNT_USAGE_KINDS = new Set([
  'apiKey',
  'modelEndpoint',
  'selfMetered',
  'managedByTeam',
  'noBillingData'
])

function readGrokAccountUsageResponse(
  response: unknown
): ReturnType<AcpSubscriptionUsageReader> extends Promise<infer R> ? R : never {
  const parsed = accountUsage.safeParse(response)
  if (!parsed.success) return { status: 'unavailable' }
  if (UNSUPPORTED_ACCOUNT_USAGE_KINDS.has(parsed.data.kind)) return { status: 'unsupported' }
  if (parsed.data.kind !== 'planUsage' && parsed.data.kind !== 'ok') return { status: 'unavailable' }

  const fields = parsed.data.usage ?? planUsageFields.safeParse(response).data
  if (!fields) return { status: 'unavailable' }

  const usedRatio = fields.usedPercent != null ? fields.usedPercent / 100 : undefined
  const durationMinutes = fields.period === 'weekly' ? 7 * 1440 : undefined
  const parsedEnd = typeof fields.resetsAt === 'string' ? Date.parse(fields.resetsAt) : Number.NaN
  const resetsAt =
    fields.resetsAtMs != null && Number.isFinite(fields.resetsAtMs)
      ? fields.resetsAtMs
      : Number.isFinite(parsedEnd)
        ? parsedEnd
        : undefined

  const windows: SubscriptionUsageWindow[] = []
  if (usedRatio !== undefined && usedRatio >= 0) {
    windows.push({
      id: 'included',
      label: 'Grok',
      groupLabel: durationMinutes ? 'Grok' : undefined,
      usedRatio,
      durationMinutes,
      resetsAt
    })
  }
  const onDemand = fields.onDemand ?? fields.payAsYouGo
  const cap = onDemand?.limitCents
  const used = onDemand?.usedCents
  if (cap != null && cap > 0 && used != null && used >= 0) {
    windows.push({ id: 'on-demand', label: 'Grok Pay-as-you-go', usedRatio: used / cap, resetsAt })
  }
  return windows.length ? { status: 'available', readAt: Date.now(), windows } : { status: 'unavailable' }
}

function readLegacyBillingResponse(response: unknown) {
  const reply = billing.safeParse(response)
  if (!reply.success) return { status: 'unavailable' as const }
  const config = reply.data.config
  if (!config) return { status: 'unsupported' as const }
  const legacyLimit = config.monthlyLimit?.val
  const legacyUsed = config.used?.val
  const usedRatio =
    config.creditUsagePercent != null
      ? config.creditUsagePercent / 100
      : legacyLimit !== undefined && legacyLimit > 0 && legacyUsed !== undefined
        ? legacyUsed / legacyLimit
        : undefined
  const parsedEnd = Date.parse(config.currentPeriod?.end ?? config.billingPeriodEnd ?? '')
  const resetsAt = Number.isFinite(parsedEnd) ? parsedEnd : undefined
  const durationMinutes = config.currentPeriod?.type === 'USAGE_PERIOD_TYPE_WEEKLY' ? 7 * 1440 : undefined
  const windows: SubscriptionUsageWindow[] = []
  if (usedRatio !== undefined && usedRatio >= 0)
    windows.push({
      id: 'included',
      label: 'Grok',
      groupLabel: durationMinutes ? 'Grok' : undefined,
      usedRatio,
      durationMinutes,
      resetsAt
    })
  const cap = config.onDemandCap?.val
  const used = config.onDemandUsed?.val
  if (cap !== undefined && cap > 0 && used !== undefined && used >= 0)
    windows.push({ id: 'on-demand', label: 'Grok Pay-as-you-go', usedRatio: used / cap, resetsAt })
  return windows.length
    ? { status: 'available' as const, readAt: Date.now(), windows }
    : { status: 'unavailable' as const }
}

export const readGrokSubscriptionUsage: AcpSubscriptionUsageReader = async (agent, initialized, target) => {
  const methods = initialized.authMethods ?? []
  const defaultMethodId = readDefaultAuthMethodId(initialized)
  const hasCachedToken = methods.some(({ id }) => id === 'cached_token')
  const hasApiKeyMethod = methods.some(({ id }) => id === 'xai.api_key')
  if (defaultMethodId === 'xai.api_key' || (!defaultMethodId && !hasCachedToken && hasApiKeyMethod)) {
    return { status: 'unsupported' }
  }
  try {
    if (defaultMethodId === 'cached_token' || (!defaultMethodId && hasCachedToken)) {
      await agent.request('authenticate', { methodId: 'cached_token' })
    }
    try {
      return readGrokAccountUsageResponse(await agent.request('_x.ai/account/usage', {}))
    } catch (error) {
      if (rpcErrorCode(error) !== -32601) throw error
      if (defaultMethodId !== 'cached_token' && hasGrokEndpointEnv(target.env)) return { status: 'unsupported' }
      return readLegacyBillingResponse(await agent.request('_x.ai/billing', {}))
    }
  } catch (error) {
    const code = rpcErrorCode(error)
    if (code === -32000) return { status: 'signed-out' }
    if (code === -32601) return { status: 'unsupported' }
    return acpSubscriptionUsageFailure(error)
  }
}
