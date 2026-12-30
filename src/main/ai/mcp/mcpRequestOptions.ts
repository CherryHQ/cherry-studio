import type { RequestOptions } from '@modelcontextprotocol/client'

declare const MCP_TIMEOUT_SECONDS_BRAND: unique symbol
declare const MCP_TIMEOUT_MS_BRAND: unique symbol

/** Timeout duration expressed in seconds (matches persisted `McpServer.timeout`). */
export type McpTimeoutSeconds = number & { readonly [MCP_TIMEOUT_SECONDS_BRAND]: true }

/** Timeout duration expressed in milliseconds (matches MCP SDK `RequestOptions.timeout`). */
export type McpTimeoutMs = number & { readonly [MCP_TIMEOUT_MS_BRAND]: true }

export function mcpTimeoutMs(ms: number): McpTimeoutMs {
  return ms as McpTimeoutMs
}

export function mcpTimeoutSecondsToMs(seconds: number): McpTimeoutMs {
  return mcpTimeoutMs(seconds * 1000)
}

/** The slice of per-server config that governs tool-call timeouts. */
export interface McpCallPolicy {
  /** User-configured timeout in seconds; falls back to the SDK's 60s default. */
  timeout?: number
  /** Long Running Mode: progress notifications reset the timer, up to a 10min ceiling. */
  longRunning?: boolean
}

const DEFAULT_MCP_TOOL_TIMEOUT_MS = mcpTimeoutMs(60_000)
const LONG_RUNNING_MAX_TIMEOUT_MS = mcpTimeoutMs(10 * 60 * 1000)

/**
 * Derive MCP SDK RequestOptions from per-server user config.
 * Single source of truth for timeout policy — consumed by McpRuntimeService on the live
 * config it reads per call (#20266).
 */
export function resolveMcpRequestOptions(policy?: McpCallPolicy): RequestOptions & { timeout: McpTimeoutMs } {
  return {
    timeout: policy?.timeout ? mcpTimeoutSecondsToMs(policy.timeout) : DEFAULT_MCP_TOOL_TIMEOUT_MS,
    resetTimeoutOnProgress: policy?.longRunning ?? false,
    maxTotalTimeout: policy?.longRunning ? LONG_RUNNING_MAX_TIMEOUT_MS : undefined
  }
}

/**
 * setTimeout-safe maximum (~24.8 days) standing in for "no timeout" — the SDK offers no way
 * to disable the request timer. The Pi forwarding clients impose no budget of their own:
 * McpRuntimeService owns every timeout decision on the live per-server config (#20266).
 */
export const MCP_FORWARDING_TIMEOUT_MS: McpTimeoutMs = mcpTimeoutMs(2 ** 31 - 1)
