import { execFile } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { Mutex } from 'async-mutex'
import { valid as semverValid } from 'semver'

import { application } from '@application'
import { loggerService } from '@logger'
import { BaseService, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { isWin } from '@main/core/platform'
import { t } from '@main/i18n'
import { regionService } from '@main/services/RegionService'
import {
  dedupePathSegments,
  getBinaryIsolatedHomeEnv,
  getBinaryShimsDir,
  mergeBinaryExecutionEnv,
  mergePathSuffixes
} from '@main/utils/binaryEnv'
import { getBinaryName, isManagedBinaryPath } from '@main/utils/binaryResolver'
import {
  findAllCommandsInEnv,
  findCommandInShellEnv,
  findExecutable,
  findMiseExecutable
} from '@main/utils/commandResolver'
import { isOutsidePath, isSameOrInside } from '@main/utils/file'
import { CHINA_PIP_INDEXES, OFFICIAL_PIP_INDEX, CHINA_NPM_REGISTRY } from '@main/utils/packageRegistry'
import { getInteractiveShellEnv, getRawShellEnv, refreshShellEnv } from '@main/utils/shellEnv'
import { LOCAL_CLI_AGENT_PRESETS } from '@shared/ai/localAgent'
import type { CustomToolDefinition } from '@shared/data/preference/preferenceTypes'
import {
  BINARY_INSTALL_PREFERENCE_KEY,
  isRuntimeDependency,
  PRESETS_BINARY_TOOLS,
  type RuntimeInterpreter,
  TOOL_KEY_RE,
  validateBinaryToolDefinition
} from '@shared/data/presets/binaryTools'
import { CODE_CLI_TOOL_PRESETS, CODE_CLI_TOOL_PRESET_BY_EXECUTABLE } from '@shared/data/presets/codeCliTools'
import type {
  BinaryApplication,
  BinaryAvailability,
  BinaryInstallByNameRequest,
  BinaryOperation,
  BinaryOperations,
  BinaryRemoveRequest,
  BinaryRemoveResult,
  BinaryToolInstalledSizes,
  BinaryToolSnapshot
} from '@shared/types/binary'
import { Semaphore } from '@shared/utils/async'

import { claudeNpmRegistries, resolveClaudeNpmPackage } from './claudeNpm'
import { sanitizedCommandError } from './commandError'
import { installToolDependencies } from './pipDependencies'
import { provideManagedPython } from './pythonRuntime'
import { SYSTEM_TOOL_LOCATIONS } from './systemToolLocations'
import { measureToolInstalledSize } from './toolInstalledSize'
import { readWindowsExecutableBitness } from './windowsExecutable'

const logger = loggerService.withContext('BinaryManager')

const execFileAsync = promisify(execFile)

// Env vars forwarded from the user shell into the mise subprocess. Deliberately
// excludes auth-token vars (GITHUB_TOKEN, GH_TOKEN, NPM_TOKEN, …) — the README
// commits us to public-registry installs only, and forwarding tokens would
// leak them into mise's error output and disk logs on install failures.
const MISE_PASSTHROUGH_ENV = [
  'PATH',
  'SystemRoot',
  'WINDIR',
  'ComSpec',
  'PATHEXT',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'NPM_CONFIG_REGISTRY',
  'PIP_INDEX_URL'
]

// Backend → default runtime spec. The runtime name must be a registered
// RuntimeInterpreter, so a new backend can't silently bypass isRuntimeDependency.
const RUNTIME_DEPS: Record<string, `${RuntimeInterpreter}@${string}`> = { npm: 'node@22', pipx: 'python@3.12' }

// Query commands (which/ls/registry/latest) finish in seconds. Installs are a
// different budget entirely: `use` may download a full runtime (node, python)
// plus the package, which routinely exceeds two minutes on slow networks —
// killing it mid-download surfaces as a bogus "install failed".
const MISE_COMMAND_TIMEOUT_MS = 120_000
const MISE_INSTALL_TIMEOUT_MS = 15 * 60_000

const REGISTRY_CACHE_TTL_MS = 10 * 60 * 1000
// `mise latest` for github: backends hits the rate-limited GitHub releases API,
// so lookups stay off the boot path and run with a small concurrency bound.
const LATEST_VERSIONS_CONCURRENCY = 4
const MISE_PRERELEASE_TOOLS = new Set(
  CODE_CLI_TOOL_PRESETS.filter((preset) => preset.misePrerelease).map((preset) => preset.miseTool)
)
const MISE_NPM_SHELL_OUT_TOOLS = new Set(
  CODE_CLI_TOOL_PRESETS.filter((preset) => preset.miseNpmShellOut).map((preset) => preset.miseTool)
)
const MISE_REQUIRED_PEERS = new Map(
  CODE_CLI_TOOL_PRESETS.flatMap((preset) =>
    preset.requiredPeer ? [[preset.miseTool, preset.requiredPeer] as const] : []
  )
)
const MISE_INSTALL_TIMEOUT_OVERRIDES = new Map(
  CODE_CLI_TOOL_PRESETS.flatMap((preset) =>
    preset.installTimeoutMs ? [[preset.miseTool, preset.installTimeoutMs] as const] : []
  )
)

// Asset-name tokens for a 64-bit Windows build. `(?i)` is a Rust inline flag —
// the pattern is compiled by mise, never by JS.
const WINDOWS_64BIT_ASSET_TOKENS: Record<'x64' | 'arm64', readonly string[]> = {
  x64: ['win64', 'x64', 'amd64', 'x86_64', 'x86-64', '64bit', '64-bit'],
  arm64: ['win-arm64', 'arm64', 'aarch64']
}
const windows64BitAssetPattern = (arch: 'x64' | 'arm64') =>
  `(?i)(?:^|[^a-z0-9])(?:${WINDOWS_64BIT_ASSET_TOKENS[arch].join('|')})(?:[^a-z0-9]|$)`

// Main-owned session state. Renderer windows receive operations only through
// snapshots, so this belongs to CacheService's internal tier rather than its
// cross-window shared mirror.
const BINARY_OPERATIONS_CACHE_KEY = 'feature.binary.install_states'
const INSTALLED_SIZES_CACHE_KEY = 'feature.binary.installed_sizes'
const INSTALLED_SIZE_TTL_MS = 300_000
const INSTALLED_SIZE_NULL_TTL_MS = 30_000

type InstalledSizesCache = {
  revision: number
  entries: Record<string, { identity: string; sizeBytes: number | null; expiresAt: number }>
}

function parseInstallUrl(value: string, setting: string): string | undefined {
  const trimmed = value.trim()
  if (!trimmed) return undefined
  let url: URL
  try {
    url = new URL(trimmed)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error()
  } catch {
    throw new Error(`${setting} must be a valid HTTP(S) URL`)
  }
  // Embedded credentials would flow into mise's environment and could be echoed
  // back through stderr into renderer-visible operation errors, logs, and the
  // copyable failure dialog. These settings address public registries/mirrors,
  // so reject userinfo outright instead of letting secrets transit error text.
  if (url.username || url.password) {
    throw new Error(`${setting} must not contain embedded credentials`)
  }
  return url.toString().replace(/\/$/, '')
}

// Ambient PIP_INDEX_URL comes from the user's login shell, not Cherry's install
// settings. A non-HTTP value there (e.g. a `file://` index) must not abort the
// whole isolated-env build and brick every mise operation with a misleading
// "pip index" error — it is left to pass through unchanged, exactly as an ambient
// NPM_CONFIG_REGISTRY is. Only Cherry's own explicit setting is strictly
// validated (parseInstallUrl throws to surface the user's own misconfiguration).
function parseAmbientUrl(value: string | undefined, setting: string): string | undefined {
  if (!value) return undefined
  try {
    return parseInstallUrl(value, setting)
  } catch {
    logger.warn(`Ignoring invalid ambient ${setting}; passing it through to mise unchanged`)
    return undefined
  }
}

function toPipxRegistryUrl(indexUrl: string): string {
  return `${indexUrl.replace(/\/+$/, '')}/{}/`
}

// Naming an index only means something if every layer moves with it: mise
// resolves the version through MISE_PIPX_REGISTRY_URL and hands the download to
// uv, which it only tells about an *extra* index (UV_INDEX) — so UV_DEFAULT_INDEX
// is what actually displaces pypi.org, and PIP_INDEX_URL covers a pipx fallback.
function pipIndexEnv(index: string): Record<string, string> {
  return {
    PIP_INDEX_URL: index,
    MISE_PIPX_REGISTRY_URL: toPipxRegistryUrl(index),
    UV_DEFAULT_INDEX: index,
    UV_INDEX_URL: index
  }
}

/** Comparable base name for a shim or bin file — Windows carries an extension and ignores case. */
function toShimStem(file: string): string {
  return isWin ? file.toLowerCase().replace(/\.(?:exe|cmd|bat)$/u, '') : file
}

/** Whether a shim file is present and executable, by the platform's rules. */
function isExecutableShim(shimPath: string): Promise<boolean> {
  return fsp.access(shimPath, isWin ? fs.constants.F_OK : fs.constants.X_OK).then(
    () => true,
    () => false
  )
}

// Single source of truth for tools shipped inside the app and extracted at
// boot. `internal` marks infrastructure (mise) excluded from the UI probe.
// Binary names are base names; .exe is appended on Windows at use sites.
// NOTE: the build-time list in scripts/download-binaries.js is intentionally
// separate — it additionally carries per-platform download URLs and checksums.
const BUNDLED_TOOLS: Array<{
  name: string
  binaries: string[]
  windowsBinaries?: string[]
  versionFile: string
  internal?: boolean
}> = [
  {
    name: 'mise',
    binaries: ['mise'],
    windowsBinaries: ['mise-shim'],
    versionFile: '.mise-version',
    internal: true
  },
  { name: 'bun', binaries: ['bun'], versionFile: '.bun-version' },
  { name: 'uv', binaries: ['uv', 'uvx'], versionFile: '.uv-version' },
  { name: 'rg', binaries: ['rg'], versionFile: '.rg-version' }
]

export type ManagedCliStatus = 'ready' | 'not_installed' | 'installing' | 'removing' | 'failed' | 'unknown'

export type ManagedCliInventoryEntry = {
  name: string
  status: ManagedCliStatus
  recipe?: string
  version?: string
}

/** A code-owned fixed tool definition. Structural — never a persisted custom entry. */
type FixedToolDefinition = {
  name: string
  tool: string
  npmAllowBuilds?: readonly string[]
  pipDependencies?: readonly string[]
  /** Version prefix the latest-version query is scoped to (`<tool>@<prefix>`). */
  latestVersionPrefix?: string
  /** Install timeout override in ms for large dependency trees (#19313). */
  installTimeoutMs?: number
}
type InstallableToolDefinition = CustomToolDefinition &
  Pick<FixedToolDefinition, 'npmAllowBuilds' | 'pipDependencies' | 'latestVersionPrefix' | 'installTimeoutMs'>
type MiseInstallEntry = { version?: string; active?: boolean; install_path?: string; installed?: boolean }

// One build's env and the facts derived from it, so no caller can pair them
// with another build's — see the `isolatedEnv` field comment.
type IsolatedEnvSnapshot = {
  env: Record<string, string>
  // Only Cherry's own China default may be retried against other indexes.
  usesDefaultChinaPipIndex: boolean
}

// The Windows ARM64 Claude install uses mise's HTTP backend, which lists it as
// `http:claude` while the recipe identity is `claude`.
const LEGACY_TOOL_IDENTITIES: ReadonlyMap<string, string> = new Map([
  ['http:claude', 'claude'],
  // The retired RTK preset used the short name that mise still lists for existing installs.
  ['rtk', 'aqua:rtk-ai/rtk']
])

// Code-owned catalog of the fixed tools Cherry ships: every Dependencies preset
// executable and every Code CLI executable mapped to its canonical mise recipe.
// Derived from the two preset sources so their names and recipes stay the single
// source of truth. Fixed definitions carry no requestedVersion — a version pin is
// a per-install / runtime fact, never part of the canonical identity.
// `mise ls --json` reports a backend's canonical key without bracketed tool
// options (for example `pipx:hermes-agent` instead of
// `pipx:hermes-agent[extras=web]`). Options affect installation but not the
// installed package identity, so every comparison goes through this normalizer.
// The normalized application fact does not prove bracketed install options such as
// Hermes's `extras=web`; those options are not observable in the mise listing.
const normalizeToolIdentity = (tool: string): string => {
  const identity = (tool.startsWith('core:') ? tool.slice('core:'.length) : tool).replace(/\[[^\]]*]/g, '')
  return LEGACY_TOOL_IDENTITIES.get(identity) ?? identity
}

function addNpmAllowBuildsOption(tool: string, packages?: readonly string[]): string {
  if (!packages?.length) return tool
  // mise 2026.7.14 splits ToolArg on `@` before parsing options, so scoped values use TOML Unicode escapes.
  const allowBuilds = JSON.stringify(packages).replaceAll('@', '\\u0040')
  const option = `allow_builds=${allowBuilds}`
  return tool.endsWith(']') ? `${tool.slice(0, -1)},${option}]` : `${tool}[${option}]`
}

