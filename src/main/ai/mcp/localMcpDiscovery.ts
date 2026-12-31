import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { parse as parseToml } from 'smol-toml'

import { application } from '@application'
import { mcpServerService } from '@data/services/McpServerService'
import { maskSecret } from '@data/vault/vaultMask'
import { mapMcpCredentials } from '@data/vault/vaultMigration'
import { loggerService } from '@logger'
import { CreateMcpServerSchema } from '@shared/data/api/schemas/mcpServers'
import type { McpServer } from '@shared/data/types/mcpServer'
import type { LocalMcpCandidate, LocalMcpPlacement } from '@shared/ipc/schemas/mcp'
import { maskMcpUrl, MASKED_VAULT_SECRET } from '@shared/utils/vault'

const logger = loggerService.withContext('LocalMcpDiscovery')

const MAX_CONFIG_BYTES = 2 * 1024 * 1024

export type LocalMcpSourceFormat = 'json-mcpServers' | 'vscode-json' | 'opencode-json' | 'codex-toml'

export interface LocalMcpSource {
  readonly id: string
  readonly name: string
  readonly configPath: string
  readonly format: LocalMcpSourceFormat
}

type ExistingLocalMcpServer = Pick<McpServer, 'name'> &
  Partial<Pick<McpServer, 'type' | 'command' | 'args' | 'env' | 'cwd' | 'baseUrl' | 'headers' | 'reference'>> & {
    manualAuthEnvVars?: readonly string[]
  }

export interface DiscoverLocalMcpOptions {
  readonly home?: string
  readonly env?: NodeJS.ProcessEnv
  readonly platform?: NodeJS.Platform
  readonly sources?: readonly LocalMcpSource[]
  readonly existingServers?: readonly ExistingLocalMcpServer[]
}

interface NormalizedMcpEntry {
  readonly name: string
  readonly description?: string
  readonly type: LocalMcpCandidate['type']
  readonly command?: string
  readonly args?: string[]
  readonly env?: Record<string, string>
  readonly cwd?: string
  readonly baseUrl?: string
  readonly headers?: Record<string, string>
  readonly manualAuthEnvVars?: string[]
}

function resolveHomePath(rawPath: string | undefined, home: string): string | null {
  const trimmed = rawPath?.trim()
  if (!trimmed) return null
  if (trimmed === '~') return home
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(home, trimmed.slice(2))
  }
  return trimmed
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function normalizeStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value.filter((item): item is string => typeof item === 'string')
  return items.length > 0 ? items : undefined
}

function normalizeStringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined
  const result: Record<string, string> = {}
  for (const [key, rawVal] of Object.entries(value)) {
    if (typeof rawVal === 'string' || typeof rawVal === 'number' || typeof rawVal === 'boolean') {
      result[key] = String(rawVal)
    }
  }
  return Object.keys(result).length > 0 ? result : undefined
}

function parseCommandAndArgs(raw: Record<string, unknown>): { command?: string; args?: string[] } {
  let command: string | undefined
  let args = normalizeStringArray(raw.args)
  if (Array.isArray(raw.command)) {
    const cmdParts = raw.command.filter((part): part is string => typeof part === 'string' && part.length > 0)
    command = cmdParts[0]
    const extraArgs = cmdParts.slice(1)
    if (extraArgs.length > 0) {
      args = [...extraArgs, ...(args ?? [])]
    }
  } else {
    command = normalizeOptionalString(raw.command)
  }
  return { command, args }
}

