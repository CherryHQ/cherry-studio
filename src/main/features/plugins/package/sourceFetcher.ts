import * as fs from 'node:fs'
import * as path from 'node:path'

import { loggerService } from '@logger'
import { getProxyEnvironment } from '@main/services/proxy/proxyEnv'
import { executeCommand } from '@main/utils/processRunner'
import { fetchRemoteFile } from '@main/utils/remoteFetch'
import { getShellEnv } from '@main/utils/shellEnv'

import { assertPluginDirectoryWithinLimits, extractPluginZip, unwrapSingleTopLevelDir } from './archive'
import { resolveContainedPath } from './containment'

const logger = loggerService.withContext('PluginSourceFetcher')

const SKIPPED_COPY_DIRS = new Set(['.git', 'node_modules'])
const MAX_DOWNLOAD_BYTES = 150 * 1024 * 1024 // 150 MB
const GIT_CLONE_TIMEOUT_MS = 120_000

export type PluginInstallSourceInput =
  | { readonly kind: 'url'; readonly target: string }
  | { readonly kind: 'local_dir'; readonly target: string }
  | { readonly kind: 'zip'; readonly target: string }

export interface FetchedPluginSource {
  readonly sourceKind: 'remote' | 'local' | 'archive'
  readonly sourceUrl: string | null
  readonly commitSha: string | null
  readonly packageRoot: string
  readonly fallbackName?: string
}

interface ParsedGitHubRepoUrl {
  readonly owner: string
  readonly repo: string
  readonly ref?: string
  readonly subpath?: string
  readonly cloneUrl: string
  readonly canonicalUrl: string
}

function parseGitHubUrl(rawInput: string): ParsedGitHubRepoUrl | null {
  const trimmed = rawInput.trim()

  // Shorthand: owner/repo or owner/repo/subpath
  const shorthand = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/(.+))?$/.exec(trimmed)
  if (shorthand && !trimmed.includes('://')) {
    const owner = shorthand[1]
    const repo = shorthand[2].replace(/\.git$/i, '')
    const subpath = shorthand[3]?.replace(/^\/+|\/+$/g, '') || undefined
    return {
      owner,
      repo,
      subpath,
      cloneUrl: `https://github.com/${owner}/${repo}.git`,
      canonicalUrl: subpath
        ? `https://github.com/${owner}/${repo}/tree/HEAD/${subpath}`
        : `https://github.com/${owner}/${repo}`
    }
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
  if (parsed.hostname.toLowerCase() !== 'github.com') return null

  const segments = parsed.pathname.split('/').filter(Boolean)
  if (segments.length < 2) return null

  const owner = segments[0]
  const repo = segments[1].replace(/\.git$/i, '')
  let ref: string | undefined
  let subpath: string | undefined

  if (segments[2] === 'tree' && segments.length >= 4) {
    ref = segments[3]
    if (segments.length > 4) {
      subpath = segments.slice(4).join('/')
    }
  } else if (segments[2] === 'blob' && segments.length >= 5) {
    // Allow pasting a link to plugin.json or SKILL.md inside a repo
    ref = segments[3]
    const dirSegments = segments.slice(4, -1)
    if (dirSegments.length > 0) {
      subpath = dirSegments.join('/')
    }
  }

  return {
    owner,
    repo,
    ref,
    subpath,
    cloneUrl: `https://github.com/${owner}/${repo}.git`,
    canonicalUrl: trimmed
  }
}

async function copyLocalDirectorySafe(srcDir: string, destDir: string): Promise<void> {
  await fs.promises.mkdir(destDir, { recursive: true })
  const entries = await fs.promises.readdir(srcDir, { withFileTypes: true })
  for (const entry of entries) {
    if (SKIPPED_COPY_DIRS.has(entry.name)) continue
    const srcPath = path.join(srcDir, entry.name)
    const destPath = path.join(destDir, entry.name)
    const stat = await fs.promises.lstat(srcPath)
    if (stat.isSymbolicLink()) {
      logger.warn('Skipping symlink while staging local plugin directory', { srcPath })
      continue
    }
    if (stat.isDirectory()) {
      await copyLocalDirectorySafe(srcPath, destPath)
    } else if (stat.isFile()) {
      await fs.promises.copyFile(srcPath, destPath)
      await fs.promises.chmod(destPath, stat.mode)
    }
  }
}