const hasExecutableCandidateShim = async (shimPath: string): Promise<boolean> => {
  if (!fs.existsSync(shimPath)) return false
  try {
    await fsp.access(shimPath, isWin ? fs.constants.F_OK : fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

const agentCommands = new Set([
  ...CODE_CLI_TOOL_PRESETS.map((preset) => preset.executable),
  ...LOCAL_CLI_AGENT_PRESETS.flatMap((preset) => [
    preset.executable,
    ...(preset.aliases ?? []),
    ...(preset.terminalCli ? [preset.terminalCli.executable] : [])
  ])
])

async function findCommandShim(
  name: string,
  isRunnable: (file: string) => Promise<boolean>
): Promise<string | undefined> {
  const filenames =
    isWin && agentCommands.has(name) ? [getBinaryName(name), name + '.cmd', name + '.bat'] : [getBinaryName(name)]
  for (const filename of filenames) {
    const shim = path.join(getBinaryShimsDir(), filename)
    if (await isRunnable(shim)) return shim
  }
  return undefined
}

const FIXED_CATALOG: ReadonlyMap<string, FixedToolDefinition> = new Map<string, FixedToolDefinition>([
  ...PRESETS_BINARY_TOOLS.map((preset): [string, FixedToolDefinition] => [
    preset.name,
    {
      name: preset.name,
      tool: preset.tool,
      ...(preset.npmAllowBuilds?.length ? { npmAllowBuilds: preset.npmAllowBuilds } : {}),
      ...(preset.pipDependencies?.length ? { pipDependencies: preset.pipDependencies } : {})
    }
  ]),
  ...CODE_CLI_TOOL_PRESETS.map((preset): [string, FixedToolDefinition] => [
    preset.executable,
    {
      name: preset.executable,
      tool: preset.miseTool,
      ...(preset.npmAllowBuilds?.length ? { npmAllowBuilds: preset.npmAllowBuilds } : {}),
      ...(preset.latestVersionPrefix ? { latestVersionPrefix: preset.latestVersionPrefix } : {}),
      ...(preset.installTimeoutMs ? { installTimeoutMs: preset.installTimeoutMs } : {})
    }
  ])
])
// Re-exported for main-process callers and tests.
export { validateBinaryToolDefinition }

@Injectable('BinaryManager')
@ServicePhase(Phase.Background)
export class BinaryManager extends BaseService {
  private miseBin: string | null = null
  // Built lazily on first mise invocation, never in onInit(): the isolated env is
  // only ever consumed by runMise() (install/remove/search/query), none of
  // which run during init. buildIsolatedEnv() blocks on a region lookup
  // (regionService.isInChina, for China mirror selection) whose cache is cold on
  // every launch, so building it eagerly put a network round-trip on the
  // Background-phase critical path that gates allReady(), for a value most
  // launches never use. `isolatedEnvPromise` memoizes the in-flight build so
  // concurrent first callers share a single build and a single region lookup.
  // Cached as one snapshot because a preference change discards the build in
  // flight without cancelling it — a superseded build must not outlive its env.
  private isolatedEnv: IsolatedEnvSnapshot | null = null
  private isolatedEnvPromise: Promise<IsolatedEnvSnapshot> | null = null
  private registryCache: Array<{ name: string; tool: string }> | null = null
  private registryCacheTime = 0
  // Serializes custom-registry read-modify-write with filesystem mutations so
  // concurrent requests cannot lose definitions or interleave mise global changes.
  private readonly mutationMutex = new Mutex()
  // A global mutex serializes mise and custom-registry changes. This separate
  // guard prevents a same-tool request queued behind it from replacing the
  // operation state that belongs to the request already running or waiting. The
  // live routes are `installByName` (dedupe by one-shot target), `addCustom`
  // (dedupe by exact definition), and `remove` (dedupe by definition-only flag).
  private readonly activeMutations = new Map<
    string,
    | { action: 'installByName'; targetVersion?: string; promise: Promise<void> }
    | { action: 'repairBrokenManagedDsh'; targetVersion?: string; promise: Promise<void> }
    | { action: 'addCustom'; definition: CustomToolDefinition; promise: Promise<void> }
    | { action: 'remove'; definitionOnly: boolean; promise: Promise<BinaryRemoveResult> }
  >()
  private readonly installedSizeSemaphore = new Semaphore(2)
  private readonly installedSizeFlights = new Map<string, Promise<number | null>>()
  private latestVersionsPromise: Promise<Record<string, string>> | null = null
  // Monotonic counter bumped on every mutation that can change backend state or
  // durable definitions (add / install / update / remove / definition-only). A
  // forced latest-versions batch captures it before its slow `mise latest`
  // queries and discards its result if the count moved — replacing the former
  // definition-fingerprint race guard, which only saw definition changes and was
  // blind to backend-only installs and removals.
  private mutationRevision = 0
  // Set the first time onAllReady fires (once per instance). Distinguishes an
  // initial-bootstrap onInit (before onAllReady) from a post-restart onInit
  // (after onAllReady already fired) — see registerPreferenceInvalidation.
  private hasReachedAllReady = false
  private isShuttingDown = false
  private normalizationPromise: Promise<void> | null = null

  protected async onInit() {
    this.isShuttingDown = false
    this.normalizationPromise = null
    // Prime the process-wide login-shell snapshot for system tool discovery, CLIs, MCP, and agent
    // runtimes. Do not await it: consumers share shellEnv's memoized in-flight capture.
    void getRawShellEnv()
    // Install-env invalidation subscription: this Background service depends on
    // PreferenceService, a BeforeReady service. A Background onInit is fire-and-forget
    // and races BeforeReady/WhenReady (Application.bootstrap sets isBootstrapped only
    // after WhenReady but before awaiting Background), so PreferenceService is NOT
    // guaranteed initialized here on initial bootstrap. So the FIRST registration
    // happens in onAllReady (system-wide readiness, the sanctioned hook for a
    // Background service to reach another phase). onAllReady fires at most once per
    // instance and does not re-run on restart, while registerDisposable's subscription
    // is torn down on stop — so onInit re-registers on restart, gated on
    // hasReachedAllReady so it only touches PreferenceService once the app has fully
    // bootstrapped (always true by the time any restart runs).
    if (this.hasReachedAllReady) this.registerPreferenceInvalidation()
    await this.extractBundledBinaries()
    this.miseBin = await this.findMiseBin()
    if (!this.miseBin) {
      logger.warn('mise binary not found, binary management disabled')
      return
    }
    logger.info('mise binary found', { path: this.miseBin })
    // isolatedEnv is built lazily on first runMise() — see getIsolatedEnv() and
    // the isolatedEnv field comment. Building it here would block init on a
    // region lookup that nothing in the init path consumes.
  }

  protected override onAllReady(): void {
    // System-wide readiness: every phase (incl. BeforeReady's PreferenceService) is
    // initialized, so this is the safe first registration for a Background service,
    // and the first point at which reading/writing Preference is safe.
    this.hasReachedAllReady = true
    this.registerPreferenceInvalidation()

    // onAllReady is fire-and-forget. Own this deferred hygiene pass explicitly so
    // service stop can cancel it before start or join it once in flight.
    const handle = setTimeout(() => {
      if (this.isShuttingDown) return
      this.normalizationPromise = this.normalizeCustomDefinitions().catch((err) => {
        logger.warn('Failed to normalize binary custom registry', { error: this.errorMessage(err) })
      })
    }, 0)
    this.registerDisposable(() => clearTimeout(handle))
  }

  protected override async onStop(): Promise<void> {
    this.isShuttingDown = true
    this.bumpMutationRevision()
    if (this.normalizationPromise) await this.normalizationPromise
    this.normalizationPromise = null
  }

  /**
   * Subscribe to the install-affecting preferences (and proxy settings) so the
   * memoized isolated install env is rebuilt on the next mise invocation after a
   * change. Registered via registerDisposable so it is cleaned up on stop; the
   * onInit/onAllReady split above re-creates it across a service restart.
   */
  private registerPreferenceInvalidation() {
    const prefService = application.get('PreferenceService')
    this.registerDisposable(
      prefService.subscribeMultipleChanges(
        [BINARY_INSTALL_PREFERENCE_KEY, 'app.proxy.mode', 'app.proxy.url', 'app.proxy.bypass_rules'],
        () => {
          this.isolatedEnv = null
          this.isolatedEnvPromise = null
        }
      )
    )
  }

  /**
   * Probe which user-facing predefined tools have a bundled copy in cherry.bin.
   *
   * Bundled tools (bun, uv, rg) ship inside the app and are extracted at boot.
   * The UI uses this to distinguish "available (bundled)" from "managed"
   * vs "not installed" — see docs/dev/references/binary-manager/README.md.
   *
   * Returns a map of tool name → version string (from .{name}-version marker)
   * or null when the marker is missing. Absent keys mean the binary is not
   * bundled or hasn't been extracted yet.
   */
  private probeBundled(): Record<string, string | null> {
    const binDir = application.getPath('cherry.bin')
    const result: Record<string, string | null> = {}
    // Skip mise (internal infrastructure). Record every shipped executable so
    // aliases such as uvx resolve through the same bundled boundary as uv.
    for (const tool of BUNDLED_TOOLS.filter((t) => !t.internal)) {
      const version = this.readVersionMarker(path.join(binDir, tool.versionFile))
      for (const binary of tool.binaries) {
        if (fs.existsSync(path.join(binDir, getBinaryName(binary)))) result[binary] = version
      }
    }
    return result
  }

  /**
   * Probe which tools resolve on the user's login-shell PATH outside Cherry's
   * managed and bundled directories.
   */
  private async probeSystem(
    names: string[],
    runnableFallbacks = new Set<string>(),
    interactiveEnv?: Record<string, string>
  ): Promise<Record<string, string>> {
    if (names.length === 0) return {}
    const rawShellEnv = interactiveEnv ?? (await getRawShellEnv())
    const cherryDirs = [
      application.getPath('app.root'),
      application.getPath('cherry.bin'),
      application.getPath('feature.binary.data')
    ]
    const stripPathQuotes = (value: string) => (isWin ? value.trim().replace(/^"(.*)"$/u, '$1') : value.trim())
    const excluded = Object.entries(rawShellEnv)
      .filter(([key]) => key.toLowerCase() === 'path')
      .flatMap(([, value]) => value.split(isWin ? ';' : path.delimiter))
      .filter((entry) => {
        const candidate = stripPathQuotes(entry)
        return candidate && cherryDirs.some((root) => isSameOrInside(candidate, root))
      })
    const shellEnv = mergePathSuffixes(rawShellEnv, [], excluded)

    const entries = await Promise.all(
      names.map(async (name): Promise<[string, string] | null> => {
        let env = shellEnv
        const skipped = new Set<string>()
        for (;;) {
          const resolved = isWin
            ? findExecutable(name, { extensions: ['.exe', '.cmd', '.bat'], env })
            : await findCommandInShellEnv(name, env)
          if (!resolved || skipped.has(resolved)) break
          if (!agentCommands.has(name)) {
            return cherryDirs.some((dir) => isSameOrInside(resolved, dir)) ? null : [name, resolved]
          }
          if (!(await isManagedBinaryPath(resolved, cherryDirs))) return [name, resolved]
          skipped.add(resolved)
          env = mergePathSuffixes(env, [], [path.dirname(resolved)])
        }
        if (SYSTEM_TOOL_LOCATIONS[name]) {
          const installed = application.getPath(SYSTEM_TOOL_LOCATIONS[name])
          if ((await hasExecutableCandidateShim(installed)) && !(await isManagedBinaryPath(installed, cherryDirs))) {
            return [name, installed]
          }
        }
        return null
      })
    )
    const found = Object.fromEntries(entries.filter((entry): entry is [string, string] => entry !== null))
    const missing = names.filter((name) => !found[name])
    if (!isWin && !interactiveEnv && missing.length > 0) {
      try {
        return { ...found, ...(await this.probeSystem(missing, runnableFallbacks, await getInteractiveShellEnv())) }
      } catch (error) {
        // Without an unknown availability state, unresolved tools must remain a query error.
        if (missing.some((name) => !runnableFallbacks.has(name))) throw error
        logger.warn('Interactive discovery failed; keeping verified runnable tools', { error })
      }
    }
    return found
  }

  private activeMiseMutations = 0
  private miseInstallsCache: {
    miseBin: string
    value: Record<string, MiseInstallEntry[]>
    expiresAt: number
  } | null = null
  private miseInstallsInflight: {
    miseBin: string
    promise: Promise<Record<string, MiseInstallEntry[]>>
  } | null = null

  /** Clears the short-lived `mise ls --json` cache so manual re-detect reads fresh state. */
  public invalidateMiseInstallsCache(): void {
    this.miseInstallsCache = null
    this.miseInstallsInflight = null
  }

  private async withMiseMutation<T>(fn: () => Promise<T>): Promise<T> {
    this.activeMiseMutations++
    this.bumpMutationRevision()
    try {
      return await fn()
    } finally {
      this.activeMiseMutations = Math.max(0, this.activeMiseMutations - 1)
      this.bumpMutationRevision()
    }
  }

  private async listMiseInstalls(
    signal?: AbortSignal,
    options?: { allowCache?: boolean }
  ): Promise<Record<string, MiseInstallEntry[]>> {
    signal?.throwIfAborted()
    const miseBin = this.miseBin ?? ''
    const allowCache = options?.allowCache === true
    if (
      allowCache &&
      this.activeMiseMutations === 0 &&
      this.miseInstallsCache &&
      this.miseInstallsCache.miseBin === miseBin &&
      this.miseInstallsCache.expiresAt > Date.now()
    ) {
      return { ...this.miseInstallsCache.value }
    }
    const fetchFresh = async (): Promise<Record<string, MiseInstallEntry[]>> => {
      const startRevision = this.mutationRevision
      const { stdout } = await this.runMise(['ls', '--json'])
      const parsed: unknown = JSON.parse(stdout)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('mise ls --json returned a non-object shape')
      }
      for (const [spec, entries] of Object.entries(parsed)) {
        if (!Array.isArray(entries)) throw new Error(`mise ls --json returned invalid entries for ${spec}`)
        for (const entry of entries) {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            throw new Error(`mise ls --json returned an invalid install for ${spec}`)
          }
        }
      }
      const value = parsed as Record<string, MiseInstallEntry[]>
      // Never cache snapshots captured before or during a mise mutation.
      if (this.activeMiseMutations === 0 && this.mutationRevision === startRevision) {
        this.miseInstallsCache = { miseBin, value, expiresAt: Date.now() + 30_000 }
      }
      return value
    }

    if (!allowCache) {
      return { ...(await fetchFresh()) }
    }
    if (!this.miseInstallsInflight || this.miseInstallsInflight.miseBin !== miseBin) {
      const promise = fetchFresh().finally(() => {
        if (this.miseInstallsInflight?.promise === promise) this.miseInstallsInflight = null
      })
      this.miseInstallsInflight = { miseBin, promise }
    }
    const shared = this.miseInstallsInflight.promise
    if (!signal) return { ...(await shared) }
    const result = await new Promise<Record<string, MiseInstallEntry[]>>((resolve, reject) => {
      const onAbort = () => reject(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
      shared.then(
        (value) => {
          signal.removeEventListener('abort', onAbort)
          resolve(value)
        },
        (error) => {
          signal.removeEventListener('abort', onAbort)
          reject(error)
        }
      )
    })
    return { ...result }
  }

  /**
   * Return one weakly-consistent, main-computed view of custom definitions, live
   * availability, and session operations. This deliberately does not take the
   * mutation mutex: a slow install must not hide its already-published operation.
   */
  public async getToolSnapshots(requestedNames: string[]): Promise<Record<string, BinaryToolSnapshot>> {
    const definitions = this.getCustomDefinitions()
    const customDefinitions = definitions.filter((definition) => !FIXED_CATALOG.has(definition.name))
    const operations = application.get('CacheService').get<BinaryOperations>(BINARY_OPERATIONS_CACHE_KEY) ?? {}
    const definitionsByName = new Map(customDefinitions.map((definition) => [definition.name, definition]))
    const candidates = new Map<string, string>()
    const addCandidate = (name: string, tool: string) => {
      if (!candidates.has(name)) candidates.set(name, tool)
    }

    // Candidate recipes come from the code-owned fixed catalog and the custom
    // registry only. Fixed definitions are authoritative: a stale fixed-name entry
    // written by an older build is neither exposed as a custom definition nor
    // allowed to replace the recipe used to derive application state. Operations
    // never contribute a recipe — an operation-only name has no candidate and so
    // omits its application fact.
    for (const [name, definition] of FIXED_CATALOG) addCandidate(name, definition.tool)
    for (const definition of customDefinitions) addCandidate(definition.name, definition.tool)
    for (const name of requestedNames) addCandidate(name, name)

    const installed: Record<string, MiseInstallEntry[]> = {}
    // Backend state is derived once and drives the independent application fact:
    // a missing backend is `backend_unavailable`, a failed/malformed query is
    // `query_failed` with sanitized details. Neither may ever collapse a tool to `absent`.
    let queryFailureMessage: string | null = null
    if (this.miseBin) {
      try {
        Object.assign(installed, await this.listMiseInstalls())
      } catch (err) {
        queryFailureMessage = this.errorMessage(err)
        logger.warn('Failed to query installed versions via mise ls', {
          error: queryFailureMessage
        })
      }
    }

    for (const [spec] of Object.entries(installed)) {
      const name = normalizeToolIdentity(spec).split('@')[0]
      if (isRuntimeDependency(spec)) addCandidate(name, spec)
    }

    const installedFor = (tool: string) => {
      const normalized = normalizeToolIdentity(tool)
      const runtimeName = isRuntimeDependency(tool) ? normalized.split('@')[0] : undefined
      return (
        installed[normalized] ??
        Object.entries(installed).find(([spec]) => normalizeToolIdentity(spec) === normalized)?.[1] ??
        (runtimeName
          ? Object.entries(installed).find(([spec]) => normalizeToolIdentity(spec).split('@')[0] === runtimeName)?.[1]
          : undefined)
      )
    }
    const names = new Set([...requestedNames, ...definitionsByName.keys(), ...Object.keys(operations)])
    for (const [spec] of Object.entries(installed)) {
      const name = normalizeToolIdentity(spec).split('@')[0]
      if (isRuntimeDependency(spec)) names.add(name)
    }
    const bundled = this.probeBundled()

    // The application fact is independent of runnable availability. When the
    // backend cannot answer, every name is `unknown` with the reason — never a
    // misleading `absent` inferred from an empty query. For backends that omit
    // recipe options, `applied` proves package identity, not optional capabilities.
    const backendUnknown: BinaryApplication | null = !this.miseBin
      ? { status: 'unknown', reason: 'backend_unavailable' }
      : queryFailureMessage !== null
        ? { status: 'unknown', reason: 'query_failed', message: queryFailureMessage }
        : null

    type DerivedTool = { application?: BinaryApplication; mise?: { path: string; version?: string } }

    // The batched listing proves backend application identity; `mise which`
    // additionally proves every exposed shim still resolves a runnable target.
    const derive = async (name: string): Promise<DerivedTool> => {
      const tool = candidates.get(name)
      if (!tool) return {}

      if (backendUnknown) {
        const shimPath = this.miseBin && (await findCommandShim(name, hasExecutableCandidateShim))
        if (shimPath && (await this.resolveManagedBinaryPath(name))) {
          return { application: backendUnknown, mise: { path: shimPath } }
        }
        return { application: backendUnknown }
      }

      const entries = installedFor(tool)
      if (entries?.length) {
        const activeEntry = entries.find((entry) => entry.active)
        const version = activeEntry?.version ?? entries.at(-1)?.version
        if (!activeEntry) {
          // Installed artifacts are not an applied recipe. A leftover shim counts
          // as runnable only when mise itself can still resolve its target.
          const runnable = await this.resolveRunnableShim(name, tool)
          return {
            application: { status: 'broken', ...(version ? { version } : {}) },
            ...(runnable ? { mise: { path: runnable.path, ...(version ? { version } : {}) } } : {})
          }
        }
        const runnable = await this.resolveRunnableShim(name, tool)
        if (!runnable) {
          return { application: { status: 'broken', ...(version ? { version } : {}) } }
        }
        // The active entry proves the exact recipe is installed; the shim must also
        // resolve to THIS entry's install, not a same-named binary from another
        // backend entry in the isolated env. Otherwise `applied` would grant
        // Update/Uninstall authority over a foreign provider. When mise omits
        // install_path, fall back to the runnable-only check above.
        if (!(await this.isWithinInstall(activeEntry, runnable.canonical))) {
          return { application: { status: 'broken', ...(version ? { version } : {}) } }
        }
        if (!this.hasRequiredRuntimeDependencies(tool, runnable.canonical, activeEntry.install_path)) {
          return { application: { status: 'broken', ...(version ? { version } : {}) } }
        }
        return {
          application: { status: 'applied', ...(version ? { version } : {}) },
          mise: { path: runnable.path, ...(version ? { version } : {}) }
        }
      }

      const shimPath = await findCommandShim(name, hasExecutableCandidateShim)
      if (!shimPath) return { application: { status: 'absent' } }
      if (await this.resolveManagedBinaryPath(name)) {
        return { application: { status: 'conflict' }, mise: { path: shimPath } }
      }

      logger.warn('Ignoring stale mise shim with no resolvable install', { name, shimPath })
      return { application: { status: 'absent' } }
    }

    const derived = new Map(await Promise.all([...names].map(async (name) => [name, await derive(name)] as const)))
    const system = await this.probeSystem(
      [...names].filter((name) => agentCommands.has(name) || (!derived.get(name)?.mise && !(name in bundled))),
      new Set([...names].filter((name) => derived.get(name)?.mise || name in bundled))
    )
    const snapshots: Record<string, BinaryToolSnapshot> = {}
    for (const name of names) {
      const derivedTool = derived.get(name)!
      const mise = derivedTool.mise
      const availability: BinaryAvailability =
        agentCommands.has(name) && system[name]
          ? { source: 'system', path: system[name] }
          : mise
            ? {
                source: 'mise',
                path: mise.path,
                ...(mise.version ? { version: mise.version } : {})
              }
            : name in bundled
              ? {
                  source: 'bundled',
                  path: application.getPath('cherry.bin', getBinaryName(name)),
                  ...(bundled[name] ? { version: bundled[name] } : {})
                }
              : system[name]
                ? { source: 'system', path: system[name] }
                : { source: 'none' }
      const operation = operations[name]
      // External availability satisfies only untargeted failures; targeted
      // failures must remain visible so Retry repeats the requested version.
      const staleFailedInstall =
        operation?.status === 'failed' &&
        operation.action === 'install' &&
        operation.targetVersion === undefined &&
        (!derivedTool.application || derivedTool.application.status === 'absent') &&
        (availability.source === 'system' || availability.source === 'bundled')
      const staleInFlight = this.isStaleInFlightOperation(name, operation?.status)
      snapshots[name] = {
        name,
        ...(definitionsByName.has(name) ? { definition: definitionsByName.get(name)! } : {}),
        availability,
        ...(derivedTool.application ? { application: derivedTool.application } : {}),
        ...(operation && !staleFailedInstall && !staleInFlight ? { operation } : {})
      }
    }
    return snapshots
  }

  public async tryClearDownloadCaches<T>(clear: () => Promise<T>): Promise<T | null> {
    if (this.isShuttingDown || this.mutationMutex.isLocked()) return null
    return this.mutationMutex.runExclusive(clear)
  }

  public async getToolInstalledSizes(names: string[]): Promise<BinaryToolInstalledSizes> {
    const requested = [...new Set(names)]
    const empty = (): BinaryToolInstalledSizes => Object.fromEntries(requested.map((name) => [name, null]))
    const revision = this.mutationRevision
    const isCurrent = () =>
      revision === this.mutationRevision &&
      !this.isShuttingDown &&
      !this.mutationMutex.isLocked() &&
      this.activeMutations.size === 0
    if (!requested.length || !isCurrent()) return empty()

    let snapshots: Record<string, BinaryToolSnapshot>
    let installed: Record<string, MiseInstallEntry[]> = {}
    try {
      snapshots = await this.getToolSnapshots(requested)
      if (!isCurrent()) return empty()
      if (requested.some((name) => snapshots[name]?.availability.source === 'mise' && this.resolveDefinition(name))) {
        try {
          installed = await this.listMiseInstalls()
        } catch {
          // Leave attribution unproven so each mise candidate gets a negative cache entry.
        }
        if (!isCurrent()) return empty()
      }
    } catch {
      if (isCurrent()) {
        for (const name of requested)
          logger.warn('Unable to measure installed tool size', { name, reason: 'query_failed' })
      }
      return empty()
    }

    const results = await Promise.all(
      requested.map(async (name): Promise<[string, number | null]> => {
        const snapshot = snapshots[name]
        const definition = this.resolveDefinition(name)
        const source = snapshot?.availability.source
        if (
          !isCurrent() ||
          (!definition && source !== 'bundled') ||
          source === 'system' ||
          source === 'none' ||
          !source ||
          (definition && normalizeToolIdentity(definition.tool) === 'rust') ||
          (source === 'mise' && snapshot.application?.status !== 'applied')
        )
          return [name, null]

        let root: string | undefined
        let reason: string | undefined
        const entries = Object.entries(installed)
          .filter(([tool]) => normalizeToolIdentity(tool) === normalizeToolIdentity(definition?.tool ?? name))
          .flatMap(([, entries]) => entries)
          .filter((entry) => entry.active)
        try {
          if (source === 'bundled') {
            root = application.getPath('cherry.bin', getBinaryName(name))
          } else {
            const installPath = entries.length === 1 ? entries[0].install_path : undefined
            if (!installPath || !path.isAbsolute(installPath)) throw new Error('unproven_root')
            const dataRoot = application.getPath('feature.binary.data')
            if (!this.isInstallationRoot(dataRoot, installPath)) throw new Error('unproven_root')
            const canonicalData = await fsp.realpath(dataRoot)
            if (!isCurrent()) return [name, null]
            const canonicalRoot = await fsp.realpath(installPath)
            if (!isCurrent()) return [name, null]
            if (!this.isInstallationRoot(canonicalData, canonicalRoot)) throw new Error('unproven_root')
            const runnable = await this.resolveRunnableShim(name, definition!.tool)
            if (!isCurrent()) return [name, null]
            if (!runnable || isOutsidePath(path.relative(canonicalRoot, runnable.canonical))) {
              throw new Error('unproven_runnable')
            }
            root = canonicalRoot
          }
        } catch {
          reason = 'unproven_root'
        }
        if (!isCurrent()) return [name, null]
        const identity = JSON.stringify([
          source,
          definition?.tool,
          'version' in snapshot.availability ? snapshot.availability.version : null,
          snapshot.application?.status === 'applied' ? snapshot.application.version : null,
          entries,
          root
        ])
        const cache = application.get('CacheService')
        const cached = cache.get<InstalledSizesCache>(INSTALLED_SIZES_CACHE_KEY)
        const entry =
          cached?.revision === revision && Object.hasOwn(cached.entries, name) ? cached.entries[name] : undefined
        if (entry !== undefined && entry.identity === identity && entry.expiresAt > Date.now())
          return [name, entry.sizeBytes]

        const key = JSON.stringify([revision, name, identity])
        let flight = this.installedSizeFlights.get(key)
        if (!flight) {
          flight = this.installedSizeSemaphore.runExclusive(async () => {
            if (!isCurrent()) return null
            const measured = root
              ? await measureToolInstalledSize(root, source === 'bundled' ? 'file' : 'directory', { isCurrent })
              : { sizeBytes: null, reason: reason ?? 'unproven_root' }
            if (!isCurrent()) return null
            if (measured.sizeBytes === null) {
              logger.warn('Unable to measure installed tool size', { name, reason: measured.reason })
            }
            const current = cache.get<InstalledSizesCache>(INSTALLED_SIZES_CACHE_KEY)
            cache.set<InstalledSizesCache>(
              INSTALLED_SIZES_CACHE_KEY,
              {
                revision,
                entries: {
                  ...(current?.revision === revision ? current.entries : {}),
                  [name]: {
                    identity,
                    sizeBytes: measured.sizeBytes,
                    expiresAt:
                      Date.now() + (measured.sizeBytes === null ? INSTALLED_SIZE_NULL_TTL_MS : INSTALLED_SIZE_TTL_MS)
                  }
                }
              },
              INSTALLED_SIZE_TTL_MS
            )
            return measured.sizeBytes
          })
          this.installedSizeFlights.set(key, flight)
          void flight
            .finally(() => {
              if (this.installedSizeFlights.get(key) === flight) this.installedSizeFlights.delete(key)
            })
            .catch(() => undefined)
        }
        return [name, await flight]
      })
    )
    return isCurrent() ? Object.fromEntries(results) : empty()
  }

  private isInstallationRoot(dataRoot: string, candidate: string): boolean {
    const relative = path.relative(dataRoot, candidate)
    const components = relative.split(path.sep)
    return (
      !path.isAbsolute(relative) &&
      components.length === 3 &&
      components[0] === 'installs' &&
      components.every((component) => component !== '' && component !== '..')
    )
  }

  /**
   * Return a live Agent-facing CLI inventory without the Dependencies panel's
   * per-tool `mise which` verification. One `mise ls` and one shims listing are
   * sufficient for this read-only managed-tool surface.
   */
  public async getToolInventory(signal?: AbortSignal): Promise<readonly ManagedCliInventoryEntry[]> {
    signal?.throwIfAborted()
    const customDefinitions = this.getCustomDefinitions().filter((definition) => !FIXED_CATALOG.has(definition.name))
    const bundledNames = new Set(BUNDLED_TOOLS.filter((tool) => !tool.internal).flatMap((tool) => tool.binaries))
    const definitions = new Map<string, CustomToolDefinition | FixedToolDefinition>([
      ...FIXED_CATALOG,
      ...customDefinitions.map((definition) => [definition.name, definition] as const)
    ])
    const operations = application.get('CacheService').get<BinaryOperations>(BINARY_OPERATIONS_CACHE_KEY) ?? {}
    const installed: Record<string, MiseInstallEntry[]> = {}
    let queryFailed = false
    if (this.miseBin) {
      try {
        Object.assign(installed, await this.listMiseInstalls(signal, { allowCache: true }))
      } catch (err) {
        signal?.throwIfAborted()
        queryFailed = true
        logger.warn('Failed to query CLI inventory via mise ls', {
          error: err instanceof Error ? err.message : String(err)
        })
      }
    }

    for (const spec of Object.keys(installed)) {
      if (!isRuntimeDependency(spec)) continue
      const name = normalizeToolIdentity(spec).split('@')[0]
      if (!definitions.has(name)) definitions.set(name, { name, tool: spec })
    }

    const names = new Set([...definitions.keys(), ...bundledNames, ...Object.keys(operations)])
    const shimsDir = getBinaryShimsDir()
    const shimNames = new Map<string, string>()
    try {
      for (const entry of await fsp.readdir(shimsDir, { withFileTypes: true })) {
        if (!entry.isFile() && !entry.isSymbolicLink()) continue
        if (isWin && !['.exe', '.cmd', '.bat'].includes(path.extname(entry.name).toLowerCase())) continue
        shimNames.set(toShimStem(entry.name), path.join(shimsDir, entry.name))
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    signal?.throwIfAborted()

    const bundled = this.probeBundled()
    const installedFor = (tool: string): MiseInstallEntry[] | undefined => {
      const normalized = normalizeToolIdentity(tool)
      const runtimeName = isRuntimeDependency(tool) ? normalized.split('@')[0] : undefined
      return (
        installed[normalized] ??
        Object.entries(installed).find(([spec]) => normalizeToolIdentity(spec) === normalized)?.[1] ??
        (runtimeName
          ? Object.entries(installed).find(([spec]) => normalizeToolIdentity(spec).split('@')[0] === runtimeName)?.[1]
          : undefined)
      )
    }

    // An applied recipe whose bins are not named after it (core:rust exposes
    // rustc/cargo) has no eponymous shim. Ask mise for its bins — only for those
    // names, so the common case keeps costing one listing and no backend call.
    const shimlessTools = [...names].filter((name) => {
      const tool = definitions.get(name)?.tool
      return (
        tool !== undefined &&
        !agentCommands.has(name) &&
        !(name in bundled) &&
        !shimNames.has(toShimStem(name)) &&
        installedFor(tool)?.some((entry) => entry.active) === true
      )
    })
    const unobservable = new Set<string>()
    const exposedNames = new Set(
      (
        await Promise.all(
          shimlessTools.map(async (name) => {
            signal?.throwIfAborted()
            const bins = await this.resolveToolBinNames(definitions.get(name)!.tool, signal)
            if (bins === null) {
              unobservable.add(name)
              return null
            }
            const shims = bins.flatMap((bin) => {
              const shimPath = shimNames.get(toShimStem(bin))
              return shimPath ? [shimPath] : []
            })
            // Same permission bar the snapshot predicate applies: a present but
            // non-executable shim is not a runnable path.
            const executable = await Promise.all(shims.map((shimPath) => isExecutableShim(shimPath)))
            return executable.some(Boolean) ? name : null
          })
        )
      ).filter((name): name is string => name !== null)
    )

    const entries = [...names].map((name): ManagedCliInventoryEntry => {
      const definition = definitions.get(name)
      const installs = definition ? installedFor(definition.tool) : undefined
      const active = installs?.find((entry) => entry.active)
      const version = bundled[name] ?? active?.version ?? installs?.at(-1)?.version
      const runnable =
        name in bundled || (active !== undefined && (shimNames.has(toShimStem(name)) || exposedNames.has(name)))
      const operation = operations[name]
      const staleInFlight = this.isStaleInFlightOperation(name, operation?.status)
      const statusRules: ReadonlyArray<readonly [matches: boolean, status: ManagedCliStatus]> = [
        [!staleInFlight && operation?.status === 'installing', 'installing'],
        [!staleInFlight && operation?.status === 'removing', 'removing'],
        [operation?.status === 'failed', 'failed'],
        [queryFailed || unobservable.has(name), 'unknown'],
        [runnable, 'ready'],
        [!this.miseBin, 'unknown'],
        [Boolean(installs?.length), 'failed']
      ]
      const status = statusRules.find(([matches]) => matches)?.[1] ?? 'not_installed'

      return {
        name,
        status,
        ...(definition ? { recipe: definition.tool } : {}),
        ...(version ? { version } : {})
      }
    })

    signal?.throwIfAborted()
    return entries.sort((left, right) => left.name.localeCompare(right.name))
  }

  private async extractBundledBinaries(): Promise<void> {
    const platformKey = `${process.platform}-${process.arch}`
    const bundledDir = path.join(application.getPath('app.root.resources.binaries'), platformKey)
    const binDir = application.getPath('cherry.bin')
    await fsp.mkdir(binDir, { recursive: true })

    for (const tool of BUNDLED_TOOLS) {
      try {
        const binaries = [...tool.binaries, ...(isWin ? (tool.windowsBinaries ?? []) : [])].map((bin) =>
          getBinaryName(bin)
        )
        const versionPath = path.join(bundledDir, tool.versionFile)
        const bundledVersion = this.readVersionMarker(versionPath)
        if (!bundledVersion) {
          logger.error(`Expected bundled ${tool.name} version marker missing`, new Error(`Missing ${versionPath}`))
          continue
        }

        const missingBundled = binaries.filter((bin) => !fs.existsSync(path.join(bundledDir, bin)))
        if (missingBundled.length > 0) {
          logger.error(
            `Expected bundled ${tool.name} binaries missing`,
            new Error(`Missing ${missingBundled.join(', ')} in ${bundledDir}`)
          )
          continue
        }

        // Re-extract when any expected destination binary is missing, even if
        // the first one is present and the version marker matches — guards
        // against partial deletions / AV quarantine of secondary binaries
        // (e.g. uvx alongside uv).
        const installedVersion = this.readVersionMarker(path.join(binDir, tool.versionFile))
        const allDestsPresent = binaries.every((b) => fs.existsSync(path.join(binDir, b)))
        if (allDestsPresent && bundledVersion === installedVersion) continue

        // Copy each binary via dest.tmp + rename so an EBUSY on Windows
        // (binary in use) doesn't leave a half-written file at `dest`.
        for (const bin of binaries) {
          const src = path.join(bundledDir, bin)
          const dest = path.join(binDir, bin)
          const tmp = `${dest}.tmp-${process.pid}`
          await fsp.copyFile(src, tmp)
          if (!isWin) await fsp.chmod(tmp, 0o755)
          await fsp.rename(tmp, dest)
        }
        await fsp.writeFile(path.join(binDir, tool.versionFile), bundledVersion)
        logger.info(`Extracted bundled ${tool.name}`, { binDir, version: bundledVersion })
      } catch (err) {
        // Single-tool failure must not abort init — without this, an EBUSY
        // on (e.g.) bun would prevent mise/uv/rg from being extracted at all.
        logger.error(`Failed to extract bundled ${tool.name}`, err as Error)
      }
    }
  }

  private readVersionMarker(filePath: string): string | null {
    try {
      return fs.readFileSync(filePath, 'utf-8').trim() || null
    } catch {
      return null
    }
  }

  private async findMiseBin(): Promise<string | null> {
    const binaryName = getBinaryName('mise')

    const cherryBin = path.join(application.getPath('cherry.bin'), binaryName)
    if (fs.existsSync(cherryBin)) {
      return cherryBin
    }

    if (isWin) {
      try {
        return await findMiseExecutable()
      } catch (err) {
        logger.warn('mise lookup failed', { error: this.errorMessage(err) })
        return null
      }
    }

    return (await findAllCommandsInEnv(binaryName, process.env))[0] ?? null
  }

  // Intentionally isolates HOME/XDG to prevent mise from reading user-level
  // configs (.npmrc, .netrc, etc.). Only public registry installs are supported;
  // private registry auth tokens are not passed through.
  // NPM_CONFIG_REGISTRY and PIP_INDEX_URL are passed through and overridden
  // with mirror URLs for China users so that npm/pipx backends work reliably.
  private async buildIsolatedEnv(signal?: AbortSignal): Promise<IsolatedEnvSnapshot> {
    const env: Record<string, string> = {}

    for (const key of MISE_PASSTHROUGH_ENV) {
      const val = process.env[key]
      if (val !== undefined) {
        env[key] = val
      }
    }

    const installSettings = application.get('PreferenceService').get(BINARY_INSTALL_PREFERENCE_KEY)
    const githubMirror = parseInstallUrl(installSettings.githubMirror, 'GitHub mirror')
    const npmRegistry = parseInstallUrl(installSettings.npmRegistry, 'npm registry')
    const pipIndexUrl =
      parseInstallUrl(installSettings.pipIndexUrl, 'pip index') ?? parseAmbientUrl(env['PIP_INDEX_URL'], 'pip index')
    if (npmRegistry) env['NPM_CONFIG_REGISTRY'] = npmRegistry
    // A chosen index has to become uv's *default*, not just an extra one it may
    // consult: leaving pypi.org in place lets uv quietly source a version or a
    // transitive dependency the chosen index does not carry.
    if (pipIndexUrl) Object.assign(env, pipIndexEnv(pipIndexUrl))

    // Opt-in GitHub token: users who hit the 60 req/hr unauthenticated API
    // limit (shared NATs, CI, Codespaces) can set CHERRY_GITHUB_TOKEN to
    // raise it to 5000 req/hr. We deliberately do NOT pick up the ambient
    // GITHUB_TOKEN / GH_TOKEN to avoid forwarding the user's general shell
    // token into mise without consent.
    const cherryGhToken = process.env['CHERRY_GITHUB_TOKEN']
    if (cherryGhToken) {
      env['GITHUB_TOKEN'] = cherryGhToken
    }
    if (installSettings.githubToken) env['GITHUB_TOKEN'] = installSettings.githubToken

    // mise only defaults this when uv is already on PATH. Force bundled uv/uvx
    // for pipx tools so installs do not depend on a separate pipx executable.
    env['MISE_PIPX_UVX'] = '1'

    if (githubMirror) {
      const prefix = githubMirror
      env['MISE_URL_REPLACEMENTS'] = JSON.stringify({
        'https://github.com': `${prefix}/https://github.com`
      })
    }

    if (!installSettings.verifySignatures) {
      env['MISE_AQUA_COSIGN'] = 'false'
      env['MISE_AQUA_SLSA'] = 'false'
      env['MISE_AQUA_MINISIGN'] = 'false'
      env['MISE_AQUA_GITHUB_ATTESTATIONS'] = 'false'
    }

    const inChina = await regionService.isInChina(signal).catch((error) => {
      signal?.throwIfAborted()
      logger.debug('Region lookup unavailable for managed tools', { error })
      return false
    })
    signal?.throwIfAborted()
    let usesDefaultChinaPipIndex = false
    if (inChina) {
      if (!env['NPM_CONFIG_REGISTRY']) {
        env['NPM_CONFIG_REGISTRY'] = CHINA_NPM_REGISTRY
      }
      if (!env['PIP_INDEX_URL']) {
        env['PIP_INDEX_URL'] = CHINA_PIP_INDEXES[0]
        env['MISE_PIPX_REGISTRY_URL'] = toPipxRegistryUrl(CHINA_PIP_INDEXES[0])
        usesDefaultChinaPipIndex = true
      }
    }

    // Reuse the shared MISE_*/PATH merge (single source of truth in binaryEnv.ts),
    // prepending mise's own dir so a re-exec'd child mise resolves. HOME/XDG are
    // relocated *after* the merge — this isolation is scoped to the install
    // subprocess only; the shared execution env keeps the user's real HOME.
    const merged = mergeBinaryExecutionEnv(env, this.miseBin ? [path.dirname(this.miseBin)] : [])
    const isolatedHome = getBinaryIsolatedHomeEnv()
    Object.assign(merged, isolatedHome)

    if (isWin) {
      merged['USERPROFILE'] = merged['HOME']
    }

    // Keep directory creation aligned with platform-specific isolated-home keys.
    for (const key of [
      'MISE_DATA_DIR',
      'MISE_CONFIG_DIR',
      'MISE_CACHE_DIR',
      'MISE_STATE_DIR',
      'MISE_SHIMS_DIR',
      ...Object.keys(isolatedHome)
    ]) {
      fs.mkdirSync(merged[key], { recursive: true })
    }

    return { env: merged, usesDefaultChinaPipIndex }
  }

  /**
   * Lazily build (and memoize) the isolated mise env on first use. Deferred out
   * of onInit() because buildIsolatedEnv() blocks on a region lookup
   * (regionService.isInChina) that has no place on the startup critical path —
   * see the isolatedEnv field comment. The in-flight promise is cached so
   * concurrent first callers share a single build and a single region lookup; a
   * failed build is not cached, so a later call can retry once a transient cause
   * (e.g. mkdir failure) clears.
   */
  private getIsolatedEnv(signal?: AbortSignal): Promise<IsolatedEnvSnapshot> {
    signal?.throwIfAborted()
    if (this.isolatedEnv) {
      return Promise.resolve(this.isolatedEnv)
    }
    if (signal) return this.buildIsolatedEnv(signal)
    if (!this.isolatedEnvPromise) {
      const building = this.buildIsolatedEnv().then(
        (snapshot) => {
          if (this.isolatedEnvPromise === building) this.isolatedEnv = snapshot
          return snapshot
        },
        (err) => {
          if (this.isolatedEnvPromise === building) this.isolatedEnvPromise = null
          throw err
        }
      )
      this.isolatedEnvPromise = building
    }
    return this.isolatedEnvPromise
  }

  private async runMise(
    args: string[],
    opts?: {
      signal?: AbortSignal
      timeoutMs?: number
      includePrerelease?: boolean
      shellOutNpm?: boolean
      prependPath?: string
      env?: Record<string, string>
      // Pins the run to an already-resolved snapshot so a sequence of related
      // runs cannot straddle a rebuild triggered halfway through.
      snapshot?: IsolatedEnvSnapshot
    }
  ): Promise<{ stdout: string; stderr: string }> {
    if (!this.miseBin) {
      // Without mise there is nothing to run. The non-null assertion previously
      // used for the env would have silently fallen back to `process.env`,
      // leaking the user's real shell environment (API keys, HOME, the real
      // mise config) into the mise subprocess — defeating buildIsolatedEnv's
      // isolation. getIsolatedEnv() always resolves a fully-built isolated env.
      throw new Error('mise binary not available')
    }
    const isolatedEnv = (opts?.snapshot ?? (await this.getIsolatedEnv(opts?.signal))).env
    opts?.signal?.throwIfAborted()
    let env = isolatedEnv
    if (opts?.includePrerelease || opts?.shellOutNpm || opts?.prependPath || opts?.env) {
      env = { ...isolatedEnv }
      if (opts.includePrerelease) env['MISE_PRERELEASES'] = '1'
      if (opts.shellOutNpm) {
        env['MISE_NPM_SHELL_OUT'] = '1'
        env['MISE_NPM_PACKAGE_MANAGER'] = 'npm'
        // DSH's only transitive peer (dsh-scope) is silently skipped when npm
        // resolves with legacy peer semantics. The isolated HOME already blocks
        // user .npmrc, but an explicit opt-out makes the install deterministic
        // even if mise forwards extra npm config in the future (#19313).
        env['NPM_CONFIG_LEGACY_PEER_DEPS'] = 'false'
        env['NPM_CONFIG_FUND'] = 'false'
        env['NPM_CONFIG_AUDIT'] = 'false'
      }
      if (opts.prependPath) {
        const pathSeparator = isWin ? ';' : path.delimiter
        const pathKeys = Object.keys(env).filter((key) => key.toLowerCase() === 'path')
        const pathKey = pathKeys[0] || (isWin ? 'Path' : 'PATH')
        const pathValue = dedupePathSegments([
          opts.prependPath,
          ...pathKeys.flatMap((key) => (env[key] || '').split(pathSeparator))
        ]).join(pathSeparator)
        for (const key of pathKeys) delete env[key]
        env[pathKey] = pathValue
        if (!isWin) env.PATH = pathValue
      }
      if (opts.env) Object.assign(env, opts.env)
    }
    const timeoutMs = opts?.timeoutMs ?? MISE_COMMAND_TIMEOUT_MS
    const startedAt = Date.now()
    // cwd is always a throwaway tmp dir so mise never picks up a project-local
    // mise.toml from the main process's working directory.
    try {
      return await execFileAsync(this.miseBin, args, {
        cwd: os.tmpdir(),
        env,
        timeout: timeoutMs,
        ...(opts?.signal ? { signal: opts.signal, killSignal: 'SIGKILL' as const } : {})
      })
    } catch (error) {
      if (error instanceof Error) {
        // A timeout kill leaves stderr at whatever progress line mise printed
        // last — worthless as an error headline. Rewrite it; the elapsed check
        // distinguishes our timeout kill from an external kill (OOM, user).
        const killed = (error as { killed?: boolean }).killed === true
        if (killed && Date.now() - startedAt >= timeoutMs) {
          error.message = `mise ${args[0]} timed out after ${Math.round(timeoutMs / 1000)}s — a slow network or a runtime download can exceed the budget; retry or configure a mirror in install settings`
        }
        const stderr = (error as { stderr?: unknown }).stderr
        if (typeof stderr === 'string' && stderr.trim()) {
          const detail = stderr.trim()
          if (!error.message.includes(detail)) error.message = `${error.message}\n${detail}`
        }
      }
      throw error
    }
  }

  private async resolveManagedBinaryPath(toolName: string): Promise<string | null> {
    try {
      // `mise which` exits 0 if mise *thinks* the tool is installed; it does
      // not stat the resolved file. Verify the target before exposing it.
      const { stdout } = await this.runMise(['which', toolName])
      const resolved = stdout.trim().split(/\r?\n/)[0]
      if (!resolved) return null
      // mise commonly returns an alias path such as `installs/<tool>/latest/bin`.
      // Compare and expose the canonical target: otherwise a valid `latest` symlink
      // looks outside the active entry's versioned install_path and is misclassified
      // as a foreign/conflicting binary.
      const canonical = await fsp.realpath(resolved)
      await fsp.access(canonical, isWin ? fs.constants.F_OK : fs.constants.X_OK)
      return canonical
    } catch {
      return null
    }
  }

  /**
   * The executables a recipe exposes, by name. A tool name is not always one of
   * them: `core:rust` ships rustc/cargo and no `rust`, so a name-keyed
   * `mise which` reports a successful install as unusable. An uninstalled recipe
   * yields none.
   */
  private async resolveToolBinNames(tool: string, signal?: AbortSignal): Promise<string[] | null> {
    try {
      const { stdout } = await this.runMise(['bin-paths', tool, '--json'], { signal })
      const parsed: unknown = JSON.parse(stdout)
      if (!Array.isArray(parsed)) return null
      return parsed.flatMap((entry) =>
        entry && typeof (entry as { name?: unknown }).name === 'string' ? [(entry as { name: string }).name] : []
      )
    } catch {
      signal?.throwIfAborted()
      return null
    }
  }

  /**
   * The shim proving a recipe is runnable now, and the install target it resolves
   * to. The tool's own name is tried first; failing that, each executable the
   * recipe exposes must clear the same bar — a shim on Cherry's PATH whose target
   * `mise which --tool` still resolves for THIS recipe. So a recipe with no
   * eponymous bin stays verifiable, while a lost shim or an unresolvable target
   * stays unproven. Callers own the surrounding install facts: that an active
   * entry exists, and that the target belongs to it.
   */
  private async resolveRunnableShim(name: string, tool: string): Promise<{ path: string; canonical: string } | null> {
    const shimsDir = getBinaryShimsDir()
    const shim = await findCommandShim(name, isExecutableShim)
    if (shim) {
      const canonical = await this.resolveManagedBinaryPath(name)
      return canonical ? { path: shim, canonical } : null
    }
    // Agents launch a specific command. Only generic tools may be represented by a sibling binary.
    if (agentCommands.has(name)) return null
    const shims = new Map<string, string>()
    try {
      for (const entry of await fsp.readdir(shimsDir)) shims.set(toShimStem(entry), path.join(shimsDir, entry))
    } catch {
      // A fresh profile has no shims directory until its first managed install.
      return null
    }
    for (const binary of (await this.resolveToolBinNames(tool)) ?? []) {
      const shimPath = shims.get(toShimStem(binary))
      // A shim file that is present but not executable is not a runnable path,
      // exactly as for the tool's own name.
      if (!shimPath || !(await isExecutableShim(shimPath))) continue
      const resolved = await this.resolveMiseBinaryForTool(binary, tool)
      if (resolved) return { path: shimPath, canonical: resolved.canonicalPath }
    }
    return null
  }

  private parseMiseEntries(stdout: string): MiseInstallEntry[] {
    const parsed = JSON.parse(stdout) as MiseInstallEntry[] | Record<string, MiseInstallEntry[]>
    return (Array.isArray(parsed) ? parsed : Object.values(parsed)).flat()
  }

  /** Whether a resolved target belongs to the recipe's own active install. */
  private async isWithinInstall(entry: MiseInstallEntry, canonical: string): Promise<boolean> {
    // When mise omits install_path there is nothing to attribute against, so the
    // runnable proof stands on its own.
    if (typeof entry.install_path !== 'string') return true
    try {
      return !isOutsidePath(path.relative(await fsp.realpath(entry.install_path), canonical))
    } catch {
      return false
    }
  }

  /** Reports which installation check failed, using the same facts as the tool snapshot. */
  private async getRecipeRunnabilityFailure(name: string, tool: string): Promise<string | undefined> {
    const { stdout } = await this.runMise(['ls', '--json', tool])
    const entries = this.parseMiseEntries(stdout)
    const activeEntry = entries.find((entry) => entry.active)
    if (!activeEntry) return t('binary.verification.no_active_installation')

    const runnable = await this.resolveRunnableShim(name, tool)
    if (!runnable) return t('binary.verification.no_runnable_shim')
    if (!(await this.isWithinInstall(activeEntry, runnable.canonical))) {
      return t('binary.verification.unverified_installation')
    }
    if (!this.hasRequiredRuntimeDependencies(tool, runnable.canonical, activeEntry.install_path)) {
      return t('binary.verification.missing_runtime_dependency')
    }
    return undefined
  }

  /**
   * Whether a recipe declaring a required peer still has it, resolved the way the
   * tool's own runtime would. A recipe declaring none passes untouched, so this
   * costs nothing for the tools that install completely.
   *
   * Filesystem-based on purpose: `createRequire(...).resolve` caches misses in
   * the current process (observed on Node 24.22.2), so a Retry that reinstalls
   * the same version into the same directory would still read the pre-repair
   * miss and report failure until restart. Walking `node_modules` with
   * `fs.existsSync` observes package-tree changes within the same app session.
   *
   * The launcher path alone is not a reliable base on Windows: the default npm
   * global layout puts the launcher at the install prefix while the host can live
   * under the top package's own `node_modules`. The walk starts from the
   * launcher and from the top package's own entry so a nested host still
   * resolves and a missing peer still fails closed (#19313).
   *
   * A manifest alone is not proof: truncation can leave
   * `@deepseek-ai/dsh-scope/package.json` while omitting its exported
   * `lib/index.js`, which still throws `MODULE_NOT_FOUND` when
   * `dsh-agent-loop` imports it. The peer directory must also expose a runtime
   * entry, checked with the same filesystem-only probe so a same-process
   * reinstall is observed immediately.
   */
  private hasRequiredRuntimeDependencies(tool: string, entryPath: string, installPath?: string): boolean {
    const required = MISE_REQUIRED_PEERS.get(tool)
    if (!required) return true
    const topPackage = tool
      .split(':')
      .slice(1)
      .join(':')
      .replace(/\[[^\]]*\]/g, '')
    if (!topPackage || !topPackage.includes('/')) {
      // Non-scoped or unparseable spec: no package-entry fallback to try.
      return true
    }
    const hostDir =
      this.resolvePackageDirViaFilesystem(entryPath, required.host) ??
      this.resolvePackageDirFromTop(entryPath, installPath, topPackage, required.host)
    if (!hostDir) {
      // An absent host means the recipe restructured its packages, which is not
      // evidence that THIS install lost the peer — never fail a tool closed on it.
      return true
    }
    const peerDir =
      this.resolvePackageDirViaFilesystem(path.join(hostDir, 'package.json'), required.peer) ??
      this.resolvePackageDirFromTop(entryPath, installPath, topPackage, required.peer, hostDir)
    if (!peerDir) {
      logger.warn('Managed tool dependency tree is incomplete', {
        tool,
        ...required,
        hostDir
      })
      return false
    }
    if (!this.hasPeerRuntimeEntry(peerDir)) {
      logger.warn('Managed tool dependency tree is incomplete: peer entry missing', {
        tool,
        ...required,
        hostDir,
        peerDir
      })
      return false
    }
    return true
  }

  /**
   * Whether a resolved peer directory still exposes the runtime entry its host
   * imports. Filesystem-only (`readFileSync` + `existsSync`, never
   * `createRequire`) so a same-process reinstall that restores the entry is
   * observed without restarting the app (#19313).
   */
  private hasPeerRuntimeEntry(peerDir: string): boolean {
    let manifest: { main?: unknown; exports?: unknown }
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(peerDir, 'package.json'), 'utf-8')) as {
        main?: unknown
        exports?: unknown
      }
    } catch {
      return false
    }
    const candidates: string[] = []
    if (manifest && typeof manifest === 'object') {
      if (typeof manifest.main === 'string' && manifest.main) candidates.push(manifest.main)
      const exp = manifest.exports
      if (typeof exp === 'string') candidates.push(exp)
      else if (exp && typeof exp === 'object' && !Array.isArray(exp)) {
        const dot = (exp as Record<string, unknown>)['.']
        if (typeof dot === 'string') candidates.push(dot)
        else if (dot && typeof dot === 'object' && !Array.isArray(dot)) {
          for (const key of ['import', 'require', 'default']) {
            const value = (dot as Record<string, unknown>)[key]
            if (typeof value === 'string' && value) candidates.push(value)
          }
        }
      }
    }
    // Conventional entries cover dsh-scope's `lib/index.js` plus generic
    // layouts when the manifest omits an explicit entry.
    candidates.push(
      'lib/index.js',
      'dist/index.js',
      'index.js',
      'lib/index.cjs',
      'dist/index.cjs',
      'lib/index.mjs',
      'dist/index.mjs'
    )
    for (const entry of candidates) {
      try {
        const normalized = entry.replace(/^\.\//, '')
        if (!normalized || normalized.includes('\0')) continue
        if (fs.existsSync(path.join(peerDir, normalized))) return true
      } catch {
        continue
      }
    }
    return false
  }

  /**
   * Node-style `node_modules` walk without Node's resolution cache. Starts at
   * `startFile`'s directory and checks `<dir>/node_modules/<packageName>/package.json`
   * at each ancestor so a same-process reinstall is observed immediately.
   */
  private resolvePackageDirViaFilesystem(startFile: string, packageName: string): string | null {
    let dir: string
    try {
      dir = path.dirname(startFile)
    } catch {
      return null
    }
    for (let depth = 0; depth < 12; depth++) {
      const candidate = path.join(dir, 'node_modules', packageName)
      try {
        if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate
      } catch {
        // Unreadable level: keep walking up rather than failing closed.
      }
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
    return null
  }

  /**
   * Locate a package that may live under the top-level npm package rather than
   * alongside the launcher (Windows npm prefix: launcher at the prefix, host
   * nested under `<prefix>/node_modules/<top>/node_modules`). Checks the top
   * package dir itself plus a walk from it so nested, sibling-hoisted, and
   * prefix-hoisted layouts all resolve.
   */
  private resolvePackageDirFromTop(
    entryPath: string,
    installPath: string | undefined,
    topPackage: string,
    packageName: string,
    excludeDir?: string
  ): string | null {
    const candidateBases: string[] = []
    if (typeof installPath === 'string' && installPath) candidateBases.push(installPath)
    try {
      const launcherDir = path.dirname(entryPath)
      candidateBases.push(launcherDir, path.dirname(launcherDir))
    } catch {
      // entryPath without a dirname: fall back to installPath candidates only.
    }
    // The walk from the launcher already covers hoisted layouts; this pass
    // covers the nested-under-top layout the launcher walk cannot descend into.
    for (const base of candidateBases) {
      for (const topDir of [
        path.join(base, 'node_modules', topPackage),
        path.join(base, 'lib', 'node_modules', topPackage)
      ]) {
        let isTop = false
        try {
          isTop = fs.existsSync(path.join(topDir, 'package.json'))
        } catch {
          continue
        }
        if (!isTop) continue
        // Nested directly under the top package first (exact Windows layout).
        const nested = path.join(topDir, 'node_modules', packageName)
        try {
          if (fs.existsSync(path.join(nested, 'package.json')) && nested !== excludeDir) return nested
        } catch {
          // Fall through to the walk below.
        }
        const walked = this.resolvePackageDirViaFilesystem(path.join(topDir, 'package.json'), packageName)
        if (walked && walked !== excludeDir) return walked
      }
    }
    // Last resort: the top package itself may be resolvable from the launcher
    // walk (e.g. `<prefix>/node_modules/<top>`), then the nested check above
    // applies on the next call. Directly walking for the target from the top
    // entry keeps that path single-hop.
    const topDir =
      this.resolvePackageDirViaFilesystem(entryPath, topPackage) ??
      (typeof installPath === 'string' && installPath
        ? this.resolvePackageDirViaFilesystem(path.join(installPath, 'package.json'), topPackage)
        : null)
    if (topDir && topDir !== excludeDir) {
      const nested = path.join(topDir, 'node_modules', packageName)
      try {
        if (fs.existsSync(path.join(nested, 'package.json'))) return nested
      } catch {
        // Fall through to null below.
      }
    }
    return null
  }

  /**
   * Whether the required peer is verified missing (not just a missing shim).
   * Returns true when the peer loss is verified from the active install —
   * either via a runnable target, or, when truncation also took the shim,
   * directly from the entry's `install_path`. A missing shim with a present
   * peer (or an unverifiable tree: no `install_path`, no resolvable host)
   * returns false so callers keep the generic runnable failure and avoid
   * destructive repair of an intact tree. Without the install-path probe a
   * shim+peer loss would slip past the clean-reinstall gate: plain
   * `mise use` no-ops on the still-active version and `reshim` recreates
   * the shim over the same peer-less tree, so every Retry would fail the
   * post-install gate the same way (#19313).
   */
  private async isPeerMissing(definition: InstallableToolDefinition): Promise<boolean> {
    if (!MISE_REQUIRED_PEERS.has(definition.tool)) return false
    try {
      const { stdout } = await this.runMise(['ls', '--json', definition.tool])
      const entries = Object.values(JSON.parse(stdout) as Record<string, MiseInstallEntry[]>).flat()
      const activeEntry = entries.find((entry) => entry.active)
      if (!activeEntry) return false
      const runnable = await this.resolveRunnableShim(definition.name, definition.tool)
      if (!runnable) {
        if (typeof activeEntry.install_path !== 'string' || !activeEntry.install_path) return false
        return !this.hasRequiredRuntimeDependencies(definition.tool, activeEntry.install_path, activeEntry.install_path)
      }
      if (!(await this.isWithinInstall(activeEntry, runnable.canonical))) return false
      return !this.hasRequiredRuntimeDependencies(definition.tool, runnable.canonical, activeEntry.install_path)
    } catch {
      return false
    }
  }

  /**
   * Public peer verification for launchers (e.g. DeepSeek Harness) that only
   * hold a snapshot. Snapshots collapse a missing shim and a verified peer
   * loss to the same `broken` + `none` shape, so launch must not name the peer
   * from the snapshot alone — it asks here whether the peer is actually gone.
   */
  public async isToolPeerMissing(name: string): Promise<boolean> {
    const definition = this.resolveDefinition(name)
    if (!definition) return false
    return this.isPeerMissing(definition)
  }

  private async resolveMiseBinaryForTool(
    binaryName: string,
    toolSpec: string
  ): Promise<{ path: string; canonicalPath: string } | null> {
    try {
      const { stdout } = await this.runMise(['which', binaryName, '--tool', toolSpec])
      const resolved = stdout.trim().split(/\r?\n/)[0]
      if (!resolved || !path.isAbsolute(resolved)) return null
      const canonicalPath = await fsp.realpath(resolved)
      await fsp.access(canonicalPath, isWin ? fs.constants.F_OK : fs.constants.X_OK)
      return { path: resolved, canonicalPath }
    } catch {
      return null
    }
  }

  private async resolveExactRuntime(runtime: string): Promise<string> {
    const separator = runtime.lastIndexOf('@')
    const runtimeTool = runtime.slice(0, separator)
    const requestedVersion = runtime.slice(separator + 1)
    const exactVersion = semverValid(requestedVersion)
    if (exactVersion) return `${runtimeTool}@${exactVersion}`

    const { stdout } = await this.runMise(['latest', '--minimum-release-age', '0s', runtime])
    const resolvedVersion = semverValid(stdout.trim().split(/\r?\n/)[0])
    if (!resolvedVersion) throw new Error(`mise did not resolve an exact runtime version for ${runtime}`)
    return `${runtimeTool}@${resolvedVersion}`
  }

  private async resolveHealthyNpmRuntimeBin(runtime: string): Promise<string | null> {
    const [runtimeNode, runtimeNpm, activeNode] = await Promise.all([
      this.resolveMiseBinaryForTool('node', runtime),
      this.resolveMiseBinaryForTool('npm', runtime),
      this.resolveManagedBinaryPath('node')
    ])
    if (!runtimeNode || !runtimeNpm || !activeNode) return null

    const canonicalRuntimeNode = isWin ? runtimeNode.canonicalPath.toLowerCase() : runtimeNode.canonicalPath
    const canonicalActiveNode = isWin ? activeNode.toLowerCase() : activeNode
    if (canonicalRuntimeNode !== canonicalActiveNode) return null

    const nodeBin = isWin ? path.dirname(runtimeNode.path).toLowerCase() : path.dirname(runtimeNode.path)
    const npmBin = isWin ? path.dirname(runtimeNpm.path).toLowerCase() : path.dirname(runtimeNpm.path)
    return nodeBin === npmBin ? path.dirname(runtimeNpm.path) : null
  }

  private async prepareNpmRuntime(runtime: string): Promise<string> {
    const exactRuntime = await this.resolveExactRuntime(runtime)
    // A fuzzy use can trust a stale alias whose node target is missing. Activate
    // an exact version, verify both launchers, then force-reinstall if needed.
    await this.runMise(['use', '-g', '--pin', exactRuntime], { timeoutMs: MISE_INSTALL_TIMEOUT_MS })

    let runtimeBin = await this.resolveHealthyNpmRuntimeBin(exactRuntime)
    if (!runtimeBin) {
      await this.runMise(['install', '--force', exactRuntime], { timeoutMs: MISE_INSTALL_TIMEOUT_MS })
      await this.runMise(['use', '-g', '--pin', exactRuntime], { timeoutMs: MISE_INSTALL_TIMEOUT_MS })
      runtimeBin = await this.resolveHealthyNpmRuntimeBin(exactRuntime)
    }
    if (!runtimeBin) throw new Error(`mise runtime is not runnable after reinstall: ${exactRuntime}`)
    return runtimeBin
  }

  private async installPipxTool(
    args: string[],
    pythonPath: string,
    includePrerelease: boolean,
    timeoutMs: number = MISE_INSTALL_TIMEOUT_MS
  ): Promise<void> {
    // mise's pipx backend shells out to uv, which honours UV_PYTHON — so mise
    // never needs a Python of its own, and none is passed to `mise use`.
    const pythonEnv = {
      UV_PYTHON: pythonPath,
      UV_PYTHON_DOWNLOADS: 'never',
      UV_HTTP_TIMEOUT: '30',
      UV_HTTP_RETRIES: '2'
    }
    // Every attempt runs against the snapshot the decision came from: an index
    // the user chose is used as-is, since retrying elsewhere would silently pull
    // packages from somewhere they did not ask for.
    const snapshot = await this.getIsolatedEnv()
    const opts = { timeoutMs, includePrerelease, snapshot }
    if (!snapshot.usesDefaultChinaPipIndex) {
      await this.runMise(args, { ...opts, env: pythonEnv })
      return
    }

    const failures: string[] = []
    for (const index of [...CHINA_PIP_INDEXES, OFFICIAL_PIP_INDEX]) {
      try {
        await this.runMise(args, { ...opts, env: { ...pythonEnv, ...pipIndexEnv(index) } })
        return
      } catch (error) {
        failures.push(`${new URL(index).host}: ${this.errorMessage(error)}`)
      }
    }
    throw new Error(`No PyPI index could install the tool\n${failures.join('\n')}`)
  }

  private async enforcePipDependencies(
    definition: InstallableToolDefinition,
    dependencies: readonly string[]
  ): Promise<void> {
    const { stdout } = await this.runMise(['ls', '--json', definition.tool])
    const entries = this.parseMiseEntries(stdout)
    const installPath = entries.find((entry) => entry.active)?.install_path
    if (!installPath) throw new Error(`mise did not report an active install path for ${definition.name}`)

    const snapshot = await this.getIsolatedEnv()
    if (!snapshot.usesDefaultChinaPipIndex) {
      await installToolDependencies({ installPath, dependencies, env: snapshot.env })
      return
    }

    const failures: string[] = []
    for (const index of [...CHINA_PIP_INDEXES, OFFICIAL_PIP_INDEX]) {
      try {
        await installToolDependencies({ installPath, dependencies, env: { ...snapshot.env, ...pipIndexEnv(index) } })
        return
      } catch (error) {
        failures.push(`${new URL(index).host}: ${this.errorMessage(error)}`)
      }
    }
    throw new Error(`No PyPI index could install the pinned dependencies of ${definition.name}\n${failures.join('\n')}`)
  }

  /**
   * Drop the global Python selection older Cherry versions wrote for the pipx
   * backend. Cherry provisions the interpreter itself now, so its own leftover
   * entry leaves mise reporting a runtime it no longer owns as active. A
   * selection the user made by adding Python as a custom tool stays theirs.
   *
   * `--no-prune` is what keeps this to the config file: `mise unuse` uninstalls
   * the version too by default, and the tools an earlier version installed hold
   * a `pyvenv.cfg` pointing straight into that install directory.
   */
  private async releaseMisePythonSelection(): Promise<void> {
    const runtimeName = RUNTIME_DEPS.pipx.split('@')[0]
    const userOwned = this.getCustomDefinitions().some(
      (entry) => normalizeToolIdentity(entry.tool).split('@')[0] === runtimeName
    )
    if (userOwned) return
    try {
      await this.runMise(['unuse', '-g', '--no-prune', runtimeName])
    } catch (error) {
      // The tool itself installed; a leftover selection is not worth failing over.
      logger.warn('Failed to drop the legacy mise Python selection', { error: this.errorMessage(error) })
    }
  }

  private async installWithMise(
    definition: InstallableToolDefinition,
    targetVersion: string | undefined,
    definitions: CustomToolDefinition[],
    opts?: { forceCleanReinstall?: boolean; cleanVersion?: string }
  ): Promise<string> {
    const requested = targetVersion ?? definition.requestedVersion ?? 'latest'
    const backend = definition.tool.split(':')[0]
    const defaultRuntime = RUNTIME_DEPS[backend]
    const runtimeName = defaultRuntime?.split('@')[0]
    const pinnedRuntime = runtimeName
      ? definitions.find((entry) => {
          const runtimeTool = entry.tool.startsWith('core:') ? entry.tool.slice('core:'.length) : entry.tool
          return isRuntimeDependency(entry.tool) && runtimeTool.split('@')[0] === runtimeName
        })
      : undefined
    // The narrow template type is RUNTIME_DEPS's guarantee; the local is just a
    // `<tool>@<version>` command fragment, which the pinned-runtime branch widens.
    let runtime: string | undefined = defaultRuntime
    if (pinnedRuntime) {
      const runtimeTool = pinnedRuntime.tool.replace(/@[^@]+$/, '')
      const runtimeVersion = pinnedRuntime.requestedVersion ?? (await this.getInstalledVersion(runtimeTool))
      runtime = `${runtimeTool}@${runtimeVersion}`
    }
    if (definition.tool === 'claude' && isWin && process.arch === 'arm64') {
      const registries = claudeNpmRegistries((await this.getIsolatedEnv()).env.NPM_CONFIG_REGISTRY)
      for (const [index, source] of registries.entries()) {
        try {
          const pkg = await resolveClaudeNpmPackage(source, requested)
          await this.runMise(['use', '-g', pkg.toolSpec], { timeoutMs: MISE_INSTALL_TIMEOUT_MS })
          await this.runMise(['reshim'])
          return await this.getInstalledVersion(definition.tool, pkg.version)
        } catch (error) {
          if (index === registries.length - 1) throw error
          logger.warn('Claude npm source failed; trying fallback', {
            registry: source,
            error: this.errorMessage(error)
          })
        }
      }
    }
    // A tool pinned to a version line resolves "latest" inside that line. The
    // github backend orders releases by creation date, so an unprefixed
    // "latest" would resolve to whichever release was published last — a patch
    // of an older line can outrank the newer line's prerelease.
    const resolvedRequest =
      requested === 'latest' && definition.latestVersionPrefix ? definition.latestVersionPrefix : requested
    const toolSpec = `${addNpmAllowBuildsOption(definition.tool, definition.npmAllowBuilds)}@${resolvedRequest}`
    const includePrerelease = MISE_PRERELEASE_TOOLS.has(definition.tool)
    const shellOutNpm = MISE_NPM_SHELL_OUT_TOOLS.has(definition.tool)
    const releaseAgeArgs = includePrerelease ? ['--minimum-release-age', '0s'] : []
    // DSH's 455-package graph needs ~12 min for resolution alone; the shared
    // 15 min budget truncates downloads on Windows + AV and drops the
    // transitive dsh-scope peer (#19313).
    const installTimeoutMs =
      definition.installTimeoutMs ?? MISE_INSTALL_TIMEOUT_OVERRIDES.get(definition.tool) ?? MISE_INSTALL_TIMEOUT_MS

    // Provision the npm runtime before any destructive repair: if Node lookup
    // fails, Retry must keep the existing tree so the base path still applies.
    // A missing shim alone must not wipe an otherwise intact install.
    const runtimeBin = shellOutNpm && runtime ? await this.prepareNpmRuntime(runtime) : undefined

    // A truncated tree still reports an active version, so a plain `mise use`
    // can no-op on the same version and leave the missing peer behind. Wipe
    // the affected install first so the retry below performs a full reinstall
    // (#19313). Scoped to the broken version when known; `--all` is only the
    // fallback when the active version cannot be proven.
    // `--no-prune` keeps `unuse` to the config file: without it pinned mise
    // `2026.7.14` with `MISE_YES=1` also uninstalls every cached version, so a
    // failed download would delete an unreferenced version the scoped uninstall
    // below would have preserved.
    if (opts?.forceCleanReinstall) {
      try {
        await this.runMise(['unuse', '-g', '--no-prune', definition.tool], { timeoutMs: installTimeoutMs })
      } catch (error) {
        logger.warn('Failed to unuse incomplete tool before reinstall', {
          name: definition.name,
          error: this.errorMessage(error)
        })
      }
      if (opts.cleanVersion) {
        await this.runMise(['uninstall', `${definition.tool}@${opts.cleanVersion}`], {
          timeoutMs: installTimeoutMs
        })
      } else {
        await this.runMise(['uninstall', '--all', definition.tool], { timeoutMs: installTimeoutMs })
      }
      await this.runMise(['reshim'])
    }
    // Cherry provisions Python itself, so the pipx runtime stays out of `mise
    // use` — naming it there is what makes mise fetch its own Python.
    const pythonPath =
      backend === 'pipx' && runtime
        ? await provideManagedPython(runtime.slice(runtime.lastIndexOf('@') + 1), (await this.getIsolatedEnv()).env)
        : undefined
    const useArgs = [
      'use',
      '-g',
      ...releaseAgeArgs,
      ...(!shellOutNpm && runtime && !pythonPath ? [runtime] : []),
      toolSpec
    ]

    if (pythonPath) {
      await this.installPipxTool(useArgs, pythonPath, includePrerelease, installTimeoutMs)
      await this.releaseMisePythonSelection()
      if (definition.pipDependencies?.length) {
        await this.enforcePipDependencies(definition, definition.pipDependencies)
      }
    } else {
      await this.runMise(useArgs, {
        timeoutMs: installTimeoutMs,
        includePrerelease,
        shellOutNpm,
        prependPath: runtimeBin
      })
    }
    await this.runMise(['reshim'])
    await this.prefer64BitWindowsAsset(definition, requested, includePrerelease, releaseAgeArgs)
    return this.getInstalledVersion(definition.tool, requested)
  }

  /**
   * @quirk mise-windows-64bit-asset-regex: Inspect PE bitness after Windows github: installs and reinstall once with 64-bit matching_regex if i386 was picked
   * @why Bundled mise 2026.7.14 treats win32/win64 as OS tokens rather than architecture tokens, installing 32-bit binaries that fail with STATUS_DLL_NOT_FOUND
   * @revisit Remove once bundled mise distinguishes win32 vs win64 architectures in asset_matcher.rs
   */
  private async prefer64BitWindowsAsset(
    definition: InstallableToolDefinition,
    requested: string,
    includePrerelease: boolean,
    releaseAgeArgs: string[]
  ): Promise<void> {
    try {
      const arch = process.arch
      if (!isWin || (arch !== 'x64' && arch !== 'arm64')) return
      if (!definition.tool.startsWith('github:') || definition.tool.includes('[')) return

      let runnable: { path: string; canonical: string } | null
      try {
        runnable = await this.resolveRunnableShim(definition.name, definition.tool)
      } catch {
        return
      }
      if (!runnable) return

      let bitness: 32 | 64 | null
      try {
        bitness = await readWindowsExecutableBitness(runnable.canonical)
      } catch {
        return
      }
      if (bitness !== 32) return

      let version = requested
      try {
        version = (await this.getInstalledVersion(definition.tool, requested)) || requested
      } catch {
        // Version lookup must not invalidate the successful initial install.
      }

      const backup = await this.backupMiseInstall(definition.tool, version)
      if (!backup) {
        logger.warn('Skipped the 64-bit Windows asset retry because the current install could not be staged locally', {
          name: definition.name,
          tool: definition.tool,
          version
        })
        return
      }
      const narrowedSpec = `${definition.tool}[matching_regex=${windows64BitAssetPattern(arch)}]@${version}`
      try {
        await this.runMise(['use', '-g', '--force', ...releaseAgeArgs, narrowedSpec], {
          timeoutMs: MISE_INSTALL_TIMEOUT_MS,
          includePrerelease
        })
        await this.runMise(['reshim'])
      } catch {
        let restored = false
        try {
          await fsp.mkdir(backup.installPath, { recursive: true })
          await fsp.cp(backup.copyPath, backup.installPath, { recursive: true })
          if (!backup.hadMarker) await fsp.rm(backup.markerPath, { force: true })
          await this.runMise(['reshim'])
          const { stdout } = await this.runMise(['ls', '--json', definition.tool])
          const entries = this.parseMiseEntries(stdout)
          restored =
            entries.some((entry) => entry.version === version && entry.installed !== false) &&
            !!(await this.resolveRunnableShim(definition.name, definition.tool))
        } catch (error) {
          logger.warn('Failed to restore the local mise installation', { name: definition.name, error })
        }
        if (restored) {
          await this.removeMiseBackup(backup.tempDir)
          logger.warn('Release ships no matching 64-bit Windows asset; keeping the installed build', {
            name: definition.name,
            tool: definition.tool,
            version
          })
          return
        }
        // Restore the plain selection when either reinstalling or reshim fails.
        try {
          await this.runMise(['use', '-g', '--force', ...releaseAgeArgs, `${definition.tool}@${version}`], {
            timeoutMs: MISE_INSTALL_TIMEOUT_MS,
            includePrerelease
          })
          await this.runMise(['reshim'])
        } catch (restoreError) {
          logger.warn(
            'Failed to restore the original tool spec; the narrowed asset selection may still be configured',
            {
              name: definition.name,
              tool: definition.tool,
              version,
              error: this.errorMessage(restoreError)
            }
          )
          return
        }
        await this.removeMiseBackup(backup.tempDir)
        logger.warn('Release ships no matching 64-bit Windows asset; keeping the installed build', {
          name: definition.name,
          tool: definition.tool,
          version
        })
        return
      }

      await this.removeMiseBackup(backup.tempDir)
      let verified = false
      try {
        const rechecked = await this.resolveRunnableShim(definition.name, definition.tool)
        verified = rechecked !== null && (await readWindowsExecutableBitness(rechecked.canonical)) === 64
      } catch {
        verified = false
      }
      if (verified) {
        logger.info('Reinstalled the managed tool from the 64-bit Windows asset', {
          name: definition.name,
          tool: definition.tool,
          version
        })
      } else {
        logger.warn('Tool still does not run a 64-bit executable after the reinstall', {
          name: definition.name,
          tool: definition.tool,
          version
        })
      }
    } catch (error) {
      try {
        logger.warn('Failed to prefer a 64-bit Windows asset; keeping the successful install', {
          name: definition.name,
          tool: definition.tool,
          error: error instanceof Error ? error.message : String(error)
        })
      } catch {
        // Logging failures must also leave the successful install intact.
      }
    }
  }

  private async backupMiseInstall(
    tool: string,
    version: string
  ): Promise<
    { installPath: string; copyPath: string; tempDir: string; markerPath: string; hadMarker: boolean } | undefined
  > {
    let tempDir: string | undefined
    try {
      const { stdout } = await this.runMise(['ls', '--json', tool])
      const match = this.parseMiseEntries(stdout).find((entry) => entry.version === version)
      const installPath = match?.install_path
      if (!installPath) return undefined
      const short = path.basename(path.dirname(installPath))
      if (short === 'installs') return undefined
      const versionPathname = path.basename(installPath)
      const markerPath = path.join(
        application.getPath('feature.binary.data'),
        'cache',
        short,
        versionPathname,
        'incomplete'
      )
      let hadMarker = true
      try {
        await fsp.access(markerPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        hadMarker = false
      }
      tempDir = await fsp.mkdtemp(path.join(application.getPath('app.temp'), 'mise-backup-'))
      const copyPath = path.join(tempDir, 'install')
      await fsp.cp(installPath, copyPath, { recursive: true })
      return { installPath, copyPath, tempDir, markerPath, hadMarker }
    } catch (error) {
      logger.warn('Failed to stage the mise installation backup', { tool, version, error })
      if (tempDir) await this.removeMiseBackup(tempDir)
      return undefined
    }
  }

  private async removeMiseBackup(tempDir: string): Promise<void> {
    try {
      await fsp.rm(tempDir, { recursive: true, force: true })
    } catch (error) {
      try {
        logger.warn('Failed to remove mise installation backup', { tempDir, error })
      } catch {
        // Cleanup must remain best-effort even if logging fails.
      }
    }
  }

  private async getInstalledVersion(tool: string, requested?: string): Promise<string> {
    const { stdout } = await this.runMise(['ls', '--json', tool])
    const entries = this.parseMiseEntries(stdout)
    const requestedVersion = requested ? semverValid(requested) : null
    const matching = requestedVersion
      ? entries.find((entry) => semverValid(entry.version) === requestedVersion)
      : (entries.find((entry) => entry.active) ?? (entries.length === 1 ? entries[0] : undefined))
    if (!matching?.version) {
      throw new Error(`mise did not report an installed version for ${tool}${requested ? `@${requested}` : ''}`)
    }
    return matching.version
  }

  // mise filters `ls`/`uninstall` by the recipe's own backend, so an install listed
  // under a legacy identity must be addressed by the exact key mise reports.
  private async listLegacyInstalledSpecs(tool: string): Promise<string[]> {
    const identity = normalizeToolIdentity(tool)
    if (![...LEGACY_TOOL_IDENTITIES.values()].includes(identity)) return []
    return Object.keys(await this.listMiseInstalls()).filter((spec) => LEGACY_TOOL_IDENTITIES.get(spec) === identity)
  }

  private async isMiseToolAbsent(tool: string): Promise<boolean> {
    const { stdout } = await this.runMise(['ls', '--json', tool])
    const entries = Object.values(JSON.parse(stdout) as Record<string, Array<{ version?: string }>>).flat()
    return entries.length === 0
  }

  private getCustomDefinitions(): CustomToolDefinition[] {
    return application.get('PreferenceService').get('feature.binary.tools')
  }

  private async upsertCustomDefinition(definition: CustomToolDefinition): Promise<void> {
    const definitions = this.getCustomDefinitions()
    await application
      .get('PreferenceService')
      .set('feature.binary.tools', [...definitions.filter((entry) => entry.name !== definition.name), definition])
    this.invalidateDerivedViews()
  }

  private async removeCustomDefinition(toolName: string): Promise<void> {
    const definitions = this.getCustomDefinitions()
    await application.get('PreferenceService').set(
      'feature.binary.tools',
      definitions.filter((entry) => entry.name !== toolName)
    )
    this.invalidateDerivedViews()
  }

  /**
   * Record a mutation that can change backend state or durable definitions.
   * Bumps the revision a forced latest-versions batch guards on and clears the
   * now-stale latest-versions cache. Backend-only mutations (a name-only install
   * over a fixed tool, a fixed remove) call this directly; definition changes
   * reach it through {@link invalidateDerivedViews}.
   */
  private bumpMutationRevision() {
    this.mutationRevision++
    this.miseInstallsCache = null
    this.miseInstallsInflight = null
    try {
      application.get('CacheService').deleteShared('feature.binary.latest_versions')
    } catch (err) {
      // Cache is derived session state. A failed invalidation must not turn an
      // already-committed backend/Preference mutation into a false failure.
      logger.warn('Failed to clear binary latest-version cache', { error: this.errorMessage(err) })
    }
    try {
      application.get('CacheService').delete(INSTALLED_SIZES_CACHE_KEY)
    } catch (err) {
      logger.warn('Failed to clear binary installed-size cache', { error: this.errorMessage(err) })
    }
  }

  private broadcastAvailabilityChanged() {
    try {
      application.get('IpcApiService').broadcast('binary.availability_changed', undefined)
    } catch (err) {
      // The next snapshot is authoritative; notification failure is recoverable.
      logger.warn('Failed to broadcast binary availability change', { error: this.errorMessage(err) })
    }
  }

  private invalidateDerivedViews() {
    this.bumpMutationRevision()
    this.broadcastAvailabilityChanged()
  }

  /**
   * Validate a tool definition's identity and canonical/runtime spec. Beyond the
   * shared grammar check it enforces that a fixed name keeps its canonical recipe
   * and that a runtime name/backend pair stays consistent.
   */
  private validateDefinitionSpec(definition: CustomToolDefinition) {
    validateBinaryToolDefinition(definition)
    const fixed = this.resolveFixedDefinition(definition.name)
    if (fixed && fixed.tool !== definition.tool) {
      throw new Error(`Tool ${definition.name} must use its canonical specification`)
    }

    const runtimeTool = definition.tool.replace(/^core:/, '').split('@')[0]
    const usesRuntimeBackend = isRuntimeDependency(definition.tool)
    const hasRuntimeName = definition.name === 'node' || definition.name === 'python'
    if ((usesRuntimeBackend && definition.name !== runtimeTool) || (hasRuntimeName && !usesRuntimeBackend)) {
      throw new Error(`Runtime ${definition.name} must use its canonical runtime specification`)
    }
  }

  /** Main-owned session operation state; every transition triggers a renderer refresh. */
  private setOperation(name: string, operation: BinaryOperation | null) {
    const cacheService = application.get('CacheService')
    const operations = { ...cacheService.get<BinaryOperations>(BINARY_OPERATIONS_CACHE_KEY) }
    if (operation) {
      operations[name] = operation
    } else {
      delete operations[name]
    }
    cacheService.set(BINARY_OPERATIONS_CACHE_KEY, operations)
    this.broadcastAvailabilityChanged()
  }

  // Abandoned markers must not override live availability; queued mutations still count as active.
  private isStaleInFlightOperation(name: string, status: string | undefined): boolean {
    return (status === 'installing' || status === 'removing') && !this.activeMutations.has(name)
  }

  /** Resolve the code-owned fixed definition for a name, if the app ships one. */
  private resolveFixedDefinition(name: string): FixedToolDefinition | undefined {
    return FIXED_CATALOG.get(name)
  }

  /**
   * Resolve the recipe a name-only install applies. The code-owned fixed catalog
   * is authoritative — it wins over any stale same-name Preference entry left by a
   * prior version. A custom name resolves only from the persisted custom registry.
   */
  private resolveDefinition(name: string): CustomToolDefinition | undefined {
    return this.resolveFixedDefinition(name) ?? this.getCustomDefinitions().find((entry) => entry.name === name)
  }

  /**
   * Drop runtime entries whose exact recipe is not applied locally before a
   * backend apply. A persist-first custom definition (or a stale pin) is a mere
   * definition, not proof the runtime is installed — so a package backend must
   * fall back to its default RUNTIME_DEPS runtime rather than adopt an unapplied
   * one. Uses the exact live application fact, never desired state or mere
   * availability.
   */
  private async appliedRuntimeDefinitions(definitions: CustomToolDefinition[]): Promise<CustomToolDefinition[]> {
    const runtimeNames = definitions.filter((entry) => isRuntimeDependency(entry.tool)).map((entry) => entry.name)
    if (runtimeNames.length === 0) return definitions

    const snapshots = await this.getToolSnapshots(runtimeNames)
    return definitions.flatMap((entry) => {
      if (!isRuntimeDependency(entry.tool)) return [entry]
      const application = snapshots[entry.name]?.application
      // Package installs may inherit only a proven exact runtime application and
      // must use its live active version, never the portable definition default.
      return application?.status === 'applied' && application.version
        ? [{ ...entry, requestedVersion: application.version }]
        : []
    })
  }

  /**
   * Run the mise backend for a definition. Adopts a ready runtime at its live
   * version when it satisfies the request (runtime live-version adoption),
   * otherwise installs via mise honoring the one-shot target and verifies
   * runnability. Pure backend work: it neither writes Preference nor publishes
   * operation state — persisted definitions are never rewritten with a resolved
   * version, so there is no pin to hand back.
   */
  private async applyDefinition(
    definition: InstallableToolDefinition,
    targetVersion: string | undefined,
    definitions: CustomToolDefinition[],
    opts?: { forceCleanReinstall?: boolean; cleanVersion?: string }
  ): Promise<void> {
    const isRuntime = isRuntimeDependency(definition.tool)
    // Adoption stays deliberately looser than the post-install gate: it only asks
    // whether the runtime runs today, and `getInstalledVersion` below decides
    // which version that is.
    const runtimeReady = isRuntime && (await this.resolveRunnableShim(definition.name, definition.tool)) !== null
    const currentRuntimeVersion = runtimeReady ? await this.getInstalledVersion(definition.tool) : undefined
    const desiredRuntimeVersion = targetVersion ?? definition.requestedVersion
    const normalizedDesiredRuntimeVersion = desiredRuntimeVersion ? semverValid(desiredRuntimeVersion) : null
    const canAdoptRuntime =
      currentRuntimeVersion !== undefined &&
      (!desiredRuntimeVersion ||
        (normalizedDesiredRuntimeVersion !== null &&
          semverValid(currentRuntimeVersion) === normalizedDesiredRuntimeVersion))

    if (canAdoptRuntime) return

    // installWithMise resolves the installed version as verification that mise
    // actually applied the request; the value itself is not consumed.
    await this.installWithMise(definition, targetVersion, definitions, opts)
    const failure = await this.getRecipeRunnabilityFailure(definition.name, definition.tool)
    if (failure) throw new Error(t('binary.verification.after_install', { name: definition.name, reason: failure }))

    // Only explicit updates clean versions no longer referenced by mise.
    if (targetVersion) {
      try {
        await this.runMise(['prune', definition.tool])
      } catch (err) {
        logger.warn('Failed to prune obsolete mise tool versions', {
          name: definition.name,
          error: this.errorMessage(err)
        })
        return
      }
      await this.runMise(['reshim'])
      const failureAfterPruning = await this.getRecipeRunnabilityFailure(definition.name, definition.tool)
      if (failureAfterPruning) {
        throw new Error(t('binary.verification.after_prune', { name: definition.name, reason: failureAfterPruning }))
      }
    }
  }

  /**
   * Name-only install. Main resolves the fixed/custom recipe from its code-owned
   * catalog or the current custom registry and applies it against the live application
   * fact — it never writes Preference (a fixed recipe is code-owned; a custom
   * recipe was already persisted by Custom Add). An unknown name, a foreign
   * conflict, or an unreadable backend reject without mutating; an already-applied
   * tool is a no-op (or a one-shot version update when a target is given); an
   * external copy is a logged no-op without a target or with an exact bundled
   * semver match. Unmet/unprovable targets and backend failures record a failed
   * operation and reject.
   */
  installByName(request: BinaryInstallByNameRequest): Promise<void> {
    const { name, targetVersion } = request
    // Code CLIs install through the Code page's system installer, never through
    // this managed route — including DSH, whose only managed entry is the
    // broken-tree repair below (#19313).
    if (CODE_CLI_TOOL_PRESET_BY_EXECUTABLE[name]) {
      return Promise.reject(new Error('Code Mate CLIs must use the system installer'))
    }
    if (targetVersion && !TOOL_KEY_RE.test(targetVersion)) {
      return Promise.reject(new Error(`Invalid tool version: ${targetVersion}`))
    }
    if (!this.resolveDefinition(name)) {
      return Promise.reject(new Error(`Unknown tool: ${name}`))
    }
    return this.startNameInstall(name, targetVersion, 'installByName', false)
  }

  /**
   * Repair a truncated managed DSH install (missing dsh-scope) through the
   * managed path with its 30-minute budget and peer-gated clean reinstall.
   * This is BinaryManager's own repair operation, not a system-install route:
   * the live application fact re-checked under the mutation mutex must be
   * `broken`, so first-time installs and healthy/external copies fail closed
   * here and stay with the Code page's system installer (#19313).
   * `LocalAgentInstallService` delegates only to this method — never to
   * `installByName()` — and only after its own broken-snapshot preflight.
   */
  repairBrokenManagedDsh(targetVersion?: string): Promise<void> {
    if (targetVersion && !TOOL_KEY_RE.test(targetVersion)) {
      return Promise.reject(new Error(`Invalid tool version: ${targetVersion}`))
    }
    if (!this.resolveDefinition('dsh')) {
      return Promise.reject(new Error('Unknown tool: dsh'))
    }
    return this.startNameInstall('dsh', targetVersion, 'repairBrokenManagedDsh', true)
  }

  private startNameInstall(
    name: string,
    targetVersion: string | undefined,
    action: 'installByName' | 'repairBrokenManagedDsh',
    requireBroken: boolean
  ): Promise<void> {
    const active = this.activeMutations.get(name)
    if (active) {
      // Dedupe compares name (map key), action, and one-shot target.
      if (
        active.action === action &&
        (active.action === 'installByName' || active.action === 'repairBrokenManagedDsh') &&
        active.targetVersion === targetVersion
      )
        return active.promise
      return Promise.reject(
        new Error(
          active.action === 'remove' ? `Tool ${name} is already removing` : `Tool ${name} is already installing`
        )
      )
    }
    if (!this.miseBin) {
      const error = new Error('Binary backend not available')
      this.setOperation(name, {
        status: 'failed',
        action: 'install',
        error: error.message,
        ...(targetVersion ? { targetVersion } : {})
      })
      return Promise.reject(error)
    }

    // Publish before queuing on the global mutex so every renderer can render the
    // operation while another tool holds mise's process-wide lock.
    this.setOperation(name, { status: 'installing' })
    const promise = this.installByNameImpl(name, targetVersion, requireBroken)
    if (action === 'installByName') {
      this.activeMutations.set(name, { action, targetVersion, promise })
    } else {
      this.activeMutations.set(name, { action, targetVersion, promise })
    }
    void promise
      .finally(() => {
        if (this.activeMutations.get(name)?.promise === promise) this.activeMutations.delete(name)
      })
      .catch(() => undefined)
    return promise
  }

  private async installByNameImpl(
    name: string,
    targetVersion: string | undefined,
    requireBroken: boolean
  ): Promise<void> {
    const outcome = await this.mutationMutex.runExclusive(
      async (): Promise<{ kind: 'done' } | { kind: 'reject' | 'failed'; error: string }> => {
        try {
          const definition = this.resolveDefinition(name)
          if (!definition) return { kind: 'reject', error: `Unknown tool: ${name}` }

          // Refresh PATH so a mid-session system install is not shadowed by a managed copy.
          await refreshShellEnv()
          const snapshot = (await this.getToolSnapshots([name]))[name]
          const status = snapshot.application?.status
          const availability = snapshot.availability
          const source = availability.source

          // Unproven ownership must not authorize installing over an existing tool.
          if (status === 'conflict')
            return { kind: 'failed', error: `Tool ${name} resolves to a conflicting installation` }
          if (status === 'unknown') {
            const reason = snapshot.application?.status === 'unknown' ? snapshot.application.reason : 'query_failed'
            return { kind: 'failed', error: `Cannot determine ${name} state: ${reason}` }
          }
          // Managed repair is broken-only: re-checked here under the mutex so a
          // stale caller preflight cannot authorize repairing (or shadowing) a
          // healthy, absent, or external copy (#19313).
          if (requireBroken && status !== 'broken')
            return { kind: 'failed', error: `Tool ${name} is not broken; managed repair unavailable` }
          if (status === 'applied' && !targetVersion) return { kind: 'done' }
          // External copies must satisfy explicit targets without creating a managed shadow.
          if (status === 'absent' && (source === 'bundled' || source === 'system')) {
            if (targetVersion) {
              if (source === 'system') {
                return {
                  kind: 'failed',
                  error: `Cannot satisfy ${name}@${targetVersion}: source=system; installed version cannot be verified. Cherry Studio cannot update or replace this system installation. Manage it outside Cherry Studio, or omit the version target (requestedVersion in cli_install) to use the available executable.`
                }
              }
              const version = availability.version
              const requested = semverValid(targetVersion)
              if (requested === null || !version || requested !== semverValid(version)) {
                return {
                  kind: 'failed',
                  error: `Cannot satisfy ${name}@${targetVersion}: source=bundled; bundled version=${version ?? 'unknown (version marker missing or empty)'}. The requested version could not be verified as an exact semantic-version match. Omit the version target (requestedVersion in cli_install) to use the bundled copy, or update/reinstall Cherry Studio; bundled tools cannot be updated independently.`
                }
              }
            }
            logger.info('Skipping managed install; tool already available from an external source', { name, source })
            return { kind: 'done' }
          }

          // Name-only installs never persist the resolved version into Preference.
          const definitions = await this.appliedRuntimeDefinitions(this.getCustomDefinitions())
          // A broken required-peer install (e.g. DSH missing dsh-scope) still
          // reports an active version, so a plain `mise use` would no-op.
          // Force a clean reinstall so Retry actually repairs the tree (#19313).
          // Only a verified peer loss wipes: a missing shim alone keeps its tree
          // so a later Node failure does not delete versions the base path kept.
          let forceCleanReinstall = false
          let cleanVersion: string | undefined
          if (status === 'broken' && MISE_REQUIRED_PEERS.has(definition.tool)) {
            if (await this.isPeerMissing(definition)) {
              forceCleanReinstall = true
              cleanVersion = snapshot.application?.status === 'broken' ? snapshot.application.version : undefined
            } else {
              logger.info('Skipping clean reinstall; required peer is present (likely a shim failure)', {
                name: definition.name
              })
            }
          }
          // Invalidate before and after invoking mise so concurrent snapshots never outlive a mutation.
          await this.withMiseMutation(() =>
            this.applyDefinition(definition, targetVersion, definitions, { forceCleanReinstall, cleanVersion })
          )
          return { kind: 'done' }
        } catch (err) {
          return { kind: 'failed', error: err instanceof Error ? err.message : String(err) }
        }
      }
    )

    if (outcome.kind === 'done') {
      this.setOperation(name, null)
      return
    }
    if (outcome.kind === 'failed') {
      // Retain the target so Retry cannot silently clear an unmet version
      // through an applied or external name-only no-op.
      this.setOperation(name, {
        status: 'failed',
        action: 'install',
        error: outcome.error,
        ...(targetVersion ? { targetVersion } : {})
      })
      throw new Error(outcome.error)
    }
    // Unknown name: validation found no fixed/custom recipe, so there is no card
    // to carry a failed operation. Conflict/unknown application failures are
    // recorded above so an existing card can explain why Retry made no change.
    this.setOperation(name, null)
    throw new Error(outcome.error)
  }

  /**
   * Custom Add — the only route that accepts an arbitrary recipe. Validates
   * grammar, runtime canonicality, and collisions against the fixed catalog and
   * the custom registry, then persists the definition BEFORE any backend work so
   * the tool stays durably defined even if the install fails. A Preference write
   * failure aborts before touching the backend and rejects. Once persisted the
   * route resolves in every case — an applied or externally-satisfied tool is a
   * no-op, an absent one is installed, and a conflict / unreadable backend /
   * install failure becomes a failed operation the card can retry — so the Add
   * modal can always close. The persisted definition is never rewritten with a
   * resolved/installed version.
   */
  addCustomTool(definition: CustomToolDefinition): Promise<void> {
    try {
      this.validateCustomDefinition(definition, this.getCustomDefinitions())
    } catch (err) {
      return Promise.reject(err)
    }
    const active = this.activeMutations.get(definition.name)
    if (active) {
      if (active.action === 'addCustom' && this.sameDefinition(active.definition, definition)) return active.promise
      return Promise.reject(
        new Error(
          active.action === 'remove'
            ? `Tool ${definition.name} is already removing`
            : `Tool ${definition.name} is already installing`
        )
      )
    }

    this.setOperation(definition.name, { status: 'installing' })
    const promise = this.addCustomToolImpl(definition)
    this.activeMutations.set(definition.name, { action: 'addCustom', definition, promise })
    void promise
      .finally(() => {
        if (this.activeMutations.get(definition.name)?.promise === promise) this.activeMutations.delete(definition.name)
      })
      .catch(() => undefined)
    return promise
  }

  private async addCustomToolImpl(definition: CustomToolDefinition): Promise<void> {
    let persisted = false
    try {
      const result = await this.mutationMutex.runExclusive(
        async (): Promise<{ ok: true } | { ok: false; error: string }> => {
          // Re-validate against the current custom registry under the lock.
          this.validateCustomDefinition(definition, this.getCustomDefinitions())
          // Persist-first: the definition is durable before any backend command
          // runs, so a later install failure still leaves a removable, retry-able entry.
          await this.upsertCustomDefinition(definition)
          persisted = true

          // Same stale-PATH guard as installByNameImpl: the external-satisfied
          // no-op below must see a live system probe, not the boot-time capture.
          await refreshShellEnv()
          const snapshot = (await this.getToolSnapshots([definition.name]))[definition.name]
          const applicationFact = snapshot.application
          const status = applicationFact?.status
          const source = snapshot.availability.source
          if (applicationFact?.status === 'applied') {
            // `applied` proves the recipe's tool is active, not that the active
            // version satisfies this definition — adding node@20 over an active
            // node 22 must run the targeted install, not silently keep 22. Only a
            // provably matching version short-circuits; anything unprovable (no
            // active version, non-semver request) falls through to the apply
            // path, whose runtime-adoption rule makes the same conservative call.
            const requested = definition.requestedVersion ? semverValid(definition.requestedVersion) : null
            const matchesRequested =
              requested !== null &&
              applicationFact.version !== undefined &&
              semverValid(applicationFact.version) === requested
            if (!definition.requestedVersion || matchesRequested) return { ok: true }
          }
          if (status === 'absent' && (source === 'bundled' || source === 'system')) {
            logger.info('Custom tool already available from an external source; no managed copy', {
              name: definition.name,
              source
            })
            return { ok: true }
          }
          if (status === 'conflict') {
            return { ok: false, error: `Tool ${definition.name} resolves to a conflicting installation` }
          }
          if (status === 'unknown') {
            const reason = snapshot.application?.status === 'unknown' ? snapshot.application.reason : 'query_failed'
            return { ok: false, error: `Cannot determine ${definition.name} state: ${reason}` }
          }
          // absent+none, broken, or applied at a mismatched version → apply the
          // exact recipe. The custom definition is never rewritten with a
          // resolved version.
          try {
            const definitions = await this.appliedRuntimeDefinitions(this.getCustomDefinitions())
            // Invalidate before and after backend work so concurrent snapshots cannot survive a mutation.
            await this.withMiseMutation(() => this.applyDefinition(definition, undefined, definitions))
            return { ok: true }
          } catch (err) {
            return { ok: false, error: err instanceof Error ? err.message : String(err) }
          }
        }
      )
      this.setOperation(
        definition.name,
        result.ok ? null : { status: 'failed', action: 'install', error: result.error }
      )
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (persisted) {
        // Post-persistence failure (e.g. an unreadable backend while deciding):
        // keep the definition, record the failure, and still resolve so the modal closes.
        this.setOperation(definition.name, { status: 'failed', action: 'install', error: message })
        return
      }
      // Validation or the Preference write failed — no backend mutation happened,
      // so the route rejects and the transient operation is cleared.
      this.setOperation(definition.name, null)
      throw err
    }
  }

  private sameDefinition(a: CustomToolDefinition, b: CustomToolDefinition): boolean {
    return a.name === b.name && a.tool === b.tool && a.requestedVersion === b.requestedVersion
  }

  /**
   * Validate a Custom Add definition. Beyond the shared grammar/runtime checks it
   * enforces the fixed/custom boundary: a built-in name is reserved, an identical
   * same-name definition may retry but a divergent one is rejected, and the exact
   * recipe may not collide with a fixed definition or another custom name.
   */
  private validateCustomDefinition(definition: CustomToolDefinition, definitions: CustomToolDefinition[]) {
    this.validateDefinitionSpec(definition)
    if (this.resolveFixedDefinition(definition.name)) {
      throw new Error(`Tool ${definition.name} is a built-in tool and cannot be added as a custom tool`)
    }
    const sameName = definitions.find((entry) => entry.name === definition.name)
    if (sameName && !this.sameDefinition(sameName, definition)) {
      throw new Error(`Tool ${definition.name} is already defined with a different specification`)
    }
    const toolIdentity = normalizeToolIdentity(definition.tool)
    const fixedProvider = [...FIXED_CATALOG.values()].find(
      (entry) => normalizeToolIdentity(entry.tool) === toolIdentity
    )
    if (fixedProvider) {
      throw new Error(`Tool specification ${definition.tool} is already provided by ${fixedProvider.name}`)
    }
    const customProvider = definitions.find(
      (entry) => entry.name !== definition.name && normalizeToolIdentity(entry.tool) === toolIdentity
    )
    if (customProvider) {
      throw new Error(`Tool specification ${definition.tool} is already provided by ${customProvider.name}`)
    }
  }

  private async loadRegistry(): Promise<Array<{ name: string; tool: string }>> {
    if (this.registryCache && Date.now() - this.registryCacheTime < REGISTRY_CACHE_TTL_MS) {
      return this.registryCache
    }

    const { stdout } = await this.runMise(['registry', '--json'])
    const parsed = JSON.parse(stdout) as Array<{ short?: string; backends?: string[] }>
    const entries = parsed.flatMap((e) =>
      e.short && e.backends?.length ? [{ name: e.short, tool: e.backends[0] }] : []
    )

    this.registryCache = entries
    this.registryCacheTime = Date.now()
    return entries
  }

  async searchRegistry(query: string): Promise<Array<{ name: string; tool: string }>> {
    if (!this.miseBin || !query.trim()) {
      return []
    }

    let registry: Array<{ name: string; tool: string }>
    try {
      registry = await this.loadRegistry()
    } catch (err) {
      // A mise too old for `registry --json` (rejects the flag) or a malformed
      // dump rejects here. Log and rethrow so the IPC route rejects and the
      // renderer's search-error UI surfaces it — swallowing to [] would render a
      // silently empty dropdown that reads as "no such tool in the registry".
      logger.warn('Failed to load mise registry', err as Error)
      throw err
    }
    const q = query.toLowerCase()
    return registry.filter((entry) => entry.name.toLowerCase().includes(q)).slice(0, 50)
  }

  /**
   * Latest available registry version for each *applied* managed tool
   * (name → version). On demand only — never during boot — because `mise latest`
   * for github: backends hits the rate-limited GitHub releases API. Runs with a
   * small worker pool; tools whose lookup fails are omitted.
   *
   * Stored in shared CacheService state for the current app session. A non-force
   * read is cache-only; only force=true runs `mise latest`.
   */
  async getLatestVersions(force = false): Promise<Record<string, string>> {
    const cacheService = application.get('CacheService')
    const cached = cacheService.getShared('feature.binary.latest_versions')
    if (!force) {
      return cached || {}
    }
    if (this.latestVersionsPromise) {
      return this.latestVersionsPromise
    }
    this.latestVersionsPromise = this.fetchLatestVersions().finally(() => {
      this.latestVersionsPromise = null
    })
    return this.latestVersionsPromise
  }

  private async fetchLatestVersions(): Promise<Record<string, string>> {
    const result: Record<string, string> = {}
    if (!this.miseBin) return result

    // Capture the mutation revision before the slow queries; if any add / install
    // / update / remove lands while they run, the batch is stale and discarded.
    const revision = this.mutationRevision

    // Candidate recipes: every code-owned fixed definition plus the custom
    // registry, with a fixed name winning over a stale same-name custom entry.
    // A recipe is never treated as installed from Preference alone — only the live
    // application fact decides which recipes are eligible below.
    // The fixed catalog carries the code-owned acquisition facts a custom
    // definition cannot express (the version line its latest-version query is
    // scoped to), so both shapes live in the map.
    const candidates = new Map<string, CustomToolDefinition | FixedToolDefinition>()
    for (const [name, definition] of FIXED_CATALOG) candidates.set(name, definition)
    for (const entry of this.getCustomDefinitions()) if (!candidates.has(entry.name)) candidates.set(entry.name, entry)

    const names = [...candidates.keys()]
    const snapshots = await this.getToolSnapshots(names)
    // Only an exactly-applied recipe has a meaningful managed "latest": bundled /
    // system-only, absent, broken, conflict, and unknown are all excluded.
    const applied = names.filter((name) => snapshots[name]?.application?.status === 'applied')

    let cursor = 0
    const workers = Array.from({ length: Math.min(LATEST_VERSIONS_CONCURRENCY, applied.length) }, async () => {
      while (cursor < applied.length) {
        const name = applied[cursor++]
        const candidate = candidates.get(name)!
        const { tool } = candidate
        // Only the code-owned fixed catalog pins a version line; a custom
        // definition carries no such fact.
        const latestVersionPrefix = 'latestVersionPrefix' in candidate ? candidate.latestVersionPrefix : undefined
        try {
          if (tool === 'claude' && isWin && process.arch === 'arm64') {
            const registries = claudeNpmRegistries((await this.getIsolatedEnv()).env.NPM_CONFIG_REGISTRY)
            for (const [index, source] of registries.entries()) {
              try {
                result[name] = (await resolveClaudeNpmPackage(source, 'latest')).version
                break
              } catch (error) {
                if (index === registries.length - 1) throw error
              }
            }
            continue
          }
          const includePrerelease = MISE_PRERELEASE_TOOLS.has(tool)
          const releaseAgeArgs = includePrerelease ? ['--minimum-release-age', '0s'] : []
          const { stdout } = await this.runMise(
            ['latest', ...releaseAgeArgs, latestVersionPrefix ? `${tool}@${latestVersionPrefix}` : tool],
            { includePrerelease }
          )
          const version = stdout.trim().split(/\r?\n/)[0]?.trim()
          if (version) result[name] = version
        } catch (err) {
          logger.warn('Failed to query latest version', {
            name,
            tool,
            error: this.errorMessage(err)
          })
        }
      }
    })
    await Promise.all(workers)

    if (applied.length > 0 && Object.keys(result).length === 0) {
      throw new Error('Failed to query latest versions for all applied tools')
    }

    return this.mutationMutex.runExclusive(async () => {
      if (this.mutationRevision !== revision) return {}
      application.get('CacheService').setShared('feature.binary.latest_versions', result)
      return result
    })
  }

  /**
   * Remove a tool by name. A fixed tool is cleaned from the backend but keeps its
   * built-in catalog identity (no Preference change); a custom tool is cleaned
   * and its durable definition dropped. `definitionOnly` drops just a custom
   * definition without touching the backend. The typed {@link BinaryRemoveResult}
   * lets the renderer branch on a fail-closed `cleanup_blocked` without parsing
   * text — nothing was removed and, for a custom tool, its definition is retained.
   */
  removeTool(request: BinaryRemoveRequest): Promise<BinaryRemoveResult> {
    const { name, definitionOnly = false } = request
    const fixed = this.resolveFixedDefinition(name)
    const custom = this.getCustomDefinitions().find((entry) => entry.name === name)
    // An unknown name addresses nothing removable.
    if (!fixed && !custom) {
      return Promise.reject(new Error(`Unknown tool: ${name}`))
    }
    // A fixed tool is code-owned: it has no durable definition to drop, so a
    // definition-only remove is a caller error, not a silent no-op.
    if (definitionOnly && fixed) {
      return Promise.reject(new Error(`Tool ${name} is a built-in tool and has no removable definition`))
    }

    const active = this.activeMutations.get(name)
    if (active) {
      if (active.action === 'remove' && active.definitionOnly === definitionOnly) return active.promise
      return Promise.reject(
        new Error(
          active.action === 'remove' ? `Tool ${name} is already removing` : `Tool ${name} is already installing`
        )
      )
    }

    // As with installs, expose removal before waiting for a mutation of another
    // tool. The active-mutation guard makes this state exclusively ours.
    this.setOperation(name, { status: 'removing' })
    const promise = this.removeToolImpl(name, definitionOnly)
    this.activeMutations.set(name, { action: 'remove', definitionOnly, promise })
    void promise
      .finally(() => {
        if (this.activeMutations.get(name)?.promise === promise) this.activeMutations.delete(name)
      })
      .catch(() => undefined)
    return promise
  }

  /**
   * Finds every backend-local package that would be stranded by removing a
   * runtime. Preference is only used to improve display names, never as proof
   * that a dependent exists.
   */
  private async installedRuntimeDependents(
    definition: CustomToolDefinition,
    definitions: CustomToolDefinition[]
  ): Promise<string[]> {
    if (!isRuntimeDependency(definition.tool)) return []
    const runtimeName = definition.tool.replace(/^core:/, '').split('@')[0]
    const dependentBackends = new Set(
      Object.entries(RUNTIME_DEPS)
        .filter(([, dep]) => dep.split('@')[0] === runtimeName)
        .map(([backend]) => backend)
    )
    if (dependentBackends.size === 0) return []

    // This full scan is deliberately separate from the targeted absence probe:
    // unreadable backend state must block a destructive runtime removal. `--installed`
    // is required: a plain `mise ls` also lists tools declared in config but not
    // installed (each carries `installed: false`), which would otherwise be counted
    // as a live dependent and block the runtime removal indefinitely.
    const { stdout } = await this.runMise(['ls', '--installed', '--json'])
    const installed: unknown = JSON.parse(stdout)
    if (!installed || typeof installed !== 'object' || Array.isArray(installed)) {
      throw new Error('mise returned invalid installed-tool state')
    }

    const nameForSpec = (spec: string): string => {
      const identity = normalizeToolIdentity(spec)
      return (
        definitions.find((entry) => normalizeToolIdentity(entry.tool) === identity)?.name ??
        PRESETS_BINARY_TOOLS.find((preset) => normalizeToolIdentity(preset.tool) === identity)?.name ??
        CODE_CLI_TOOL_PRESETS.find((preset) => normalizeToolIdentity(preset.miseTool) === identity)?.executable ??
        spec
      )
    }

    const dependents = new Set<string>()
    for (const [spec, entries] of Object.entries(installed)) {
      if (!Array.isArray(entries)) throw new Error(`mise returned invalid installed-tool state for ${spec}`)
      if (entries.length > 0 && dependentBackends.has(spec.split(':')[0])) dependents.add(nameForSpec(spec))
    }
    return [...dependents].sort()
  }

  private async removeToolImpl(name: string, definitionOnly: boolean): Promise<BinaryRemoveResult> {
    return this.mutationMutex.runExclusive(async (): Promise<BinaryRemoveResult> => {
      const fixed = this.resolveFixedDefinition(name)
      const definition = fixed ?? this.getCustomDefinitions().find((entry) => entry.name === name)
      const isCustom = !fixed
      // Guarded in removeTool, but the custom registry can shift before the lock: a
      // name that lost both its fixed and custom definition is already removed.
      if (!definition) {
        this.setOperation(name, null)
        return { status: 'removed' }
      }

      // Definition-only: drop the custom definition, never touch the backend.
      // (A fixed definition-only request was rejected in removeTool.)
      if (definitionOnly) {
        return this.deleteToolDefinition(name)
      }

      // A full remove chooses its cleanup path from the live application fact —
      // never the persisted definition — so it fails closed when the backend cannot
      // be read and never uninstalls over a foreign shim.
      let snapshot: BinaryToolSnapshot
      try {
        snapshot = (await this.getToolSnapshots([name]))[name]
      } catch (err) {
        this.setOperation(name, null)
        return { status: 'cleanup_blocked', reason: 'query_failed', message: this.errorMessage(err) }
      }
      const application = snapshot.application

      // Backend unreadable / unavailable: nothing removed, definition retained.
      // Every blocked branch carries a human `message` so the renderer can show it
      // without parsing text — it branches on `reason`/`dependents`, never strings.
      if (application?.status === 'unknown') {
        this.setOperation(name, null)
        return {
          status: 'cleanup_blocked',
          reason: application.reason,
          message: `Cannot determine ${name} state to remove it (${application.reason})`
        }
      }
      // A foreign shim mise still resolves — uninstalling would shadow it.
      if (application?.status === 'conflict') {
        this.setOperation(name, null)
        return {
          status: 'cleanup_blocked',
          reason: 'conflict',
          message: `${name} resolves to a conflicting installation and cannot be safely removed`
        }
      }
      // Backend already clean: a fixed tool leaves Preference untouched; a custom
      // tool drops its definition. A Preference failure rejects with a failed op —
      // the next attempt re-enters here (backend still clean) and converges.
      if (application?.status === 'absent') {
        if (isCustom) return this.deleteToolDefinition(name)
        this.setOperation(name, null)
        return { status: 'removed' }
      }

      // applied or broken → the exact recipe is present; clean it up and verify.
      let dependents: string[]
      try {
        dependents = await this.installedRuntimeDependents(definition, this.getCustomDefinitions())
      } catch (err) {
        // Fail-closed: an unreadable dependent scan must never permit removal.
        this.setOperation(name, null)
        return { status: 'cleanup_blocked', reason: 'query_failed', message: this.errorMessage(err) }
      }
      if (dependents.length > 0) {
        this.setOperation(name, null)
        return {
          status: 'cleanup_blocked',
          reason: 'dependency_blocked',
          dependents,
          message: `Cannot remove ${name} while installed tools depend on it: ${dependents.join(', ')}`
        }
      }

      try {
        // Invalidate before and after destructive commands because partial failures change backend state.
        const legacySpecs = await this.withMiseMutation(async () => {
          await this.runMise(['unuse', '-g', definition.tool])
          await this.runMise(['uninstall', '--all', definition.tool])
          const specs = await this.listLegacyInstalledSpecs(definition.tool)
          for (const spec of specs) {
            await this.runMise(['unuse', '-g', spec])
            await this.runMise(['uninstall', '--all', spec])
          }
          await this.runMise(['reshim'])
          return specs
        })
        const specs = [definition.tool, ...legacySpecs]
        for (const spec of specs) {
          if (await this.isMiseToolAbsent(spec)) continue
          this.setOperation(name, null)
          return {
            status: 'cleanup_blocked',
            reason: 'cleanup_failed',
            message: `Tool is still installed after removal: ${name}`
          }
        }
      } catch (err) {
        const message = this.errorMessage(err)
        logger.warn('Failed to clean up mise tool', { name, error: message })
        this.setOperation(name, null)
        return { status: 'cleanup_blocked', reason: 'cleanup_failed', message }
      }

      // Backend cleaned. Drop the custom definition; a fixed tool keeps its
      // built-in catalog identity. The backend mutation was recorded before the
      // destructive command sequence.
      if (isCustom) return this.deleteToolDefinition(name)
      this.setOperation(name, null)
      return { status: 'removed' }
    })
  }

  /**
   * Drop a custom tool's durable definition and clear its operation. A Preference
   * write failure rejects with a failed remove operation left in place — the next
   * remove re-enters the absent branch (backend already clean) and converges.
   */
  private async deleteToolDefinition(name: string): Promise<BinaryRemoveResult> {
    try {
      await this.removeCustomDefinition(name)
    } catch (err) {
      const message = this.errorMessage(err)
      logger.warn('Failed to remove tool definition', { name, error: message })
      this.setOperation(name, { status: 'failed', action: 'remove', error: message })
      throw err
    }
    this.setOperation(name, null)
    return { status: 'removed' }
  }

  /**
   * One-time hygiene pass over the persisted custom registry once the app is
   * ready. Purely a schema normalization — it reconstructs each entry to the
   * canonical `{name, tool, requestedVersion?}` shape (dropping extra fields and
   * mapping a legacy string `version` to `requestedVersion`), then filters
   * fixed-name entries, malformed entries, entries whose spec aliases a fixed
   * tool, and duplicate names/specs (first valid entry wins). It rewrites
   * Preference only when the normalized value differs from what is stored. It
   * never touches the filesystem, never invokes mise, and performs no
   * install/reconcile — a missing executable stays recoverable through the normal
   * install path, and a definition stays removable. Serialized on the mutation
   * mutex so it cannot interleave with a concurrent add/install/remove.
   */
  private async normalizeCustomDefinitions(): Promise<void> {
    if (this.isShuttingDown) return
    // Hygiene must never queue behind a user mutation and hold shutdown open for
    // that mutation's install timeout. Skipping is safe: mutations validate the
    // definitions they consume, and the one-time pass retries next launch.
    if (this.mutationMutex.isLocked()) {
      logger.info('Skipped binary custom registry normalization while a mutation is active')
      return
    }

    await this.mutationMutex.runExclusive(async () => {
      if (this.isShuttingDown) return
      let raw: unknown
      try {
        raw = application.get('PreferenceService').get('feature.binary.tools')
      } catch (err) {
        logger.warn('Failed to read binary custom registry for normalization', { error: this.errorMessage(err) })
        return
      }
      // Runtime input is untrusted: a non-array persisted value is unusable and is
      // reset to an empty registry.
      if (!Array.isArray(raw)) {
        if (raw !== undefined) await this.writeNormalizedDefinitions([], raw)
        return
      }

      const normalized: CustomToolDefinition[] = []
      const seenNames = new Set<string>()
      const seenSpecs = new Set<string>()
      const skipped: string[] = []
      const fixedSpecs = new Set([...FIXED_CATALOG.values()].map((entry) => normalizeToolIdentity(entry.tool)))
      for (const entry of raw) {
        const definition = this.reconstructCustomDefinition(entry)
        if (!definition) {
          skipped.push(this.describeSkipped(entry))
          continue
        }
        // A fixed name or a spec that aliases a fixed tool belongs to the code-owned
        // catalog, never the custom registry.
        const toolIdentity = normalizeToolIdentity(definition.tool)
        if (this.resolveFixedDefinition(definition.name) || fixedSpecs.has(toolIdentity)) {
          skipped.push(definition.name)
          continue
        }
        // Malformed name/tool/version and inconsistent runtime specs are dropped.
        try {
          this.validateDefinitionSpec(definition)
        } catch {
          skipped.push(definition.name)
          continue
        }
        // Deterministic dedupe by name and by spec — the first valid entry wins.
        if (seenNames.has(definition.name) || seenSpecs.has(toolIdentity)) {
          skipped.push(definition.name)
          continue
        }
        seenNames.add(definition.name)
        seenSpecs.add(toolIdentity)
        normalized.push(definition)
      }
      if (skipped.length > 0) {
        logger.info('Normalized binary custom registry; skipped invalid or reserved entries', { skipped })
      }
      // Write only when the normalized value differs from what is stored.
      if (!this.sameRegistry(raw, normalized)) {
        await this.writeNormalizedDefinitions(normalized, raw)
      }
    })
  }

  /**
   * Reconstruct one persisted entry into the canonical custom-definition shape,
   * treating the input as untrusted. Requires string `name`/`tool`; maps a legacy
   * string `version` to `requestedVersion` only when `requestedVersion` is absent;
   * drops every other field by rebuilding the object. Grammar is validated by the
   * caller. Returns null when the entry cannot be a definition at all.
   */
  private reconstructCustomDefinition(entry: unknown): CustomToolDefinition | null {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
    const source = entry as Record<string, unknown>
    if (typeof source.name !== 'string' || typeof source.tool !== 'string') return null
    const requestedVersion =
      typeof source.requestedVersion === 'string'
        ? source.requestedVersion
        : typeof source.version === 'string'
          ? source.version
          : undefined
    return { name: source.name, tool: source.tool, ...(requestedVersion ? { requestedVersion } : {}) }
  }

  /** A label for a skipped raw entry that never carried a usable name. */
  private describeSkipped(entry: unknown): string {
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const name = (entry as Record<string, unknown>).name
      if (typeof name === 'string' && name) return name
    }
    return '<malformed>'
  }

  /**
   * Whether the stored registry already equals the normalized value — same length,
   * same order, and each entry carrying exactly the canonical fields with matching
   * values. An extra field, a legacy `version` key, or a reordering counts as a
   * difference so the one-time normalization write cleans it up.
   */
  private sameRegistry(raw: unknown[], normalized: CustomToolDefinition[]): boolean {
    if (raw.length !== normalized.length) return false
    return normalized.every((definition, index) => {
      const stored = raw[index]
      if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return false
      const record = stored as Record<string, unknown>
      const expectedKeys = definition.requestedVersion ? 3 : 2
      if (Object.keys(record).length !== expectedKeys) return false
      return (
        record.name === definition.name &&
        record.tool === definition.tool &&
        record.requestedVersion === definition.requestedVersion
      )
    })
  }

  /**
   * Persist the normalized registry and refresh derived views. A write failure is
   * logged and swallowed — a normalization pass must never brick startup — and the
   * subsequent cache/broadcast invalidation is already failure-tolerant.
   */
  private async writeNormalizedDefinitions(value: CustomToolDefinition[], previous: unknown): Promise<void> {
    try {
      await application.get('PreferenceService').set('feature.binary.tools', value)
    } catch (err) {
      logger.warn('Failed to persist normalized binary custom registry', {
        error: this.errorMessage(err),
        previousCount: Array.isArray(previous) ? previous.length : undefined
      })
      return
    }
    this.invalidateDerivedViews()
  }

  private errorMessage(err: unknown): string {
    return sanitizedCommandError(err)
  }
}
