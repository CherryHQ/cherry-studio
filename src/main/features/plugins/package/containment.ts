import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { isOutsidePath } from '@main/utils/file'

const PLUGIN_NAME_RE = /^[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?$/

/**
 * Agent Plugins v1.0.0 §4.1 plugin identifier validation:
 * 1..64 chars, lowercase alphanumeric / hyphen / dot, alphanumeric boundaries,
 * and no consecutive `--` or `..`.
 */
export function validatePluginName(name: string): boolean {
  if (!name || name.length > 64) return false
  if (!PLUGIN_NAME_RE.test(name)) return false
  if (name.includes('--') || name.includes('..')) return false
  return true
}

/**
 * Normalize an arbitrary display/folder name into a valid Agent Plugins v1.0.0 ID.
 * Used for bare `SKILL.md` packages or legacy manifests whose names contain uppercase
 * letters or spaces.
 */
export function derivePluginIdFromName(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/-{2,}/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 64)
    .replace(/[.-]+$/, '')
  return normalized && validatePluginName(normalized) ? normalized : 'plugin'
}

/**
 * Synchronous lexical containment check (does not touch the filesystem).
 */
export function resolveContainedLexicalPath(
  rootDir: string,
  relativePath: string,
  options?: { readonly requireDotSlash?: boolean }
): string | null {
  if (!relativePath || relativePath.includes('\0')) return null
  if (path.isAbsolute(relativePath)) return null
  if (options?.requireDotSlash && relativePath !== '.' && !relativePath.startsWith('./')) {
    return null
  }
  const resolvedRoot = path.resolve(rootDir)
  const candidate = path.resolve(resolvedRoot, relativePath)
  const rel = path.relative(resolvedRoot, candidate)
  if (rel && isOutsidePath(rel)) return null
  return candidate
}

/**
 * Resolve `relativePath` inside `rootDir`, following symlinks and rejecting any path
 * that does not exist or escapes `realpath(rootDir)`.
 */
export async function resolveContainedPath(
  rootDir: string,
  relativePath: string,
  options?: { readonly requireDotSlash?: boolean }
): Promise<string | null> {
  const lexical = resolveContainedLexicalPath(rootDir, relativePath, options)
  if (!lexical) return null

  try {
    const [realRoot, realTarget] = await Promise.all([fs.promises.realpath(rootDir), fs.promises.realpath(lexical)])
    const rel = path.relative(realRoot, realTarget)
    if (rel && isOutsidePath(rel)) return null
    return realTarget
  } catch {
    return null
  }
}

/**
 * Verify that `candidatePath` (once resolved) stays inside at least one of `allowedRoots`.
 */
export function isPathWithinAnyRoot(candidatePath: string, allowedRoots: readonly string[]): boolean {
  const resolvedCandidate = path.resolve(candidatePath)
  return allowedRoots.some((root) => {
    const resolvedRoot = path.resolve(root)
    const rel = path.relative(resolvedRoot, resolvedCandidate)
    return !rel || !isOutsidePath(rel)
  })
}

export interface PluginPlaceholderVars {
  readonly pluginRoot: string
  readonly pluginData: string
}

/**
 * Expand only `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` placeholders.
 * Never evaluates arbitrary environment variables or shell syntax.
 */
export function expandPluginPlaceholders(value: string, vars: PluginPlaceholderVars): string {
  return value.replace(/\$\{(PLUGIN_ROOT|PLUGIN_DATA)\}/g, (_match, key: string) =>
    key === 'PLUGIN_ROOT' ? vars.pluginRoot : vars.pluginData
  )
}

/**
 * Compute a deterministic SHA-256 digest over all regular files in `rootDir`,
 * ignoring `.git` directories and rejecting symlinks that escape `rootDir`.
 */
export async function computeDirectoryDigest(rootDir: string): Promise<string> {
  const realRoot = await fs.promises.realpath(rootDir)
  const files: string[] = []

  const walk = async (dir: string): Promise<void> => {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.name === '.git') continue
      const fullPath = path.join(dir, entry.name)
      const stat = await fs.promises.lstat(fullPath)
      if (stat.isSymbolicLink()) {
        const targetReal = await fs.promises.realpath(fullPath).catch(() => null)
        if (!targetReal || isOutsidePath(path.relative(realRoot, targetReal))) {
          throw new Error(`Package contains symlink escaping root: ${path.relative(realRoot, fullPath)}`)
        }
        continue
      }
      if (stat.isDirectory()) {
        await walk(fullPath)
      } else if (stat.isFile()) {
        files.push(fullPath)
      }
    }
  }

  await walk(realRoot)
  files.sort((a, b) => {
    const relA = path.relative(realRoot, a).split(path.sep).join('/')
    const relB = path.relative(realRoot, b).split(path.sep).join('/')
    return relA.localeCompare(relB)
  })

  const hash = createHash('sha256')
  for (const file of files) {
    const rel = path.relative(realRoot, file).split(path.sep).join('/')
    hash.update(rel)
    hash.update('\0')
    hash.update(await fs.promises.readFile(file))
    hash.update('\0')
  }
  return `sha256:${hash.digest('hex')}`
}
