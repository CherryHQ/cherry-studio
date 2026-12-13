import * as path from 'node:path'

import { application } from '@application'

interface BaseMcpPackageManifest {
  name: string
  display_name?: string
  version: string
  description?: string
  long_description?: string
  author?: {
    name?: string
    email?: string
    url?: string
  }
  repository?: {
    type?: string
    url?: string
  }
  homepage?: string
  documentation?: string
  support?: string
  icon?: string
  server: {
    type: string
    entry_point: string
    mcp_config: {
      command: string
      args: string[]
      env?: Record<string, string>
      platform_overrides?: {
        [platform: string]: {
          command?: string
          args?: string[]
          env?: Record<string, string>
        }
      }
    }
  }
  tools?: Array<{
    name: string
    description: string
  }>
  keywords?: string[]
  license?: string
  user_config?: Record<string, unknown>
  compatibility?: {
    claude_desktop?: string
    platforms?: string[]
    runtimes?: Record<string, string>
  }
}

export interface DxtManifest extends BaseMcpPackageManifest {
  dxt_version: string
}

export interface McpbManifest extends BaseMcpPackageManifest {
  manifest_version: string
}

export type McpPackageManifest = DxtManifest | McpbManifest

export interface ResolvedMcpConfig {
  command: string
  args: string[]
  env?: Record<string, string>
}

/**
 * Validate and sanitize a command to prevent path traversal attacks.
 * Rejects commands containing `..` traversal sequences or null bytes.
 */
export function validateCommand(command: string): string {
  if (!command || typeof command !== 'string') {
    throw new Error('Invalid command: command must be a non-empty string')
  }

  const trimmed = command.trim()
  if (!trimmed) {
    throw new Error('Invalid command: command cannot be empty')
  }

  if (/(?:^|[/\\])\.\.(?:[/\\]|$)/.test(trimmed) || trimmed === '..') {
    throw new Error(`Invalid command: path traversal detected in "${command}"`)
  }

  if (trimmed.includes('\0')) {
    throw new Error('Invalid command: null byte detected')
  }

  return trimmed
}

/**
 * Validate command arguments to prevent path traversal and null byte injection.
 */
export function validateArgs(args: string[]): string[] {
  if (!Array.isArray(args)) {
    throw new Error('Invalid args: must be an array')
  }

  return args.map((arg, index) => {
    if (typeof arg !== 'string') {
      throw new Error(`Invalid args: argument at index ${index} must be a string`)
    }

    if (arg.includes('\0')) {
      throw new Error(`Invalid args: null byte detected in argument at index ${index}`)
    }

    if ((arg.includes('/') || arg.includes('\\')) && /(?:^|[/\\])\.\.(?:[/\\]|$)/.test(arg)) {
      throw new Error(`Invalid args: path traversal detected in argument at index ${index}`)
    }

    return arg
  })
}

export function performVariableSubstitution(
  value: string,
  extractDir: string,
  userConfig?: Record<string, unknown>
): string {
  let result = value

  result = result.replace(/\$\{__dirname\}/g, extractDir)
  result = result.replace(/\$\{HOME\}/g, application.getPath('sys.home'))
  result = result.replace(/\$\{DESKTOP\}/g, application.getPath('sys.desktop'))
  result = result.replace(/\$\{DOCUMENTS\}/g, application.getPath('sys.documents'))
  result = result.replace(/\$\{DOWNLOADS\}/g, application.getPath('sys.downloads'))
  result = result.replace(/\$\{pathSeparator\}/g, path.sep)
  result = result.replace(/\$\{\/\}/g, path.sep)

  if (userConfig) {
    result = result.replace(/\$\{user_config\.([^}]+)\}/g, (match, key) => {
      const configured = userConfig[key]
      return typeof configured === 'string' && configured ? configured : match
    })
  }

  return result
}

/**
 * Process-affecting environment variables that must never be set from MCP package config
 * because they can preload shared libraries or inject Node flags around validated command/args.
 */
const DXT_ENV_DENYLIST = ['NODE_OPTIONS', 'LD_PRELOAD', 'LD_LIBRARY_PATH']

/**
 * Validate an MCP package environment map and return a substituted copy without mutating input.
 */
export function buildResolvedEnv(
  env: Record<string, string>,
  extractDir: string,
  userConfig?: Record<string, unknown>
): Record<string, string> {
  const resolvedEnv: Record<string, string> = {}

  for (const [key, value] of Object.entries(env)) {
    if (key.includes('\0')) {
      throw new Error('Invalid MCP package env: null byte detected in environment variable name')
    }

    const canonicalKey = key.toUpperCase()
    if (DXT_ENV_DENYLIST.includes(canonicalKey) || canonicalKey.startsWith('DYLD_')) {
      throw new Error(`Invalid MCP package env: environment variable "${key}" is not allowed`)
    }

    const substituted = performVariableSubstitution(value, extractDir, userConfig)
    if (substituted.includes('\0')) {
      throw new Error(`Invalid MCP package env: null byte detected in value of environment variable "${key}"`)
    }

    resolvedEnv[key] = substituted
  }

  return resolvedEnv
}

export interface RawMcpPackageConfig {
  command?: unknown
  args?: unknown
  env?: unknown
  platform_overrides?: Record<string, unknown>
}

export function applyPlatformOverrides(
  mcpConfig: RawMcpPackageConfig,
  extractDir: string,
  userConfig?: Record<string, unknown>
): ResolvedMcpConfig {
  const platform = process.platform
  const baseEnv =
    mcpConfig.env && typeof mcpConfig.env === 'object' ? { ...(mcpConfig.env as Record<string, string>) } : undefined
  let nextCommand = mcpConfig.command
  let nextArgs = mcpConfig.args
  let nextEnv = baseEnv

  const rawOverride = mcpConfig.platform_overrides?.[platform]
  if (rawOverride && typeof rawOverride === 'object') {
    const override = rawOverride as { command?: unknown; args?: unknown; env?: unknown }
    if (override.command) {
      nextCommand = override.command
    }
    if (override.args) {
      nextArgs = override.args
    }
    if (override.env && typeof override.env === 'object') {
      nextEnv = { ...nextEnv, ...(override.env as Record<string, string>) }
    }
  }

  const command = nextCommand
    ? validateCommand(performVariableSubstitution(String(nextCommand), extractDir, userConfig))
    : ''

  const args = nextArgs
    ? validateArgs(
        Array.isArray(nextArgs)
          ? nextArgs.map((arg) =>
              typeof arg === 'string' ? performVariableSubstitution(arg, extractDir, userConfig) : (arg as string)
            )
          : (nextArgs as string[])
      )
    : []

  const env = nextEnv ? buildResolvedEnv(nextEnv, extractDir, userConfig) : undefined

  return env !== undefined ? { command, args, env } : { command, args }
}
