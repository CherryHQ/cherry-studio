import * as fs from 'node:fs'
import * as path from 'node:path'

import { expandPluginPermissionDeclarations, type PluginGrantPermission } from '@cherrystudio/plugin-sdk'
import { findSkillMdPath, parseSkillMetadata } from '@main/utils/markdownParser'
import { isExactPublicHostname } from '@shared/types/pluginGrants'

import {
  derivePluginIdFromName,
  expandPluginPlaceholders,
  isPathWithinAnyRoot,
  resolveContainedPath,
  validatePluginName
} from './containment'

const PRIMARY_MANIFEST_CANDIDATES = [
  'plugin.json',
  '.codex-plugin/plugin.json',
  '.antigravity-plugin/plugin.json',
  '.claude-plugin/plugin.json',
  '.cursor-plugin/plugin.json',
  '.workbuddy-plugin/plugin.json'
] as const

const ENRICHMENT_MANIFEST_CANDIDATES = [
  '.codex-plugin/plugin.json',
  '.antigravity-plugin/plugin.json',
  '.cursor-plugin/plugin.json',
  '.claude-plugin/plugin.json',
  '.workbuddy-plugin/plugin.json'
] as const

const MCP_CONFIG_CANDIDATES = ['mcp.json', '.mcp.json', 'mcp_config.json'] as const

const MAX_LOGO_BYTES = 256 * 1024
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

const LOGO_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp'
}
const SERVER_ENTRY_EXTS = new Set(['.mjs', '.js', '.cjs'])

export interface PluginDisplayMetadata {
  readonly displayName: string
  readonly shortDescription?: string
  readonly longDescription?: string
  readonly developerName?: string
  readonly category?: string
  readonly capabilities?: readonly string[]
  readonly websiteUrl?: string
  readonly privacyPolicyUrl?: string
  readonly termsOfServiceUrl?: string
  readonly starterPrompts?: readonly string[]
  readonly brandColor?: string
  readonly logoDataUrl?: string
  readonly author?: {
    readonly name: string
    readonly email?: string
    readonly url?: string
  }
  readonly homepage?: string
  readonly repository?: string
  readonly license?: string
  readonly keywords?: readonly string[]
}

export interface ParsedPluginSkill {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly relativeDir: string
  readonly absoluteDir: string
}

export interface ParsedPluginMcpServer {
  readonly key: string
  readonly name: string
  readonly type: 'stdio' | 'sse' | 'streamableHttp'
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly cwd?: string
  readonly baseUrl?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly sourceFile: string
}

export interface PluginPackageDiagnostic {
  readonly level: 'warning' | 'error'
  readonly code: string
  readonly message: string
  readonly path?: string
}

export interface ParsedPluginServerRuntime {
  readonly entryPath: string
  readonly absoluteEntryPath: string
  readonly isolation: 'shared' | 'dedicated'
  readonly permissions?: readonly PluginGrantPermission[]
  readonly networkHosts: readonly string[]
}

export interface ParsedPluginPackage {
  readonly id: string
  readonly name: string
  readonly version: string
  readonly description?: string
  readonly manifestSource: string
  readonly display: PluginDisplayMetadata
  readonly skills: readonly ParsedPluginSkill[]
  readonly mcpServers: readonly ParsedPluginMcpServer[]
  readonly serverRuntime?: ParsedPluginServerRuntime
  readonly diagnostics: readonly PluginPackageDiagnostic[]
}

export interface ParsePluginPackageOptions {
  /** Final installed plugin data dir (`feature.plugins.data/<id>`) used for `${PLUGIN_DATA}`. */
  readonly pluginDataDir?: string
  /** Optional fallback name when deriving an ID for a bare `SKILL.md` directory. */
  readonly fallbackName?: string
}

type JsonObject = Record<string, unknown>

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function asStringArray(value: unknown): string[] | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed ? [trimmed] : undefined
  }
  if (!Array.isArray(value)) return undefined
  const items = value.map(asNonEmptyString).filter((v): v is string => v !== undefined)
  return items.length > 0 ? items : undefined
}