async function fetchViaGitClone(
  cloneUrl: string,
  ref: string | undefined,
  cloneDir: string,
  signal?: AbortSignal
): Promise<string | null> {
  if (signal?.aborted) {
    throw new Error('Plugin fetch cancelled')
  }
  const baseEnv = await getShellEnv(signal)
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    ...getProxyEnvironment(),
    GIT_TERMINAL_PROMPT: '0'
  }
  const args = ['clone', '--depth', '1']
  if (ref) {
    args.push('--branch', ref)
  }
  args.push(cloneUrl, cloneDir)

  await executeCommand('git', args, {
    env,
    timeout: GIT_CLONE_TIMEOUT_MS,
    maxOutputBytes: 1024 * 1024
  })

  let commitSha: string | null = null
  try {
    const sha = await executeCommand('git', ['-C', cloneDir, 'rev-parse', 'HEAD'], {
      env,
      timeout: 10_000,
      maxOutputBytes: 4096
    })
    commitSha = sha.trim() || null
  } catch {
    commitSha = null
  }

  // Strip .git metadata from staged package
  await fs.promises.rm(path.join(cloneDir, '.git'), { recursive: true, force: true })
  return commitSha
}

async function fetchRemoteUrl(
  rawTarget: string,
  stagingDir: string,
  signal?: AbortSignal
): Promise<FetchedPluginSource> {
  const trimmed = rawTarget.trim()
  if (!trimmed) {
    throw new Error('Plugin source URL cannot be empty')
  }

  const github = parseGitHubUrl(trimmed)

  // Direct remote .zip download
  if (!github && /\.zip(?:[?#].*)?$/i.test(trimmed)) {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error(`Unsupported archive URL protocol: ${parsed.protocol}`)
    }
    const zipPath = path.join(stagingDir, 'download.zip')
    const unpackDir = path.join(stagingDir, 'unpacked')
    await fetchRemoteFile(trimmed, zipPath, {
      maxRedirects: 5,
      maxBytes: MAX_DOWNLOAD_BYTES,
      signal,
      headers: { 'User-Agent': 'CherryStudio-PluginInstaller' }
    })
    await extractPluginZip(zipPath, unpackDir)
    const packageRoot = await unwrapSingleTopLevelDir(unpackDir)
    await assertPluginDirectoryWithinLimits(packageRoot)
    return {
      sourceKind: 'remote',
      sourceUrl: trimmed,
      commitSha: null,
      packageRoot,
      fallbackName: path.basename(parsed.pathname, '.zip')
    }
  }

  if (github) {
    const archiveZipPath = path.join(stagingDir, 'repo.zip')
    const unpackDir = path.join(stagingDir, 'unpacked')
    const zipUrl = github.ref
      ? `https://codeload.github.com/${github.owner}/${github.repo}/zip/${encodeURIComponent(github.ref)}`
      : `https://api.github.com/repos/${github.owner}/${github.repo}/zipball`

    let repoRoot: string | null = null
    let commitSha: string | null = null

    try {
      await fetchRemoteFile(zipUrl, archiveZipPath, {
        maxRedirects: 5,
        maxBytes: MAX_DOWNLOAD_BYTES,
        signal,
        headers: {
          'User-Agent': 'CherryStudio-PluginInstaller',
          Accept: 'application/vnd.github+json'
        }
      })
      await extractPluginZip(archiveZipPath, unpackDir)
      repoRoot = await unwrapSingleTopLevelDir(unpackDir)
      // GitHub zipball top-level directory is typically `owner-repo-<shortSha>`
      const dirName = path.basename(repoRoot)
      const shaMatch = /-([0-9a-f]{7,40})$/i.exec(dirName)
      if (shaMatch) commitSha = shaMatch[1]
    } catch (downloadError) {
      logger.warn('Direct repository archive download failed; falling back to shallow git clone', {
        url: github.canonicalUrl,
        error: downloadError instanceof Error ? downloadError.message : String(downloadError)
      })
      await fs.promises.rm(unpackDir, { recursive: true, force: true }).catch(() => {})
      const cloneDir = path.join(stagingDir, 'clone')
      commitSha = await fetchViaGitClone(github.cloneUrl, github.ref, cloneDir, signal)
      repoRoot = cloneDir
    }

    let packageRoot = repoRoot
    if (github.subpath) {
      const sub = await resolveContainedPath(repoRoot, `./${github.subpath}`)
      if (!sub) {
        throw new Error(`Subpath "${github.subpath}" was not found inside repository`)
      }
      packageRoot = sub
    }

    await assertPluginDirectoryWithinLimits(packageRoot)
    return {
      sourceKind: 'remote',
      sourceUrl: github.canonicalUrl,
      commitSha,
      packageRoot,
      fallbackName: github.subpath ? path.basename(github.subpath) : github.repo
    }
  }

  // Generic HTTPS repository URL via shallow clone
  let parsedUrl: URL
  try {
    parsedUrl = new URL(trimmed)
  } catch {
    throw new Error(`Invalid plugin URL: ${trimmed}`)
  }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    throw new Error(`Unsupported plugin URL protocol: ${parsedUrl.protocol}`)
  }
  const cloneDir = path.join(stagingDir, 'clone')
  const commitSha = await fetchViaGitClone(trimmed, undefined, cloneDir, signal)
  await assertPluginDirectoryWithinLimits(cloneDir)
  return {
    sourceKind: 'remote',
    sourceUrl: trimmed,
    commitSha,
    packageRoot: cloneDir,
    fallbackName: path.basename(parsedUrl.pathname).replace(/\.git$/i, '') || undefined
  }
}