function normalizeStandardOrVsCodeEntry(name: string, raw: Record<string, unknown>): NormalizedMcpEntry | null {
  const trimmedName = name.trim()
  if (!trimmedName) return null

  const { command, args } = parseCommandAndArgs(raw)

  const baseUrl =
    normalizeOptionalString(raw.url) ??
    normalizeOptionalString(raw.serverUrl) ??
    normalizeOptionalString(raw.httpUrl) ??
    normalizeOptionalString(raw.baseUrl)

  const declaredType = normalizeOptionalString(raw.type) ?? normalizeOptionalString(raw.transport)

  let type: LocalMcpCandidate['type']
  if (command && (!baseUrl || declaredType === 'stdio')) {
    type = 'stdio'
  } else if (baseUrl) {
    type = declaredType === 'sse' ? 'sse' : 'streamableHttp'
  } else {
    return null
  }

  return {
    name: trimmedName,
    description: normalizeOptionalString(raw.description),
    type,
    ...(type === 'stdio'
      ? {
          command,
          args,
          env: normalizeStringRecord(raw.env),
          cwd: normalizeOptionalString(raw.cwd)
        }
      : {
          baseUrl,
          headers: normalizeStringRecord(raw.headers)
        })
  }
}

function normalizeOpenCodeEntry(name: string, raw: Record<string, unknown>): NormalizedMcpEntry | null {
  const trimmedName = name.trim()
  if (!trimmedName) return null

  const declaredType = normalizeOptionalString(raw.type)
  if (declaredType === 'local' || Array.isArray(raw.command) || typeof raw.command === 'string') {
    const { command, args } = parseCommandAndArgs(raw)
    if (!command) return null

    return {
      name: trimmedName,
      description: normalizeOptionalString(raw.description),
      type: 'stdio',
      command,
      args,
      env: normalizeStringRecord(raw.environment) ?? normalizeStringRecord(raw.env),
      cwd: normalizeOptionalString(raw.cwd)
    }
  }

  const baseUrl = normalizeOptionalString(raw.url) ?? normalizeOptionalString(raw.baseUrl)
  if (!baseUrl) return null

  return {
    name: trimmedName,
    description: normalizeOptionalString(raw.description),
    type: normalizeOptionalString(raw.transport) === 'sse' ? 'sse' : 'streamableHttp',
    baseUrl,
    headers: normalizeStringRecord(raw.headers)
  }
}

function normalizeCodexEntry(name: string, raw: Record<string, unknown>): NormalizedMcpEntry | null {
  const trimmedName = name.trim()
  if (!trimmedName) return null

  const command = normalizeOptionalString(raw.command)
  const baseUrl = normalizeOptionalString(raw.url) ?? normalizeOptionalString(raw.baseUrl)
  const manualAuthSet = new Set<string>()
  const bearerTokenEnvVar = normalizeOptionalString(raw.bearer_token_env_var)
  if (bearerTokenEnvVar) {
    manualAuthSet.add(bearerTokenEnvVar)
  }
  const envHttpHeaders = normalizeStringRecord(raw.env_http_headers)
  if (envHttpHeaders) {
    for (const envVar of Object.values(envHttpHeaders)) {
      const trimmedVar = envVar.trim()
      if (trimmedVar) manualAuthSet.add(trimmedVar)
    }
  }
  const manualAuthEnvVars = manualAuthSet.size > 0 ? [...manualAuthSet].sort() : undefined

  if (command) {
    return {
      name: trimmedName,
      description: normalizeOptionalString(raw.description),
      type: 'stdio',
      command,
      args: normalizeStringArray(raw.args),
      env: normalizeStringRecord(raw.env),
      cwd: normalizeOptionalString(raw.cwd),
      ...(manualAuthEnvVars ? { manualAuthEnvVars } : {})
    }
  }

  if (baseUrl) {
    return {
      name: trimmedName,
      description: normalizeOptionalString(raw.description),
      type: 'streamableHttp',
      baseUrl,
      headers: normalizeStringRecord(raw.http_headers) ?? normalizeStringRecord(raw.headers),
      ...(manualAuthEnvVars ? { manualAuthEnvVars } : {})
    }
  }

  return null
}