function sanitizeHttpUrl(value: unknown): string | undefined {
  const raw = asNonEmptyString(value)
  if (!raw) return undefined
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined
    if (parsed.username || parsed.password) return undefined
    return parsed.toString()
  } catch {
    return undefined
  }
}

function validateMcpRemoteUrl(raw: string): { ok: true; url: string } | { ok: false; reason: string } {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return { ok: false, reason: `Invalid MCP URL: ${raw}` }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'MCP URL must not embed credentials' }
  }
  if (parsed.hash) {
    return { ok: false, reason: 'MCP URL must not contain a fragment' }
  }
  const isLoopback = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  if (parsed.protocol === 'https:') {
    return { ok: true, url: parsed.toString() }
  }
  if (parsed.protocol === 'http:' && isLoopback) {
    return { ok: true, url: parsed.toString() }
  }
  return { ok: false, reason: `MCP URL must use https (or http for loopback): ${raw}` }
}

function titleCasePluginName(id: string): string {
  return id
    .split(/[-_.]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

async function readJsonFileIfPresent(
  packageRoot: string,
  relativePath: string,
  diagnostics: PluginPackageDiagnostic[]
): Promise<JsonObject | null> {
  const resolved = await resolveContainedPath(packageRoot, relativePath)
  if (!resolved) return null
  try {
    const raw = await fs.promises.readFile(resolved, 'utf-8')
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) {
      diagnostics.push({
        level: 'warning',
        code: 'MANIFEST_NOT_OBJECT',
        message: `Expected JSON object in ${relativePath}`,
        path: relativePath
      })
      return null
    }
    return parsed
  } catch (error) {
    diagnostics.push({
      level: 'warning',
      code: 'JSON_PARSE_ERROR',
      message: `Failed to parse ${relativePath}: ${error instanceof Error ? error.message : String(error)}`,
      path: relativePath
    })
    return null
  }
}

function extractAuthor(raw: unknown): PluginDisplayMetadata['author'] | undefined {
  if (typeof raw === 'string') {
    const name = asNonEmptyString(raw)
    return name ? { name } : undefined
  }
  if (!isRecord(raw)) return undefined
  const name = asNonEmptyString(raw.name)
  if (!name) return undefined
  return {
    name,
    email: asNonEmptyString(raw.email),
    url: sanitizeHttpUrl(raw.url)
  }
}

async function loadContainedLogoDataUrl(
  packageRoot: string,
  candidates: readonly string[],
  diagnostics: PluginPackageDiagnostic[]
): Promise<string | undefined> {
  for (const candidate of candidates) {
    const normalized = candidate.startsWith('./') ? candidate : `./${candidate.replace(/^\/+/, '')}`
    const resolved = await resolveContainedPath(packageRoot, normalized)
    if (!resolved) continue
    const ext = path.extname(resolved).toLowerCase()
    const mime = LOGO_MIME_BY_EXT[ext]
    if (!mime) {
      diagnostics.push({
        level: 'warning',
        code: 'UNSUPPORTED_LOGO_FORMAT',
        message: `Unsupported plugin icon format: ${candidate}`,
        path: candidate
      })
      continue
    }
    try {
      const stat = await fs.promises.stat(resolved)
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_LOGO_BYTES) {
        diagnostics.push({
          level: 'warning',
          code: 'LOGO_TOO_LARGE',
          message: `Plugin icon exceeds ${MAX_LOGO_BYTES} bytes or is empty: ${candidate}`,
          path: candidate
        })
        continue
      }
      const bytes = await fs.promises.readFile(resolved)
      return `data:${mime};base64,${bytes.toString('base64')}`
    } catch {
      continue
    }
  }
  return undefined
}

