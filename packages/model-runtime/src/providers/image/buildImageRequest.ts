import type { JSONValue } from '@ai-sdk/provider'

import { wireName } from '@cherrystudio/provider-registry'

import type { WireProfile, WireRegistration } from './wireProfile'

function skipValue(value: unknown): boolean {
  return value === undefined || value === '' || value === null || value === 'auto'
}

function isPlainObject(v: unknown): v is Record<string, JSONValue> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function mergeContribution(body: Record<string, JSONValue>, contribution: Record<string, JSONValue>): void {
  for (const [k, v] of Object.entries(contribution)) {
    if (isPlainObject(v)) {
      const target = isPlainObject(body[k]) ? body[k] : {}
      mergeContribution(target, v)
      if (Object.keys(target).length > 0) body[k] = target
    } else if (v !== undefined && v !== '' && v !== 'auto') {
      body[k] = v
    }
  }
}

/** Map a canonical `paramValues` bag to a vendor request body. */
export function buildImageRequest(
  paramValues: Record<string, unknown>,
  profile: WireProfile
): Record<string, JSONValue> {
  const body: Record<string, JSONValue> = {}
  for (const key of profile.forward ?? []) {
    const value = paramValues[key]
    if (skipValue(value)) continue
    body[wireName(key)] = value as JSONValue
  }
  for (const [key, rule] of Object.entries(profile.fields ?? {})) {
    if (!rule) continue
    const value = paramValues[key]
    if (skipValue(value)) continue
    if (rule.contribute) {
      mergeContribution(body, rule.contribute(value, paramValues))
    } else if (rule.to) {
      body[rule.to] = rule.map ? rule.map(value, paramValues) : (value as JSONValue)
    }
  }
  return body
}

function jsonBag(bag: Record<string, unknown>): Record<string, JSONValue> {
  const out: Record<string, JSONValue> = {}
  for (const [k, v] of Object.entries(bag)) {
    if (typeof v === 'function' || typeof v === 'symbol' || v === undefined) continue
    out[k] = v as JSONValue
  }
  return out
}

function passthroughExtras(vendorBag: Record<string, unknown>, profile: WireProfile): Record<string, unknown> {
  const mapped = new Set<string>([...(profile.forward ?? []), ...Object.keys(profile.fields ?? {})])
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(vendorBag)) {
    if (!mapped.has(k)) out[k] = v
  }
  return out
}

/**
 * Build the AI SDK `providerOptions` map for a registered provider: its engine
 * body keyed by the provider id (and `openai` too when `dualOpenAI`).
 */
export function buildVendorProviderOptions(
  providerId: string,
  paramValues: Record<string, unknown>,
  registration: WireRegistration,
  vendorBag: Record<string, unknown> = {}
): Record<string, Record<string, JSONValue>> {
  const mapped = buildImageRequest(paramValues, registration.profile)
  const extras = passthroughExtras(vendorBag, registration.profile)
  const body = registration.passthrough ? { ...jsonBag(extras), ...mapped } : mapped
  const result: Record<string, Record<string, JSONValue>> = {}
  if (Object.keys(body).length > 0) result[registration.key ?? providerId] = body
  if (registration.dualOpenAI && Object.keys(mapped).length > 0) result.openai = mapped
  for (const extra of registration.also ?? []) {
    const extraBody = buildImageRequest(paramValues, extra.profile)
    if (Object.keys(extraBody).length > 0) result[extra.key] = extraBody
  }
  return result
}
