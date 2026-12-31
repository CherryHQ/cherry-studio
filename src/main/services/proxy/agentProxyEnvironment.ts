import { createHash } from 'node:crypto'
import { isIPv6 } from 'node:net'

import { CHERRY_NODE_PROXY_BYPASS_RULES_ENV, CHERRY_NODE_PROXY_RULES_ENV } from '@main/services/proxy/proxyEnv'

export type Environment = Readonly<Record<string, string | undefined>>

interface AgentProxyEnvironmentOptions {
  platform?: NodeJS.Platform
  additionalBypassRule?: string
}

export const AGENT_PROXY_ENDPOINT_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'http_proxy',
  'https_proxy',
  'ALL_PROXY',
  'all_proxy',
  'SOCKS_PROXY',
  'socks_proxy',
  'grpc_proxy'
] as const

export const AGENT_PROXY_BYPASS_KEYS = ['NO_PROXY', 'no_proxy'] as const
const AGENT_PROXY_ENVIRONMENT_KEYS = [...AGENT_PROXY_ENDPOINT_KEYS, ...AGENT_PROXY_BYPASS_KEYS] as const
const AGENT_PROXY_ENVIRONMENT_KEY_SET = new Set<string>(AGENT_PROXY_ENVIRONMENT_KEYS)
const AGENT_PROXY_ENDPOINT_NORMALIZED_KEYS = [...new Set(AGENT_PROXY_ENDPOINT_KEYS.map((key) => key.toLowerCase()))]
const AGENT_PROXY_ENDPOINT_NORMALIZED_KEY_SET = new Set(AGENT_PROXY_ENDPOINT_NORMALIZED_KEYS)
const AGENT_PROXY_ENVIRONMENT_NORMALIZED_KEY_SET = new Set(AGENT_PROXY_ENVIRONMENT_KEYS.map((key) => key.toLowerCase()))
const AGENT_PROXY_BYPASS_NORMALIZED_KEY_SET = new Set(['no_proxy'])
const CHERRY_PROXY_MARKER_KEY_SET = new Set([CHERRY_NODE_PROXY_RULES_ENV, CHERRY_NODE_PROXY_BYPASS_RULES_ENV])
const LOOPBACK_BYPASS_RULES = ['localhost', '127.0.0.1', '::1'] as const

const isNonEmpty = (value: string | undefined): value is string => typeof value === 'string' && value.trim() !== ''

const compareEnvironmentKeys = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

const selectWindowsEnvironmentEntries = (
  environment: Environment,
  normalizedKeys: ReadonlySet<string>
): Map<string, readonly [key: string, value: string]> => {
  // Node sorts child-process env keys and passes only the first case-insensitive
  // match on Windows. Mirror that rule so bypass detection and fingerprints
  // describe the environment the Agent subprocess actually receives.
  const selected = new Map<string, readonly [key: string, value: string]>()

  for (const [key, value] of Object.entries(environment).sort(([left], [right]) =>
    compareEnvironmentKeys(left, right)
  )) {
    if (value === undefined) continue

    const normalizedKey = key.toLowerCase()
    if (normalizedKeys.has(normalizedKey) && !selected.has(normalizedKey)) {
      selected.set(normalizedKey, [key, value])
    }
  }

  return selected
}

// Agent NO_PROXY/no_proxy must be Python-parseable: bracketed IPv6 and IPv6 CIDR raise httpx InvalidURL at client construction,
// so [::1] becomes ::1 and IPv6 CIDR shapes are dropped. undici 6.27.0 EnvHttpProxyAgent compares bracketed hosts exactly:
// bare ::1 does not bypass there; one string cannot satisfy both clients. Cherry's NodeProxyBackend disables in-process NO_PROXY
// with noProxy: '' and delegates to ProxyBypassRuleMatcher, which still bypasses [::1] for a ::1 rule.
// Clients with CIDR support (curl/libcurl) may proxy the dropped IPv6 ranges; this is the accepted price.
const toAgentBypassRule = (rule: string): string | undefined => {
  const cidr = /^([^/]+)\/[0-9]+$/.exec(rule)
  if (cidr && isIPv6(cidr[1])) return undefined

  if (rule.startsWith('[') && rule.endsWith(']')) {
    const address = rule.slice(1, -1)
    if (isIPv6(address)) return address
  }
  return rule
}

const normalizeBypassRules = (environment: Environment, platform: NodeJS.Platform): string[] => {
  const rules: string[] = []
  const normalizedRules = new Set<string>()
  const values =
    platform === 'win32'
      ? [selectWindowsEnvironmentEntries(environment, AGENT_PROXY_BYPASS_NORMALIZED_KEY_SET).get('no_proxy')?.[1]]
      : [environment.no_proxy, environment.NO_PROXY]

  for (const value of values) {
    if (!value) continue

    for (const entry of value.split(/[\s,;]+/)) {
      if (!entry) continue

      const rule = toAgentBypassRule(entry)
      if (rule === undefined) continue

      const normalizedRule = rule.toLowerCase()
      if (normalizedRules.has(normalizedRule)) continue

      normalizedRules.add(normalizedRule)
      rules.push(rule)
    }
  }

  return rules
}

/** Remove internal metadata only; equal values cannot prove that Cherry owns a shell proxy variable. */
export const stripInheritedCherryProxyMarkers = (environment: Environment): Record<string, string | undefined> => {
  const result = { ...environment }

  delete result[CHERRY_NODE_PROXY_RULES_ENV]
  delete result[CHERRY_NODE_PROXY_BYPASS_RULES_ENV]

  return result
}