/**
 * Fetch a plugin source (`url`, `local_dir`, or `zip`) into an isolated `stagingDir`
 * and return the resolved package root directory ready for parsing and digesting.
 */
export async function fetchPluginSource(
  input: PluginInstallSourceInput,
  stagingDir: string,
  signal?: AbortSignal
): Promise<FetchedPluginSource> {
  await fs.promises.mkdir(stagingDir, { recursive: true })

  if (input.kind === 'local_dir') {
    const sourceDir = path.resolve(input.target)
    const stat = await fs.promises.stat(sourceDir)
    if (!stat.isDirectory()) {
      throw new Error(`Plugin source path is not a directory: ${sourceDir}`)
    }
    const stagedPackage = path.join(stagingDir, 'package')
    await copyLocalDirectorySafe(sourceDir, stagedPackage)
    await assertPluginDirectoryWithinLimits(stagedPackage)
    return {
      sourceKind: 'local',
      sourceUrl: sourceDir,
      commitSha: null,
      packageRoot: stagedPackage,
      fallbackName: path.basename(sourceDir)
    }
  }

  if (input.kind === 'zip') {
    const zipPath = path.resolve(input.target)
    const unpackDir = path.join(stagingDir, 'unpacked')
    await extractPluginZip(zipPath, unpackDir)
    const packageRoot = await unwrapSingleTopLevelDir(unpackDir)
    await assertPluginDirectoryWithinLimits(packageRoot)
    return {
      sourceKind: 'archive',
      sourceUrl: zipPath,
      commitSha: null,
      packageRoot,
      fallbackName: path.basename(zipPath, path.extname(zipPath))
    }
  }

  return fetchRemoteUrl(input.target, stagingDir, signal)
}
