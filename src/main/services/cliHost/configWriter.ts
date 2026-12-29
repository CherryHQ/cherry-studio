import { readlink } from 'node:fs/promises'
import path from 'node:path'

import { application } from '@application'
import { gooseConfigDirectory } from '@cherrystudio/agent-runtime-goose-acp'
import { loggerService } from '@logger'
import { getHermesHome, resolveHermesHome } from '@main/services/localRuntime'
import { mergeEnvironment } from '@main/utils/env'
import { atomicWriteFile, ensureDir, read, realpath, remove } from '@main/utils/file'
import { getRawShellEnv } from '@main/utils/shellEnv'
import type { CliConfigTarget, CliConfigWriteFile, FileConfiguredCli } from '@shared/cliConfig'
import { CLI_CONFIG_FILE_SPECS, getCliConfigTargets } from '@shared/cliConfig'
import { type AbsoluteFilePath, AbsoluteFilePathSchema } from '@shared/types/file'

const logger = loggerService.withContext('CodeCliConfigWriter')

/** CLI config files carry credentials — owner-only from birth. */
const CLI_CONFIG_FILE_MODE = 0o600

interface FileSnapshot {
  absPath: AbsoluteFilePath
  existed: boolean
  previousContent: string
}

/** Resolve a declarative target path against its base: the pinned Hermes home, or sys.home for `~/…` spec paths. */
async function resolveTargetPath(
  target: CliConfigTarget,
  overrides?: Record<string, string>
): Promise<AbsoluteFilePath> {
  if (target === 'openclaw-config')
    return AbsoluteFilePathSchema.parse(
      path.join(overrides?.OPENCLAW_STATE_DIR || application.getPath('external.openclaw.config'), 'openclaw.json')
    )
  const { pathBase, path: specPath } = CLI_CONFIG_FILE_SPECS[target]
  if (pathBase === 'deepseek-harness-home')
    return AbsoluteFilePathSchema.parse(
      path.join(overrides?.DSH_HOME || application.getPath('external.deepseek_harness.config'), specPath)
    )
  const env = mergeEnvironment(await getRawShellEnv(), overrides)
  if (pathBase === 'hermes-home') {
    const home = overrides?.HERMES_HOME ? resolveHermesHome(env) : await getHermesHome()
    return AbsoluteFilePathSchema.parse(path.join(home, specPath))
  }
  const directories: Partial<Record<CliConfigTarget, string | undefined>> = {
    'claude-settings': env.CLAUDE_CONFIG_DIR,
    'codex-config': env.CODEX_HOME,
    'codex-auth': env.CODEX_HOME,
    'pi-settings': env.PI_CODING_AGENT_DIR,
    'pi-models': env.PI_CODING_AGENT_DIR,
    'qwen-settings': env.QWEN_HOME,
    'minimax-config': env.MINIMAX_DATA_DIR?.trim() || env.MAVIS_DATA_DIR?.trim(),
    'codebuddy-settings': env.CODEBUDDY_CONFIG_DIR,
    'codebuddy-models': env.CODEBUDDY_CONFIG_DIR,
    'kimi-config': env.KIMI_CODE_HOME,
    'copilot-settings': env.COPILOT_HOME,
    'copilot-mcp': env.COPILOT_HOME,
    'copilot-providers': env.COPILOT_HOME,
    'kiro-settings': env.KIRO_HOME && path.join(env.KIRO_HOME, 'settings'),
    'kiro-mcp': env.KIRO_HOME && path.join(env.KIRO_HOME, 'settings'),
    'vibe-config': env.VIBE_HOME,
    'vibe-env': env.VIBE_HOME,
    'grok-config': env.GROK_HOME,
    'snow-config': env.SNOW_CONFIG_DIR,
    'snow-settings': env.SNOW_CONFIG_DIR,
    'snow-proxy': env.SNOW_CONFIG_DIR,
    'zcode-config': env.ZCODE_HOME && path.join(env.ZCODE_HOME, 'v2'),
    'zcode-providers': env.ZCODE_HOME && path.join(env.ZCODE_HOME, 'v2'),
    'zcode-cli': env.ZCODE_HOME && path.join(env.ZCODE_HOME, 'cli'),
    'cortex-settings': env.SNOWFLAKE_HOME && path.join(env.SNOWFLAKE_HOME, 'cortex'),
    'cortex-mcp': env.SNOWFLAKE_HOME && path.join(env.SNOWFLAKE_HOME, 'cortex'),
    'cortex-permissions': env.SNOWFLAKE_HOME && path.join(env.SNOWFLAKE_HOME, 'cortex')
  }
  let filename = directories[target]
    ? path.join(directories[target], path.basename(specPath))
    : path.join(application.getPath('sys.home'), specPath.replace(/^~[/\\]/, ''))
  const home = application.getPath('sys.home')
  const configHome = env.XDG_CONFIG_HOME || application.getPath('external.xdg.config')
  const roaming = env.APPDATA || application.getPath('external.windows.roaming')
  if (target === 'zcode-acp')
    filename = path.join(
      env.XDG_CONFIG_HOME ? path.join(configHome, 'zcode-acp') : application.getPath('external.zcode_acp.config'),
      'config.json'
    )
  if (target === 'glm-credentials')
    filename = path.join(
      env.XDG_CONFIG_HOME ? path.join(configHome, 'glm-acp-agent') : application.getPath('external.glm_acp.config'),
      'credentials.json'
    )
  if (target === 'omp-settings' || target === 'omp-models') {
    const profile = (env.OMP_PROFILE ?? env.PI_PROFILE)?.trim()
    const namedProfile =
      profile &&
      profile !== 'default' &&
      /^[a-z0-9][a-z0-9._-]{0,63}$/.test(profile) &&
      !profile.endsWith('.') &&
      !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(profile)
    const root = env.PI_CONFIG_DIR ? path.join(home, env.PI_CONFIG_DIR) : application.getPath('external.omp.config')
    const directory = namedProfile
      ? path.join(root, 'profiles', profile, 'agent')
      : env.PI_CODING_AGENT_DIR ||
        (env.PI_CONFIG_DIR ? path.join(root, 'agent') : application.getPath('external.omp.agent'))
    filename = path.join(directory, path.basename(specPath))
    if (target === 'omp-settings' && (await readOrNull(AbsoluteFilePathSchema.parse(filename))) === null) {
      const legacy = path.join(directory, 'config.yaml')
      if ((await readOrNull(AbsoluteFilePathSchema.parse(legacy))) !== null) filename = legacy
    }
  }
  if (target === 'copilot-providers' && env.COPILOT_PROVIDERS_CONFIG) filename = env.COPILOT_PROVIDERS_CONFIG
  if (target.startsWith('cline-')) {
    filename = path.join(
      env.CLINE_DATA_DIR ||
        (env.CLINE_DIR ? path.join(env.CLINE_DIR, 'data') : application.getPath('external.cline.data')),
      'settings',
      path.basename(specPath)
    )
  }
  if (target === 'kilo-config') {
    const directory = env.XDG_CONFIG_HOME ? path.join(configHome, 'kilo') : application.getPath('external.kilo.config')
    filename = env.KILO_CONFIG || path.join(directory, 'kilo.jsonc')
    if (
      !env.KILO_CONFIG &&
      (await readOrNull(AbsoluteFilePathSchema.parse(filename))) === null &&
      (await readOrNull(AbsoluteFilePathSchema.parse(path.join(directory, 'kilo.json')))) !== null
    ) {
      filename = path.join(directory, 'kilo.json')
    }
  }
  if (target === 'mimocode-config') {
    const configFilenames = ['mimocode.jsonc', 'mimocode.json', 'config.json'] as const
    const findExistingConfig = async (dir: string): Promise<string | null> => {
      for (const name of configFilenames) {
        const candidate = path.join(dir, name)
        if ((await readOrNull(AbsoluteFilePathSchema.parse(candidate))) !== null) return candidate
      }
      return null
    }
    const mimoConfig = env.MIMOCODE_CONFIG?.trim()
    if (mimoConfig) {
      filename = mimoConfig
    } else {
      const mimoConfigDir = env.MIMOCODE_CONFIG_DIR?.trim()
      const mimoHome = env.MIMOCODE_HOME?.trim()
      const xdgDir = env.XDG_CONFIG_HOME
        ? path.join(configHome, 'mimocode')
        : application.getPath('external.mimocode.config')
      let directory: string
      if (mimoConfigDir) {
        directory = mimoConfigDir
      } else if (mimoHome && path.isAbsolute(mimoHome)) {
        directory = path.join(mimoHome, 'config')
      } else if ((await findExistingConfig(xdgDir)) !== null) {
        directory = xdgDir
      } else if (process.platform === 'win32' && env.LOCALAPPDATA?.trim()) {
        const localDir = path.join(env.LOCALAPPDATA.trim(), 'mimocode')
        directory = (await findExistingConfig(localDir)) !== null ? localDir : xdgDir
      } else {
        directory = xdgDir
      }
      filename = (await findExistingConfig(directory)) ?? path.join(directory, 'mimocode.jsonc')
    }
  }
  if (target === 'goose-config') {
    const segments = gooseConfigDirectory(env, process.platform)
    const directory = segments ? path.join(...segments) : application.getPath('external.goose.config')
    filename = path.join(directory, 'config.yaml')
  }
  if (target.startsWith('devin-')) {
    const directory = (process.platform === 'win32' ? env.APPDATA : env.XDG_CONFIG_HOME)
      ? path.join(process.platform === 'win32' ? roaming : configHome, 'devin')
      : application.getPath('external.devin.config')
    filename = path.join(directory, path.basename(specPath))
  }
  if (target === 'trae-config') {
    const directory =
      process.platform === 'win32' && env.APPDATA
        ? path.join(roaming, 'trae_cli')
        : process.platform !== 'win32' && process.platform !== 'darwin' && env.XDG_CONFIG_HOME
          ? path.join(configHome, 'trae_cli')
          : application.getPath('external.trae.config')
    filename = path.join(directory, 'trae_cli.yaml')
  }
  if (target === 'amp-settings' && (await readOrNull(AbsoluteFilePathSchema.parse(`${filename}c`))) !== null)
    filename += 'c'
  if (target === 'opencode-config') {
    filename =
      env.OPENCODE_CONFIG ||
      path.join(env.XDG_CONFIG_HOME || application.getPath('sys.home', '.config'), 'opencode', 'opencode.json')
    if (!env.OPENCODE_CONFIG && (await readOrNull(AbsoluteFilePathSchema.parse(`${filename}c`))) !== null)
      filename += 'c'
  }
  return AbsoluteFilePathSchema.parse(filename)
}

