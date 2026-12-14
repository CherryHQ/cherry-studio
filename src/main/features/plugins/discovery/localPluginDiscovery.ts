import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { application } from '@application'
import { pluginInstallationService } from '@data/services/PluginInstallationService'
import { loggerService } from '@logger'
import { parsePluginPackage } from '@main/features/plugins/package/parser'
import type { LocalPluginCandidate, LocalPluginPlacement } from '@shared/ipc/schemas/plugin'
import { isStandaloneSkillWrapperPlugin } from '@shared/utils/pluginClassification'

const logger = loggerService.withContext('LocalPluginDiscovery')

const MAX_PLUGIN_INDEX_BYTES = 2 * 1024 * 1024
const RESERVED_PLUGIN_ROOT_DIRS = new Set(['cache', 'marketplaces', 'temp', 'tmp'])

export interface LocalPluginSource {
  readonly id: string
  readonly name: string
  readonly rootDir: string
}

export interface DiscoverLocalPluginsOptions {
  readonly home?: string
  readonly env?: NodeJS.ProcessEnv
  readonly sources?: readonly LocalPluginSource[]
  readonly managedPackagesDir?: string | null
  readonly installedPluginIds?: ReadonlySet<string>
}

interface DiscoveredPluginDir {
  readonly sourceName: string
  readonly directoryPath: string
  readonly fallbackName?: string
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

function isPathInsideDir(candidatePath: string, rootDir: string): boolean {
  const normalizedCandidate = process.platform === 'win32' ? candidatePath.toLowerCase() : candidatePath
  const normalizedRoot = process.platform === 'win32' ? rootDir.toLowerCase() : rootDir
  return normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(`${normalizedRoot}${path.sep}`)
}

async function resolveRealDirectory(dirPath: string): Promise<string | null> {
  try {
    const stat = await fs.promises.stat(dirPath)
    if (!stat.isDirectory()) return null
    return await fs.promises.realpath(dirPath)
  } catch {
    return null
  }
}

async function collectInstalledPluginsIndexDirs(rootDir: string, sourceName: string): Promise<DiscoveredPluginDir[]> {
  const indexPath = path.join(rootDir, 'installed_plugins.json')
  try {
    const stat = await fs.promises.stat(indexPath)
    if (!stat.isFile() || stat.size > MAX_PLUGIN_INDEX_BYTES) return []

    const parsed: unknown = JSON.parse(await fs.promises.readFile(indexPath, 'utf-8'))
    if (!isRecord(parsed) || !isRecord(parsed.plugins)) return []

    const results: DiscoveredPluginDir[] = []
    for (const [pluginKey, rawValue] of Object.entries(parsed.plugins)) {
      const atIndex = pluginKey.indexOf('@')
      const fallbackName = (atIndex > 0 ? pluginKey.slice(0, atIndex) : pluginKey).trim() || undefined
      const entries = Array.isArray(rawValue) ? rawValue : [rawValue]
      // Prefer user-scoped entries when multiple records exist for the same plugin key.
      const ordered = [...entries].filter(isRecord).sort((a, b) => {
        const aRank = a.scope === 'user' ? 0 : 1
        const bRank = b.scope === 'user' ? 0 : 1
        return aRank - bRank
      })

      for (const entry of ordered) {
        if (typeof entry.installPath !== 'string' || !entry.installPath.trim()) continue
        results.push({ sourceName, directoryPath: entry.installPath.trim(), fallbackName })
      }
    }
    return results
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.debug('Skipped unreadable installed_plugins.json during local plugin scan', {
        indexPath,
        error: error instanceof Error ? error.message : String(error)
      })
    }
    return []
  }
}

async function collectDirectPluginSubdirs(rootDir: string, sourceName: string): Promise<DiscoveredPluginDir[]> {
  try {
    const entries = await fs.promises.readdir(rootDir, { withFileTypes: true })
    const results: DiscoveredPluginDir[] = []
    for (const entry of entries) {
      if (entry.name.startsWith('.') || RESERVED_PLUGIN_ROOT_DIRS.has(entry.name)) continue
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      results.push({ sourceName, directoryPath: path.join(rootDir, entry.name) })
    }
    return results
  } catch {
    return []
  }
}

