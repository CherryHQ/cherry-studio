import { createHash } from 'node:crypto'

import type { GatewayMappedTool, GatewayToolDescriptor, GatewayToolDisplayInfo } from './types'

/**
 * Upstream LLM APIs cap full function names at 64 chars.
 * `mcp__cherry_studio__` consumes 20 chars, leaving 44 chars for the gateway tool wire name.
 */
export const MAX_GATEWAY_TOOL_WIRE_NAME_LENGTH = 44
const HASH_SUFFIX_LENGTH = 6

function sanitizeSegment(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '') || 'tool'
  )
}

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, HASH_SUFFIX_LENGTH)
}

export function buildExternalGatewayWirePrefix(rawServerName: string): string {
  const slug = sanitizeSegment(rawServerName).slice(0, 16).replace(/_+$/, '') || 'server'
  return `ext_${slug}`
}

function formatBaseWireName(prefix: string, rawToolName: string): string {
  const cleanPrefix = sanitizeSegment(prefix)
  // Preserve case/underscores for canonical built-in tool names when legal; sanitize otherwise.
  const cleanTool =
    rawToolName
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .replaceAll('-', '_') || 'tool'
  return `${cleanPrefix}__${cleanTool}`
}

function truncateWithHash(base: string, seed: string, maxLength: number): string {
  const suffix = `_${shortHash(seed)}`
  const budget = maxLength - suffix.length
  const head = base.slice(0, Math.max(1, budget)).replace(/_+$/, '') || 't'
  return `${head}${suffix}`
}

/** Compute the wire tool name budget so `mcp__<wireServerName>__<wireName>` stays within 64 chars. */
export function computeGatewayWireToolNameBudget(wireServerName: string): number {
  const prefixLength = `mcp__${wireServerName}__`.length
  return Math.max(16, Math.min(MAX_GATEWAY_TOOL_WIRE_NAME_LENGTH, 64 - prefixLength))
}

/** Build deterministic, collision-free wire names within the configured budget and an O(1) lookup table. */
export class GatewayToolNameMapper {
  private byWireName = new Map<string, GatewayToolDescriptor>()
  private readonly wireByCanonicalKey = new Map<string, string>()

  constructor(private readonly maxWireNameLength: number = MAX_GATEWAY_TOOL_WIRE_NAME_LENGTH) {}

  rebuild(descriptors: readonly GatewayToolDescriptor[]): GatewayMappedTool[] {
    const nextByWire = new Map<string, GatewayToolDescriptor>()
    const nextWireByCanonical = new Map<string, string>()
    const mapped: GatewayMappedTool[] = []

    const sorted = [...descriptors].sort((a, b) => a.canonicalKey.localeCompare(b.canonicalKey))
    for (const descriptor of sorted) {
      const base = formatBaseWireName(descriptor.wirePrefix, descriptor.rawToolName)
      let wireName =
        base.length <= this.maxWireNameLength
          ? base
          : truncateWithHash(base, descriptor.canonicalKey, this.maxWireNameLength)

      if (nextByWire.has(wireName)) {
        let attempt = 0
        do {
          const seed = attempt === 0 ? descriptor.canonicalKey : `${descriptor.canonicalKey}#${attempt}`
          wireName = truncateWithHash(base, seed, this.maxWireNameLength)
          attempt += 1
        } while (nextByWire.has(wireName))
      }

      nextByWire.set(wireName, descriptor)
      nextWireByCanonical.set(descriptor.canonicalKey, wireName)
      mapped.push({ wireName, descriptor })
    }

    this.byWireName = nextByWire
    this.wireByCanonicalKey.clear()
    for (const [k, v] of nextWireByCanonical) this.wireByCanonicalKey.set(k, v)
    return mapped
  }

  getByWireName(wireName: string): GatewayToolDescriptor | undefined {
    return this.byWireName.get(wireName)
  }

  getWireName(canonicalKey: string): string | undefined {
    return this.wireByCanonicalKey.get(canonicalKey)
  }

  resolveDisplayInfo(wireName: string): GatewayToolDisplayInfo | undefined {
    const descriptor = this.byWireName.get(wireName)
    if (!descriptor) return undefined
    return {
      canonicalKey: descriptor.canonicalKey,
      wireName,
      serverName: descriptor.serverDisplayName,
      toolName: descriptor.rawToolName,
      displayName: descriptor.displayName ?? descriptor.tool.title ?? descriptor.rawToolName,
      providerId: descriptor.providerId
    }
  }

  listWireNames(): string[] {
    return [...this.byWireName.keys()]
  }
}