/**
 * OMP accepts `config.yaml` alongside `config.yml` (tried in order
 * `["config.yml", "config.yaml"]`; see OMP 18.18.1 `OE` array and its
 * `for (let t of OE)` loader). Its generic `ConfigFile` class derives the same
 * `.yaml` fallback for every `.yml` path — including `models.yml` — and
 * resolves `.yml` first, then `.yaml`. If only the `.yaml` variant exists,
 * preserve it instead of creating a higher-priority `.yml` that would shadow
 * the user's active configuration. When `.yml` exists (or neither exists), keep
 * the declared `.yml` path.
 *
 * The fallback path is derived from the resolved primary path (same base dir,
 * `.yml` → `.yaml`) so `hermes-home` vs `sys.home` resolution stays in one
 * place (`resolveTargetPath`).
 */
const OMP_YAML_FALLBACK_TARGETS: ReadonlySet<CliConfigTarget> = new Set(['omp-settings', 'omp-models'])

async function readOrNull(absPath: AbsoluteFilePath): Promise<string | null> {
  try {
    return await read(absPath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

function resolveFallbackPath(primaryPath: AbsoluteFilePath): AbsoluteFilePath | null {
  if (!primaryPath.endsWith('.yml')) return null
  return AbsoluteFilePathSchema.parse(`${primaryPath.slice(0, -4)}.yaml`)
}

async function readActiveFile(
  target: CliConfigTarget,
  primaryPath: AbsoluteFilePath
): Promise<{ path: AbsoluteFilePath; content: string | null }> {
  if (!OMP_YAML_FALLBACK_TARGETS.has(target)) return { path: primaryPath, content: await readOrNull(primaryPath) }
  const primaryContent = await readOrNull(primaryPath)
  if (primaryContent !== null) return { path: primaryPath, content: primaryContent }
  const fallbackPath = resolveFallbackPath(primaryPath)
  if (!fallbackPath) return { path: primaryPath, content: null }
  const fallbackContent = await readOrNull(fallbackPath)
  if (fallbackContent !== null) return { path: fallbackPath, content: fallbackContent }
  return { path: primaryPath, content: null }
}

/** One config file's read result for `code_cli.read_config`: `content === null` ⇔ the file does not exist. */
export interface CliConfigReadFile {
  target: CliConfigTarget
  path: AbsoluteFilePath
  content: string | null
}

/**
 * Batch read of CLI config files — the read counterpart of `writeCliConfigFiles`
 * (same `resolveTargetPath` resolution, so reads and writes address identical paths).
 * ENOENT maps to `content: null`; any other read error aborts and rethrows.
 * Duplicate targets are deduplicated by the route schema, not here.
 */
export async function readCliConfigFiles(
  targets: readonly CliConfigTarget[],
  overrides?: Record<string, string>
): Promise<CliConfigReadFile[]> {
  return Promise.all(
    targets.map(async (target) => {
      const primaryPath = await resolveTargetPath(target, overrides)
      const { path: activePath, content } = await readActiveFile(target, primaryPath)
      return { target, path: activePath, content }
    })
  )
}

async function resolveWritePath(filename: AbsoluteFilePath): Promise<AbsoluteFilePath> {
  try {
    return await realpath(filename)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    try {
      const target = await readlink(filename)
      return resolveWritePath(AbsoluteFilePathSchema.parse(path.resolve(path.dirname(filename), target)))
    } catch (linkError) {
      if ((linkError as NodeJS.ErrnoException).code !== 'ENOENT') throw linkError
      return filename
    }
  }
}

/**
 * Transactional batch write of a file-configured CLI's config files — the only
 * disk-write path for `code_cli.write_config`. The target enum is the write
 * allow-list (the renderer never sends a path); this only re-checks that each
 * target belongs to `cliTool` and appears once.
 *
 * Per file, in batch order: snapshot → atomic 0600 write or hard delete.
 * The first failure rolls back in reverse order (restore previous content, hard
 * unlink files that did not exist — never the trash, they may hold secrets) and
 * rethrows the ORIGINAL error; rollback failures are logged, never thrown.
 */
export async function writeCliConfigFiles<T = void>(
  cliTool: FileConfiguredCli,
  files: CliConfigWriteFile[],
  commit?: () => T,
  overrides?: Record<string, string>
): Promise<T | undefined> {
  const allowed = new Set(getCliConfigTargets(cliTool))
  const seen = new Set<CliConfigTarget>()
  for (const file of files) {
    if (!allowed.has(file.target)) {
      throw new Error(`${file.target} is not a config file of ${cliTool}`)
    }
    if (seen.has(file.target)) {
      throw new Error(`Duplicate config target: ${file.target}`)
    }
    seen.add(file.target)
  }

  const snapshots: FileSnapshot[] = []
  try {
    for (const file of files) {
      const primaryPath = await resolveTargetPath(file.target, overrides)
      // Single read decides both the active path and the snapshot content, so
      // the path decision cannot go stale before the snapshot.
      const { path: activePath, content: previousContent } = await readActiveFile(file.target, primaryPath)
      const absPath = await resolveWritePath(activePath)
      snapshots.push({ absPath, existed: previousContent !== null, previousContent: previousContent ?? '' })
      if ('delete' in file) {
        await remove(absPath)
        logger.info(`Deleted ${cliTool} config at ${absPath}`)
      } else {
        await ensureDir(AbsoluteFilePathSchema.parse(path.dirname(absPath)))
        await atomicWriteFile(absPath, file.content, { mode: CLI_CONFIG_FILE_MODE })
        logger.info(`Applied ${cliTool} config to ${absPath}`)
      }
    }
    return commit?.()
  } catch (error) {
    for (const snapshot of snapshots.slice().reverse()) {
      if (snapshot.existed) {
        await atomicWriteFile(snapshot.absPath, snapshot.previousContent, { mode: CLI_CONFIG_FILE_MODE }).catch(
          (rollbackError) =>
            logger.error(`Failed to roll back ${snapshot.absPath} after write failure`, rollbackError as Error)
        )
      } else {
        await remove(snapshot.absPath).catch((rollbackError) =>
          logger.error(`Failed to delete ${snapshot.absPath} during rollback`, rollbackError as Error)
        )
      }
    }
    throw error
  }
}