async function resolveManagedPackagesRealDir(explicitDir: string | null | undefined): Promise<string | null> {
  if (explicitDir === null) return null
  if (typeof explicitDir === 'string') {
    return (await resolveRealDirectory(explicitDir)) ?? path.resolve(explicitDir)
  }
  try {
    const configured = application.getPath('feature.plugins.packages')
    return (await resolveRealDirectory(configured)) ?? path.resolve(configured)
  } catch {
    return null
  }
}

export function buildLocalPluginSources(home: string, env: NodeJS.ProcessEnv = process.env): LocalPluginSource[] {
  const claudeConfigDir = resolveHomePath(env.CLAUDE_CONFIG_DIR, home) ?? path.join(home, '.claude')

  return [
    { id: 'claude-code', name: 'Claude Code', rootDir: path.join(claudeConfigDir, 'plugins') },
    { id: 'cursor', name: 'Cursor', rootDir: path.join(home, '.cursor', 'plugins') },
    { id: 'agents', name: 'Agent Plugins', rootDir: path.join(home, '.agents', 'plugins') }
  ]
}

export async function discoverLocalPlugins(options: DiscoverLocalPluginsOptions = {}): Promise<LocalPluginCandidate[]> {
  const home = options.home ?? os.homedir()
  const env = options.env ?? process.env
  const sources = options.sources ?? buildLocalPluginSources(home, env)
  const managedRealDir = await resolveManagedPackagesRealDir(options.managedPackagesDir)
  const installedIds = options.installedPluginIds ?? new Set(pluginInstallationService.listAll().map((row) => row.id))

  const discoveredDirs: DiscoveredPluginDir[] = []
  for (const source of sources) {
    const [indexDirs, directDirs] = await Promise.all([
      collectInstalledPluginsIndexDirs(source.rootDir, source.name),
      collectDirectPluginSubdirs(source.rootDir, source.name)
    ])
    discoveredDirs.push(...indexDirs, ...directDirs)
  }

  const byId = new Map<
    string,
    {
      candidate: Omit<LocalPluginCandidate, 'placements'>
      placements: LocalPluginPlacement[]
      placementKeys: Set<string>
    }
  >()

  for (const dir of discoveredDirs) {
    const realDir = await resolveRealDirectory(dir.directoryPath)
    if (!realDir) continue
    if (managedRealDir && isPathInsideDir(realDir, managedRealDir)) continue

    let parsed
    try {
      parsed = await parsePluginPackage(realDir, dir.fallbackName ? { fallbackName: dir.fallbackName } : undefined)
    } catch {
      continue
    }

    // Bare SKILL.md folders belong in the Skills scanner rather than duplicating as Plugins.
    if (
      isStandaloneSkillWrapperPlugin({
        id: parsed.id,
        builtin: false,
        manifestSource: parsed.manifestSource,
        skills: parsed.skills.map((skill) => ({ id: skill.id, name: skill.name })),
        mcpServers: parsed.mcpServers.map((server) => ({ key: server.key, name: server.name, type: server.type }))
      })
    ) {
      continue
    }

    const placementKey = `${dir.sourceName}\0${realDir}`
    const existing = byId.get(parsed.id)
    if (existing) {
      if (!existing.placementKeys.has(placementKey)) {
        existing.placementKeys.add(placementKey)
        existing.placements.push({ sourceName: dir.sourceName, directoryPath: realDir })
      }
      continue
    }

    byId.set(parsed.id, {
      candidate: {
        id: parsed.id,
        name: parsed.display.displayName || parsed.name,
        version: parsed.version,
        description: parsed.display.description ?? parsed.description,
        directoryPath: realDir,
        skillCount: parsed.skills.length,
        mcpServerCount: parsed.mcpServers.length,
        status: installedIds.has(parsed.id) ? 'installed' : 'available'
      },
      placements: [{ sourceName: dir.sourceName, directoryPath: realDir }],
      placementKeys: new Set([placementKey])
    })
  }

  const rank = (status: LocalPluginCandidate['status']) => (status === 'available' ? 0 : 1)

  return [...byId.values()]
    .map(({ candidate, placements }) => ({ ...candidate, placements }))
    .sort((a, b) => rank(a.status) - rank(b.status) || a.name.localeCompare(b.name))
}