async function readSourceEntries(source: LocalMcpSource): Promise<NormalizedMcpEntry[]> {
  try {
    const stat = await fs.promises.stat(source.configPath)
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return []

    const content = await fs.promises.readFile(source.configPath, 'utf-8')
    const results: NormalizedMcpEntry[] = []

    if (source.format === 'codex-toml') {
      const parsed = parseToml(content)
      if (!isRecord(parsed) || !isRecord(parsed.mcp_servers)) return []
      for (const [name, raw] of Object.entries(parsed.mcp_servers)) {
        if (!isRecord(raw)) continue
        const normalized = normalizeCodexEntry(name, raw)
        if (normalized) results.push(normalized)
      }
      return results
    }

    const parsed: unknown = JSON.parse(content)
    if (!isRecord(parsed)) return []

    if (source.format === 'opencode-json') {
      if (!isRecord(parsed.mcp)) return []
      for (const [name, raw] of Object.entries(parsed.mcp)) {
        if (!isRecord(raw)) continue
        const normalized = normalizeOpenCodeEntry(name, raw)
        if (normalized) results.push(normalized)
      }
      return results
    }

    const rawMap: Record<string, unknown> = {}
    if (isRecord(parsed.mcpServers)) {
      Object.assign(rawMap, parsed.mcpServers)
    }
    if (source.format === 'vscode-json' && isRecord(parsed.servers)) {
      Object.assign(rawMap, parsed.servers)
    }

    for (const [name, raw] of Object.entries(rawMap)) {
      if (!isRecord(raw)) continue
      const normalized = normalizeStandardOrVsCodeEntry(name, raw)
      if (normalized) results.push(normalized)
    }
    return results
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.debug('Skipped unreadable or malformed local MCP config during scan', {
        source: source.id,
        configPath: source.configPath,
        error: error instanceof Error ? error.message : String(error)
      })
    }
    return []
  }
}

function canonicalizeRecord(record?: Record<string, string>): [string, string][] {
  if (!record) return []
  return Object.entries(record).sort(([a], [b]) => a.localeCompare(b))
}

function canonicalizeUrlForFingerprint(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    const origin =
      parsed.origin !== 'null'
        ? parsed.origin.toLowerCase()
        : `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}`
    const pathname = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, '') : parsed.pathname
    return `${origin}${pathname || '/'}${parsed.search}`
  } catch {
    return rawUrl.replace(/\/+$/, '')
  }
}

function buildServerFingerprint(server: {
  type?: McpServer['type']
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  baseUrl?: string
  headers?: Record<string, string>
  manualAuthEnvVars?: readonly string[]
}): string | null {
  if (server.type === 'inMemory') return null
  const command = server.command?.trim()
  const baseUrl = server.baseUrl?.trim()
  const manualAuth = server.manualAuthEnvVars ? [...server.manualAuthEnvVars].sort() : []

  if ((server.type === 'stdio' || (!server.type && command && !baseUrl)) && command) {
    return JSON.stringify([
      'stdio',
      command,
      server.args ?? [],
      server.cwd?.trim() ?? '',
      canonicalizeRecord(server.env),
      manualAuth
    ])
  }

  if (baseUrl) {
    const resolvedType = server.type === 'sse' ? 'sse' : 'streamableHttp'
    return JSON.stringify([
      resolvedType,
      canonicalizeUrlForFingerprint(baseUrl),
      canonicalizeRecord(server.headers),
      manualAuth
    ])
  }

  return null
}

function recordContainsAll(actual?: Record<string, string>, expected?: Record<string, string>): boolean {
  if (!expected) return true
  if (!actual) return false
  return Object.entries(expected).every(([key, value]) => actual[key] === value)
}

function isCompatibleManualAuthImport(existing: ExistingLocalMcpServer, entry: NormalizedMcpEntry): boolean {
  if (!entry.manualAuthEnvVars?.length) return false
  if (entry.type === 'stdio') {
    const existingIsStdio =
      existing.type === 'stdio' || (!existing.type && Boolean(existing.command?.trim()) && !existing.baseUrl?.trim())
    if (!existingIsStdio) return false
    const existingCommand = existing.command?.trim()
    const entryCommand = entry.command?.trim()
    if (!existingCommand || !entryCommand || existingCommand !== entryCommand) return false
    if (JSON.stringify(existing.args ?? []) !== JSON.stringify(entry.args ?? [])) return false
    if ((existing.cwd?.trim() ?? '') !== (entry.cwd?.trim() ?? '')) return false
    return recordContainsAll(existing.env, entry.env)
  }

  if (existing.type === 'stdio' || existing.type === 'inMemory') return false
  const existingUrl = existing.baseUrl?.trim()
  const entryUrl = entry.baseUrl?.trim()
  if (!existingUrl || !entryUrl) return false
  const existingTransport = existing.type === 'sse' ? 'sse' : 'streamableHttp'
  if (existingTransport !== entry.type) return false
  if (canonicalizeUrlForFingerprint(existingUrl) !== canonicalizeUrlForFingerprint(entryUrl)) return false
  return recordContainsAll(existing.headers, entry.headers)
}