const normalizeCherryProxyMarker = (value: string | undefined): string | undefined => {
  const normalized = value?.trim()
  return normalized ? normalized : undefined
}

/** Whether a cached shell snapshot carries Cherry proxy metadata that no longer matches the current proxy. */
export const hasStaleCherryProxyMarkers = (
  cachedEnvironment: Environment,
  currentProxyEnvironment: Environment
): boolean => {
  const hasCachedMarker =
    cachedEnvironment[CHERRY_NODE_PROXY_RULES_ENV] !== undefined ||
    cachedEnvironment[CHERRY_NODE_PROXY_BYPASS_RULES_ENV] !== undefined
  if (!hasCachedMarker) return false

  return (
    normalizeCherryProxyMarker(cachedEnvironment[CHERRY_NODE_PROXY_RULES_ENV]) !==
      normalizeCherryProxyMarker(currentProxyEnvironment[CHERRY_NODE_PROXY_RULES_ENV]) ||
    normalizeCherryProxyMarker(cachedEnvironment[CHERRY_NODE_PROXY_BYPASS_RULES_ENV]) !==
      normalizeCherryProxyMarker(currentProxyEnvironment[CHERRY_NODE_PROXY_BYPASS_RULES_ENV])
  )
}

export const isAgentProxyEnvironmentKey = (key: string, options: AgentProxyEnvironmentOptions = {}): boolean => {
  const platform = options.platform ?? process.platform
  const isProxyKey =
    platform === 'win32'
      ? AGENT_PROXY_ENVIRONMENT_NORMALIZED_KEY_SET.has(key.toLowerCase())
      : AGENT_PROXY_ENVIRONMENT_KEY_SET.has(key)
  return isProxyKey || CHERRY_PROXY_MARKER_KEY_SET.has(key.toUpperCase())
}

export const getActiveAgentProxyValues = (
  environment: Environment,
  keys: readonly string[],
  options: AgentProxyEnvironmentOptions = {}
): string[] => {
  const platform = options.platform ?? process.platform
  if (platform === 'win32') {
    const normalized = new Set(keys.map((key) => key.toLowerCase()))
    return [...selectWindowsEnvironmentEntries(environment, normalized).values()]
      .map(([, value]) => value)
      .filter(isNonEmpty)
  }
  return keys.map((key) => environment[key]).filter(isNonEmpty)
}

export const mergeAgentLoopbackProxyBypass = (
  environment: Environment,
  options: AgentProxyEnvironmentOptions = {}
): Record<string, string | undefined> => {
  const platform = options.platform ?? process.platform
  const result = { ...environment }
  const activeProxyValues =
    platform === 'win32'
      ? [...selectWindowsEnvironmentEntries(environment, AGENT_PROXY_ENDPOINT_NORMALIZED_KEY_SET).values()].map(
          ([, value]) => value
        )
      : AGENT_PROXY_ENDPOINT_KEYS.map((key) => environment[key])
  if (!activeProxyValues.some(isNonEmpty)) {
    return result
  }

  const rules = normalizeBypassRules(environment, platform)
  if (rules.includes('*')) {
    result.no_proxy = '*'
    result.NO_PROXY = '*'
    return result
  }

  const normalizedRules = new Set(rules.map((rule) => rule.toLowerCase()))
  const requiredRules: readonly string[] = options.additionalBypassRule
    ? [...LOOPBACK_BYPASS_RULES, options.additionalBypassRule]
    : LOOPBACK_BYPASS_RULES
  for (const entry of requiredRules) {
    const rule = toAgentBypassRule(entry)
    if (rule === undefined) continue

    if (!normalizedRules.has(rule.toLowerCase())) {
      rules.push(rule)
      normalizedRules.add(rule.toLowerCase())
    }
  }

  const bypassRules = rules.join(',')
  result.no_proxy = bypassRules
  result.NO_PROXY = bypassRules
  return result
}

export const createAgentProxyEnvironmentFingerprint = (
  environment: Environment,
  options: AgentProxyEnvironmentOptions = {}
): string => {
  const platform = options.platform ?? process.platform
  const normalizedEnvironment = mergeAgentLoopbackProxyBypass(environment, options)
  const selectedWindowsEndpoints =
    platform === 'win32'
      ? selectWindowsEnvironmentEntries(normalizedEnvironment, AGENT_PROXY_ENDPOINT_NORMALIZED_KEY_SET)
      : undefined
  const fingerprintEntries =
    platform === 'win32'
      ? [
          ...AGENT_PROXY_ENDPOINT_NORMALIZED_KEYS.flatMap((normalizedKey) => {
            const selected = selectedWindowsEndpoints?.get(normalizedKey)
            return selected && isNonEmpty(selected[1]) ? [[normalizedKey, selected[1]] as const] : []
          }),
          ...(isNonEmpty(normalizedEnvironment.NO_PROXY)
            ? ([['no_proxy', normalizedEnvironment.NO_PROXY]] as const)
            : [])
        ]
      : AGENT_PROXY_ENVIRONMENT_KEYS.flatMap((key) => {
          const value = normalizedEnvironment[key]
          return isNonEmpty(value) ? [[key, value] as const] : []
        })

  return createHash('sha256').update(JSON.stringify(fingerprintEntries)).digest('hex')
}