async function buildDisplayMetadata(
  packageRoot: string,
  pluginId: string,
  primary: JsonObject,
  enrichmentManifests: readonly JsonObject[],
  diagnostics: PluginPackageDiagnostic[]
): Promise<PluginDisplayMetadata> {
  const cherryExt =
    isRecord(primary.extensions) && isRecord(primary.extensions['com.cherryai.studio'])
      ? primary.extensions['com.cherryai.studio']
      : undefined

  // Ordered layers: Cherry extension > primary manifest interface > primary manifest root > sibling harness manifests
  const layers: JsonObject[] = []
  if (cherryExt) {
    if (isRecord(cherryExt.interface)) layers.push(cherryExt.interface)
    layers.push(cherryExt)
  }
  if (isRecord(primary.interface)) layers.push(primary.interface)
  layers.push(primary)
  for (const manifest of enrichmentManifests) {
    if (isRecord(manifest.interface)) layers.push(manifest.interface)
    layers.push(manifest)
  }

  const pickString = (...keys: string[]): string | undefined => {
    for (const layer of layers) {
      for (const key of keys) {
        const value = asNonEmptyString(layer[key])
        if (value) return value
      }
    }
    return undefined
  }

  const pickUrl = (...keys: string[]): string | undefined => {
    for (const layer of layers) {
      for (const key of keys) {
        const value = sanitizeHttpUrl(layer[key])
        if (value) return value
      }
    }
    return undefined
  }

  const pickCategory = (): string | undefined => {
    for (const layer of layers) {
      const raw = layer.category
      const str = asNonEmptyString(raw)
      if (str) return str
      const arr = asStringArray(raw)
      if (arr && arr.length > 0) return arr[0]
    }
    return undefined
  }

  const pickStringArray = (...keys: string[]): string[] | undefined => {
    for (const layer of layers) {
      for (const key of keys) {
        const arr = asStringArray(layer[key])
        if (arr && arr.length > 0) return arr
      }
    }
    return undefined
  }

  let author: PluginDisplayMetadata['author'] | undefined
  for (const layer of layers) {
    author = extractAuthor(layer.author)
    if (author) break
  }

  const logoCandidates: string[] = []
  for (const layer of layers) {
    for (const key of ['composerIcon', 'logo', 'icon']) {
      const val = asNonEmptyString(layer[key])
      if (val && !logoCandidates.includes(val)) logoCandidates.push(val)
    }
  }
  const logoDataUrl = await loadContainedLogoDataUrl(packageRoot, logoCandidates, diagnostics)

  const rawBrandColor = pickString('brandColor')
  const brandColor = rawBrandColor && HEX_COLOR_RE.test(rawBrandColor) ? rawBrandColor : undefined

  const rawRepository = (() => {
    for (const layer of layers) {
      if (typeof layer.repository === 'string') {
        const u = sanitizeHttpUrl(layer.repository)
        if (u) return u
      } else if (isRecord(layer.repository)) {
        const u = sanitizeHttpUrl(layer.repository.url)
        if (u) return u
      }
    }
    return undefined
  })()

  const starterPrompts = pickStringArray('defaultPrompt', 'suggestedPrompts', 'starterPrompts')?.slice(0, 6)
  const capabilities = pickStringArray('capabilities')
  const keywords = pickStringArray('keywords')

  const displayName = pickString('displayName') ?? titleCasePluginName(pluginId)
  const shortDescription = pickString('shortDescription', 'description')
  const longDescription = pickString('longDescription', 'description')
  const developerName = pickString('developerName') ?? author?.name

  return {
    displayName,
    ...(shortDescription ? { shortDescription } : {}),
    ...(longDescription ? { longDescription } : {}),
    ...(developerName ? { developerName } : {}),
    ...(pickCategory() ? { category: pickCategory() } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(pickUrl('websiteURL', 'websiteUrl', 'homepage', 'website')
      ? { websiteUrl: pickUrl('websiteURL', 'websiteUrl', 'homepage', 'website') }
      : {}),
    ...(pickUrl('privacyPolicyURL', 'privacyPolicyUrl', 'privacy_policy_url')
      ? { privacyPolicyUrl: pickUrl('privacyPolicyURL', 'privacyPolicyUrl', 'privacy_policy_url') }
      : {}),
    ...(pickUrl('termsOfServiceURL', 'termsOfServiceUrl', 'terms_of_service_url')
      ? { termsOfServiceUrl: pickUrl('termsOfServiceURL', 'termsOfServiceUrl', 'terms_of_service_url') }
      : {}),
    ...(starterPrompts ? { starterPrompts } : {}),
    ...(brandColor ? { brandColor } : {}),
    ...(logoDataUrl ? { logoDataUrl } : {}),
    ...(author ? { author } : {}),
    ...(pickUrl('homepage') ? { homepage: pickUrl('homepage') } : {}),
    ...(rawRepository ? { repository: rawRepository } : {}),
    ...(pickString('license') ? { license: pickString('license') } : {}),
    ...(keywords ? { keywords } : {})
  }
}

async function discoverSkills(
  packageRoot: string,
  primary: JsonObject,
  diagnostics: PluginPackageDiagnostic[]
): Promise<ParsedPluginSkill[]> {
  const configuredPath = asNonEmptyString(primary.skills)
  const relativeSkillsRoot = configuredPath ?? './skills'
  if (configuredPath && !configuredPath.startsWith('./') && configuredPath !== '.') {
    diagnostics.push({
      level: 'warning',
      code: 'INVALID_SKILLS_PATH',
      message: `Manifest skills path must be relative with "./": ${configuredPath}`,
      path: configuredPath
    })
    return []
  }

  const skillsDir = await resolveContainedPath(packageRoot, relativeSkillsRoot)
  if (!skillsDir) return []

  const stat = await fs.promises.stat(skillsDir).catch(() => null)
  if (!stat?.isDirectory()) return []

  const entries = await fs.promises.readdir(skillsDir, { withFileTypes: true })
  entries.sort((a, b) => a.name.localeCompare(b.name))

  const skills: ParsedPluginSkill[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const relChild = path.posix.join(relativeSkillsRoot.replace(/^\.\//, ''), entry.name)
    const resolvedChild = await resolveContainedPath(packageRoot, `./${relChild}`)
    if (!resolvedChild) {
      diagnostics.push({
        level: 'warning',
        code: 'SKILL_PATH_ESCAPES_PACKAGE',
        message: `Skipped skill outside package root: ${relChild}`,
        path: relChild
      })
      continue
    }
    const childStat = await fs.promises.stat(resolvedChild).catch(() => null)
    if (!childStat?.isDirectory()) continue

    const skillMdPath = await findSkillMdPath(resolvedChild)
    if (!skillMdPath) {
      diagnostics.push({
        level: 'warning',
        code: 'SKILL_MISSING_DESCRIPTOR',
        message: `Skipped skill directory missing SKILL.md: ${relChild}`,
        path: relChild
      })
      continue
    }

    try {
      const metadata = await parseSkillMetadata(resolvedChild, entry.name, 'skills')
      skills.push({
        id: entry.name,
        name: metadata.name || entry.name,
        ...(metadata.description ? { description: metadata.description } : {}),
        relativeDir: relChild,
        absoluteDir: resolvedChild
      })
    } catch (error) {
      diagnostics.push({
        level: 'warning',
        code: 'SKILL_PARSE_ERROR',
        message: `Failed to parse skill "${entry.name}": ${error instanceof Error ? error.message : String(error)}`,
        path: relChild
      })
    }
  }

  return skills
}

function extractMcpServerMap(raw: JsonObject): Record<string, unknown> | null {
  if (isRecord(raw.mcpServers)) {
    return raw.mcpServers
  }
  const entries = Object.entries(raw)
  const looksLikeFlatServerMap =
    entries.length > 0 &&
    entries.every(
      ([, value]) =>
        isRecord(value) &&
        (typeof value.command === 'string' || typeof value.url === 'string' || typeof value.serverUrl === 'string')
    )
  return looksLikeFlatServerMap ? raw : null
}

async function discoverMcpServers(
  packageRoot: string,
  pluginDisplayName: string,
  primary: JsonObject,
  pluginDataDir: string | undefined,
  diagnostics: PluginPackageDiagnostic[]
): Promise<ParsedPluginMcpServer[]> {
  let serverMap: Record<string, unknown> | null = null
  let sourceFile = ''

  // 1. Inline mcpServers object in primary manifest
  if (isRecord(primary.mcpServers)) {
    serverMap = primary.mcpServers
    sourceFile = 'plugin.json'
  }

  // 2. Manifest-declared relative mcpServers file path
  if (!serverMap && typeof primary.mcpServers === 'string') {
    const rel = primary.mcpServers.trim()
    if (rel.startsWith('./')) {
      const parsed = await readJsonFileIfPresent(packageRoot, rel, diagnostics)
      if (parsed) {
        serverMap = extractMcpServerMap(parsed)
        sourceFile = rel.replace(/^\.\//, '')
      }
    } else {
      diagnostics.push({
        level: 'warning',
        code: 'INVALID_MCP_CONFIG_PATH',
        message: `Manifest mcpServers path must start with "./": ${rel}`,
        path: rel
      })
    }
  }

  // 3. Standard MCP config files in priority order (first valid file wins)
  if (!serverMap) {
    for (const candidate of MCP_CONFIG_CANDIDATES) {
      const parsed = await readJsonFileIfPresent(packageRoot, candidate, diagnostics)
      if (!parsed) continue
      const map = extractMcpServerMap(parsed)
      if (map) {
        serverMap = map
        sourceFile = candidate
        break
      }
    }
  }

  if (!serverMap) return []

  const placeholderVars = {
    pluginRoot: packageRoot,
    pluginData: pluginDataDir ?? packageRoot
  }
  const allowedCwdRoots = pluginDataDir ? [packageRoot, pluginDataDir] : [packageRoot]
  const servers: ParsedPluginMcpServer[] = []

  for (const [key, rawCfg] of Object.entries(serverMap)) {
    if (!isRecord(rawCfg)) {
      diagnostics.push({
        level: 'warning',
        code: 'INVALID_MCP_SERVER',
        message: `Skipped non-object MCP server entry "${key}"`,
        path: sourceFile
      })
      continue
    }

    const rawType = asNonEmptyString(rawCfg.type)?.toLowerCase()
    const rawCommand = asNonEmptyString(rawCfg.command)
    const rawUrl = asNonEmptyString(rawCfg.url) ?? asNonEmptyString(rawCfg.serverUrl)

    let transport: ParsedPluginMcpServer['type'] | null = null
    if (rawType === 'stdio' || (!rawType && rawCommand && !rawUrl)) {
      transport = 'stdio'
    } else if (rawType === 'sse') {
      transport = 'sse'
    } else if (
      rawType === 'streamable-http' ||
      rawType === 'streamablehttp' ||
      rawType === 'http' ||
      (!rawType && rawUrl)
    ) {
      transport = 'streamableHttp'
    }

    if (!transport) {
      diagnostics.push({
        level: 'warning',
        code: 'UNSUPPORTED_MCP_TRANSPORT',
        message: `Skipped MCP server "${key}" with unsupported transport "${rawType ?? 'unknown'}"`,
        path: sourceFile
      })
      continue
    }

    const serverName = Object.keys(serverMap).length === 1 ? pluginDisplayName : `${pluginDisplayName} · ${key}`

    if (transport === 'sse' || transport === 'streamableHttp') {
      if (!rawUrl) {
        diagnostics.push({
          level: 'warning',
          code: 'MCP_MISSING_URL',
          message: `Skipped remote MCP server "${key}" missing url`,
          path: sourceFile
        })
        continue
      }
      const urlCheck = validateMcpRemoteUrl(rawUrl)
      if (!urlCheck.ok) {
        diagnostics.push({
          level: 'warning',
          code: 'MCP_INVALID_URL',
          message: `Skipped MCP server "${key}": ${urlCheck.reason}`,
          path: sourceFile
        })
        continue
      }
      const headers: Record<string, string> = {}
      if (isRecord(rawCfg.headers)) {
        for (const [hKey, hVal] of Object.entries(rawCfg.headers)) {
          if (typeof hVal === 'string') headers[hKey] = hVal
        }
      }
      servers.push({
        key,
        name: serverName,
        type: transport,
        baseUrl: urlCheck.url,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        sourceFile
      })
      continue
    }

    // stdio transport
    if (!rawCommand) {
      diagnostics.push({
        level: 'warning',
        code: 'MCP_MISSING_COMMAND',
        message: `Skipped stdio MCP server "${key}" missing command`,
        path: sourceFile
      })
      continue
    }

    let resolvedCommand = rawCommand
    if (rawCommand.startsWith('./') || rawCommand.startsWith('../')) {
      const contained = await resolveContainedPath(packageRoot, rawCommand, { requireDotSlash: true })
      if (!contained) {
        diagnostics.push({
          level: 'warning',
          code: 'MCP_COMMAND_OUTSIDE_PACKAGE',
          message: `Skipped stdio MCP server "${key}": relative command "${rawCommand}" escapes package or does not exist`,
          path: sourceFile
        })
        continue
      }
      resolvedCommand = contained
    }

    const args = Array.isArray(rawCfg.args)
      ? rawCfg.args
          .filter((item): item is string => typeof item === 'string')
          .map((arg) => expandPluginPlaceholders(arg, placeholderVars))
      : undefined

    const env: Record<string, string> = {
      PLUGIN_ROOT: placeholderVars.pluginRoot,
      ...(pluginDataDir ? { PLUGIN_DATA: pluginDataDir } : {})
    }
    if (isRecord(rawCfg.env)) {
      for (const [eKey, eVal] of Object.entries(rawCfg.env)) {
        if (typeof eVal === 'string') {
          env[eKey] = expandPluginPlaceholders(eVal, placeholderVars)
        }
      }
    }

    let resolvedCwd = packageRoot
    const rawCwd = asNonEmptyString(rawCfg.cwd)
    if (rawCwd) {
      if (rawCwd.startsWith('./') || rawCwd === '.') {
        const containedCwd = await resolveContainedPath(packageRoot, rawCwd)
        if (!containedCwd) {
          diagnostics.push({
            level: 'warning',
            code: 'MCP_CWD_OUTSIDE_PACKAGE',
            message: `Skipped stdio MCP server "${key}": cwd "${rawCwd}" escapes package or does not exist`,
            path: sourceFile
          })
          continue
        }
        resolvedCwd = containedCwd
      } else {
        const expandedCwd = expandPluginPlaceholders(rawCwd, placeholderVars)
        if (!path.isAbsolute(expandedCwd) || !isPathWithinAnyRoot(expandedCwd, allowedCwdRoots)) {
          diagnostics.push({
            level: 'warning',
            code: 'MCP_CWD_OUTSIDE_ALLOWED_ROOTS',
            message: `Skipped stdio MCP server "${key}": cwd "${rawCwd}" must stay inside PLUGIN_ROOT or PLUGIN_DATA`,
            path: sourceFile
          })
          continue
        }
        resolvedCwd = path.resolve(expandedCwd)
      }
    }

    servers.push({
      key,
      name: serverName,
      type: 'stdio',
      command: resolvedCommand,
      ...(args && args.length > 0 ? { args } : {}),
      env,
      cwd: resolvedCwd,
      sourceFile
    })
  }

  return servers
}

async function discoverServerRuntime(
  packageRoot: string,
  primary: JsonObject,
  diagnostics: PluginPackageDiagnostic[]
): Promise<ParsedPluginServerRuntime | undefined> {
  const cherryExt =
    isRecord(primary.extensions) && isRecord(primary.extensions['com.cherryai.studio'])
      ? primary.extensions['com.cherryai.studio']
      : undefined
  if (!cherryExt) return undefined

  const rawEntry =
    typeof cherryExt.entry === 'string'
      ? asNonEmptyString(cherryExt.entry)
      : isRecord(cherryExt.entry)
        ? asNonEmptyString(cherryExt.entry.server)
        : undefined
  if (!rawEntry) return undefined

  const normalizedEntry =
    rawEntry.startsWith('./') || rawEntry.startsWith('../') || path.isAbsolute(rawEntry) ? rawEntry : `./${rawEntry}`
  const resolvedEntry = await resolveContainedPath(packageRoot, normalizedEntry)
  if (!resolvedEntry) {
    diagnostics.push({
      level: 'error',
      code: 'SERVER_ENTRY_INVALID',
      message: `Declared server entry "${rawEntry}" does not exist or escapes package root`,
      path: rawEntry
    })
    return undefined
  }

  let isRegularFile = false
  try {
    isRegularFile = (await fs.promises.stat(resolvedEntry)).isFile()
  } catch {
    isRegularFile = false
  }
  if (!isRegularFile || !SERVER_ENTRY_EXTS.has(path.extname(resolvedEntry).toLowerCase())) {
    diagnostics.push({
      level: 'error',
      code: 'SERVER_ENTRY_INVALID',
      message: `Declared server entry "${rawEntry}" must be an existing .mjs, .js, or .cjs file`,
      path: rawEntry
    })
    return undefined
  }

  let isolation: 'shared' | 'dedicated' = 'shared'
  const rawIsolation = asNonEmptyString(cherryExt.isolation)
  if (rawIsolation !== undefined) {
    if (rawIsolation === 'shared' || rawIsolation === 'dedicated') {
      isolation = rawIsolation
    } else {
      diagnostics.push({
        level: 'warning',
        code: 'INVALID_ISOLATION_MODE',
        message: `Unsupported server isolation mode "${rawIsolation}", defaulting to "shared"`
      })
    }
  }

  let permissions: PluginGrantPermission[] | undefined
  if (cherryExt.permissions !== undefined) {
    const rawPermissions = Array.isArray(cherryExt.permissions)
      ? cherryExt.permissions.map(asNonEmptyString).filter((v): v is string => v !== undefined)
      : (asStringArray(cherryExt.permissions) ?? [])
    const expanded = expandPluginPermissionDeclarations(rawPermissions)
    for (const invalidPerm of expanded.unknown) {
      diagnostics.push({
        level: 'warning',
        code: 'INVALID_PERMISSION',
        message: `Ignored unsupported permission declaration "${invalidPerm}"`
      })
    }
    permissions = expanded.permissions
  }

  const networkHosts: string[] = []
  if (isRecord(cherryExt.network) && cherryExt.network.hosts !== undefined) {
    const rawHosts = asStringArray(cherryExt.network.hosts) ?? []
    for (const candidate of rawHosts) {
      const normalizedHost = candidate.trim().toLowerCase()
      if (!isExactPublicHostname(normalizedHost)) {
        diagnostics.push({
          level: 'warning',
          code: 'INVALID_NETWORK_HOST',
          message: `Ignored invalid network host declaration "${candidate}"`
        })
        continue
      }
      if (!networkHosts.includes(normalizedHost)) {
        networkHosts.push(normalizedHost)
      }
    }
  }

  const entryPath = path.relative(packageRoot, resolvedEntry).split(path.sep).join('/')
  return {
    entryPath,
    absoluteEntryPath: resolvedEntry,
    isolation,
    ...(permissions !== undefined ? { permissions } : {}),
    networkHosts
  }
}

/**
 * Parse a plugin package directory on disk.
 *
 * Resolution order:
 * 1. Canonical root `plugin.json` (Agent Plugins v1.0.0)
 * 2. Harness-prefixed manifests (`.codex-plugin/plugin.json`, `.antigravity-plugin/plugin.json`,
 *    `.claude-plugin/plugin.json`, `.cursor-plugin/plugin.json`, `.workbuddy-plugin/plugin.json`)
 * 3. Bare standalone `SKILL.md` package (wrapped as a single-skill plugin)
 */
export async function parsePluginPackage(
  packageRoot: string,
  options: ParsePluginPackageOptions = {}
): Promise<ParsedPluginPackage> {
  const realRoot = await fs.promises.realpath(packageRoot)
  const diagnostics: PluginPackageDiagnostic[] = []

  let primary: JsonObject | null = null
  let manifestSource = ''

  for (const candidate of PRIMARY_MANIFEST_CANDIDATES) {
    const parsed = await readJsonFileIfPresent(realRoot, candidate, diagnostics)
    if (parsed) {
      primary = parsed
      manifestSource = candidate
      break
    }
  }

  if (!primary) {
    // Support standalone SKILL.md packages as single-skill plugins
    const skillMdPath = await findSkillMdPath(realRoot)
    if (!skillMdPath) {
      throw new Error('Package does not contain plugin.json or SKILL.md')
    }
    const fallbackName = options.fallbackName ?? path.basename(realRoot)
    const meta = await parseSkillMetadata(realRoot, fallbackName, 'skills')
    const id = derivePluginIdFromName(meta.name || fallbackName)
    const displayName = meta.name || titleCasePluginName(id)
    return {
      id,
      name: id,
      version: meta.version ?? '0.0.0',
      ...(meta.description ? { description: meta.description } : {}),
      manifestSource: 'SKILL.md',
      display: {
        displayName,
        ...(meta.description ? { shortDescription: meta.description, longDescription: meta.description } : {}),
        ...(meta.author ? { developerName: meta.author, author: { name: meta.author } } : {}),
        ...(meta.tags && meta.tags.length > 0 ? { keywords: meta.tags } : {})
      },
      skills: [
        {
          id,
          name: displayName,
          ...(meta.description ? { description: meta.description } : {}),
          relativeDir: '.',
          absoluteDir: realRoot
        }
      ],
      mcpServers: [],
      diagnostics
    }
  }

  const rawName = asNonEmptyString(primary.name)
  if (!rawName) {
    throw new Error(`Manifest "${manifestSource}" is missing required field "name"`)
  }

  let id = rawName
  if (manifestSource === 'plugin.json') {
    if (!validatePluginName(rawName)) {
      throw new Error(
        `Manifest "plugin.json" has invalid plugin name "${rawName}" (must be 1-64 lowercase alphanumeric, "-", or "." with no "--" or "..")`
      )
    }
  } else if (!validatePluginName(rawName)) {
    id = derivePluginIdFromName(rawName)
    diagnostics.push({
      level: 'warning',
      code: 'NORMALIZED_PLUGIN_ID',
      message: `Normalized manifest name "${rawName}" to "${id}"`,
      path: manifestSource
    })
  }

  // Enrich display metadata from sibling harness manifests (e.g. cloudflare/skills)
  const enrichmentManifests: JsonObject[] = []
  for (const candidate of ENRICHMENT_MANIFEST_CANDIDATES) {
    if (candidate === manifestSource) continue
    const parsed = await readJsonFileIfPresent(realRoot, candidate, diagnostics)
    if (parsed) enrichmentManifests.push(parsed)
  }

  const version = asNonEmptyString(primary.version) ?? '0.0.0'
  const description = asNonEmptyString(primary.description)
  const display = await buildDisplayMetadata(realRoot, id, primary, enrichmentManifests, diagnostics)
  const skills = await discoverSkills(realRoot, primary, diagnostics)
  const mcpServers = await discoverMcpServers(
    realRoot,
    display.displayName,
    primary,
    options.pluginDataDir,
    diagnostics
  )
  const serverRuntime = await discoverServerRuntime(realRoot, primary, diagnostics)

  return {
    id,
    name: rawName,
    version,
    ...(description ? { description } : {}),
    manifestSource,
    display,
    skills,
    mcpServers,
    ...(serverRuntime ? { serverRuntime } : {}),
    diagnostics
  }
}