function deriveCandidateId(fingerprint: string): string {
  return `local-mcp-${createHash('sha256').update(fingerprint).digest('hex').slice(0, 12)}`
}

export function buildLocalMcpSources(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): LocalMcpSource[] {
  const claudeConfigDir = resolveHomePath(env.CLAUDE_CONFIG_DIR, home) ?? path.join(home, '.claude')
  const codexHome = resolveHomePath(env.CODEX_HOME, home) ?? path.join(home, '.codex')
  const xdgConfigHome = resolveHomePath(env.XDG_CONFIG_HOME, home) ?? path.join(home, '.config')
  const appDataDir =
    platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support')
      : platform === 'win32'
        ? (resolveHomePath(env.APPDATA, home) ?? path.join(home, 'AppData', 'Roaming'))
        : xdgConfigHome

  return [
    {
      id: 'claude-code-home',
      name: 'Claude Code',
      configPath: path.join(home, '.claude.json'),
      format: 'json-mcpServers'
    },
    {
      id: 'claude-code-dir',
      name: 'Claude Code',
      configPath: path.join(claudeConfigDir, 'mcp.json'),
      format: 'json-mcpServers'
    },
    {
      id: 'claude-desktop',
      name: 'Claude Desktop',
      configPath: path.join(appDataDir, 'Claude', 'claude_desktop_config.json'),
      format: 'json-mcpServers'
    },
    {
      id: 'cursor',
      name: 'Cursor',
      configPath: path.join(home, '.cursor', 'mcp.json'),
      format: 'json-mcpServers'
    },
    {
      id: 'windsurf',
      name: 'Windsurf',
      configPath: path.join(home, '.codeium', 'windsurf', 'mcp_config.json'),
      format: 'json-mcpServers'
    },
    {
      id: 'codex',
      name: 'Codex',
      configPath: path.join(codexHome, 'config.toml'),
      format: 'codex-toml'
    },
    {
      id: 'gemini-cli',
      name: 'Gemini CLI',
      configPath: path.join(home, '.gemini', 'settings.json'),
      format: 'json-mcpServers'
    },
    {
      id: 'vscode',
      name: 'VS Code',
      configPath: path.join(appDataDir, 'Code', 'User', 'mcp.json'),
      format: 'vscode-json'
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      configPath: path.join(xdgConfigHome, 'opencode', 'opencode.json'),
      format: 'opencode-json'
    },
    {
      id: 'qwen-code',
      name: 'Qwen Code',
      configPath: path.join(home, '.qwen', 'settings.json'),
      format: 'json-mcpServers'
    }
  ]
}

function projectCandidate(entry: NormalizedMcpEntry): NormalizedMcpEntry {
  const fields = mapMcpCredentials(entry, (path, schema, value) =>
    schema === 'mcp.url'
      ? maskMcpUrl(value)
      : schema === 'mcp.arg' && value
        ? MASKED_VAULT_SECRET + '[' + path[1] + ']'
        : maskSecret(value)
  )
  return {
    ...entry,
    args: fields.args ?? undefined,
    env: fields.env ?? undefined,
    headers: fields.headers ?? undefined,
    baseUrl: fields.baseUrl ?? undefined
  }
}

export async function discoverLocalMcpServers(options: DiscoverLocalMcpOptions = {}): Promise<LocalMcpCandidate[]> {
  const candidates = await scanLocalMcpServers(options)
  return candidates.map((candidate) => ({ ...candidate, ...projectCandidate(candidate) }))
}

export async function importLocalMcpServer(id: string, options: DiscoverLocalMcpOptions = {}) {
  const candidate = (await scanLocalMcpServers(options)).find((item) => item.id === id)
  if (!candidate || candidate.status === 'installed') throw new Error('Local MCP configuration changed')
  const { name, description, type, command, args, env, cwd, baseUrl, headers, manualAuthEnvVars } = candidate
  const created = mcpServerService.create(
    CreateMcpServerSchema.parse({
      name,
      description,
      type,
      command,
      args,
      env,
      cwd,
      baseUrl,
      headers,
      reference: manualAuthEnvVars?.length ? id : undefined,
      isActive: false,
      isTrusted: false,
      installSource: 'manual',
      installedAt: Date.now()
    })
  )
  mcpServerService.notifyAvailabilityChanged([created.id], 'updated')
}

async function scanLocalMcpServers(options: DiscoverLocalMcpOptions): Promise<LocalMcpCandidate[]> {
  const home = options.home ?? os.homedir()
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const sources = options.sources ?? buildLocalMcpSources(home, env, platform)
  const accessible = application.getExisting('VaultService')?.canAccessSecrets !== false
  const existingServers =
    options.existingServers ??
    mcpServerService
      .list({})
      .items.map((server) => (accessible ? mcpServerService.getByIdWithSecrets(server.id) : server))

  const installedFingerprints = new Set<string>()
  const existingByReference = new Map<string, ExistingLocalMcpServer[]>()
  for (const server of existingServers) {
    const fp = buildServerFingerprint(server)
    if (fp) installedFingerprints.add(fp)
    if (server.reference?.startsWith('local-mcp-')) {
      const list = existingByReference.get(server.reference)
      if (list) list.push(server)
      else existingByReference.set(server.reference, [server])
    }
  }

  const byFingerprint = new Map<
    string,
    {
      entry: NormalizedMcpEntry
      placements: LocalMcpPlacement[]
      placementKeys: Set<string>
    }
  >()

  const perSourceEntries = await Promise.all(
    sources.map(async (source) => ({
      source,
      entries: await readSourceEntries(source)
    }))
  )

  for (const { source, entries } of perSourceEntries) {
    for (const entry of entries) {
      const fingerprint = buildServerFingerprint(entry)
      if (!fingerprint) continue

      const placementKey = `${source.name}\0${source.configPath}`
      const existing = byFingerprint.get(fingerprint)
      if (existing) {
        if (!existing.placementKeys.has(placementKey)) {
          existing.placementKeys.add(placementKey)
          existing.placements.push({ sourceName: source.name, configPath: source.configPath })
        }
        continue
      }

      byFingerprint.set(fingerprint, {
        entry,
        placements: [{ sourceName: source.name, configPath: source.configPath }],
        placementKeys: new Set([placementKey])
      })
    }
  }

  const rank = (status: LocalMcpCandidate['status']) => (status === 'available' ? 0 : 1)

  return [...byFingerprint.entries()]
    .map(([fingerprint, { entry, placements }]): LocalMcpCandidate => {
      const id = deriveCandidateId(fingerprint)
      const isInstalled =
        installedFingerprints.has(accessible ? fingerprint : buildServerFingerprint(projectCandidate(entry))!) ||
        Boolean(
          entry.manualAuthEnvVars?.length &&
          existingByReference
            .get(id)
            ?.some((existing) => isCompatibleManualAuthImport(existing, accessible ? entry : projectCandidate(entry)))
        )
      return {
        id,
        name: entry.name,
        description: entry.description,
        type: entry.type,
        command: entry.command,
        args: entry.args,
        env: entry.env,
        cwd: entry.cwd,
        baseUrl: entry.baseUrl,
        headers: entry.headers,
        ...(entry.manualAuthEnvVars?.length ? { manualAuthEnvVars: entry.manualAuthEnvVars } : {}),
        status: isInstalled ? 'installed' : 'available',
        placements
      }
    })
    .sort((a, b) => rank(a.status) - rank(b.status) || a.name.localeCompare(b.name))
}
