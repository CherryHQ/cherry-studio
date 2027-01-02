import * as fs from 'node:fs'
import * as path from 'node:path'

import { loggerService } from '@logger'
import { getProxyEnvironment } from '@main/services/proxy/proxyEnv'
import { isOutsidePath } from '@main/utils/file'
import {
  CommandFailedError,
  CommandOutputLimitError,
  crossPlatformSpawn,
  killProcessTree
} from '@main/utils/processRunner'
import { fetchRemoteFile } from '@main/utils/remoteFetch'
import { getShellEnv } from '@main/utils/shellEnv'
import { assertNoFoldedPathCollisions } from '@main/utils/zipSafety'
import { isValidGitRef } from '@shared/utils/skillMarketplace'

import { resolveGithubCommit } from '../skills/skillRemoteSource'
import {
  assertPluginDirectoryWithinLimits,
  extractPluginZip,
  MAX_PLUGIN_PACKAGE_FILES,
  MAX_PLUGIN_PACKAGE_SIZE,
  type PluginDirectoryLimits,
  unwrapSingleTopLevelDir,
  validateArchiveUploadPayload
} from './archive'
import {
  deriveDeterministicPluginId,
  resolveContainedLexicalPath,
  resolveContainedPath,
  sanitizeStagedPackageTree
} from './containment'

const logger = loggerService.withContext('PluginSourceFetcher')

export function decodeUnreservedPercentEscapes(value: string): string {
  return value.replace(/%([\da-f]{2})/gi, (escape, hex: string) => {
    const character = String.fromCharCode(Number.parseInt(hex, 16))
    return /^[A-Za-z0-9._~-]$/.test(character) ? character : escape
  })
}

const SKIPPED_COPY_DIRS = new Set(['.git', 'node_modules'])
const MAX_DOWNLOAD_BYTES = 150 * 1024 * 1024 // 150 MB
const GIT_CLONE_TIMEOUT_MS = 120_000
const MAX_GIT_OUTPUT_BYTES = 16 * 1024 * 1024
const GIT_WATCHDOG_INTERVAL_MS = 50

export type PluginFetchLimits = PluginDirectoryLimits

export type PluginInstallSourceInput =
  | { readonly kind: 'url'; readonly target: string; readonly preserveGithubRef?: boolean }
  | { readonly kind: 'local_dir'; readonly target: string }
  | { readonly kind: 'zip'; readonly target: string }

export interface FetchedPluginSource {
  readonly sourceKind: 'remote' | 'local' | 'archive'
  readonly sourceUrl: string | null
  /** Verified equivalent remote source URLs resolving to the same descriptor during alias upgrades. */
  readonly equivalentSourceUrls?: readonly string[]
  readonly commitSha: string | null
  readonly packageRoot: string
  readonly fallbackName?: string
}

interface ParsedGitHubRepoUrl {
  readonly owner: string
  readonly repo: string
  readonly ref?: string
  readonly subpath?: string
  /** Segments after `tree/` or `blob/` (blob file name excluded); a branch name may span several. */
  readonly refAndPath?: readonly string[]
  readonly cloneUrl: string
  readonly canonicalUrl: string
}

interface CopyBudget {
  files: number
  bytes: number
  readonly maxFiles: number
  readonly maxBytes: number
}

function resolveLimits(limits?: PluginFetchLimits): { maxBytes: number; maxFiles: number } {
  return {
    maxBytes: limits?.maxBytes ?? MAX_PLUGIN_PACKAGE_SIZE,
    maxFiles: limits?.maxFiles ?? MAX_PLUGIN_PACKAGE_FILES
  }
}

const FULL_COMMIT_SHA_RE = /^[0-9a-f]{40}$/i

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

  let rawSegments: string[]
  try {
    rawSegments = parsed.pathname.split('/').filter(Boolean).map(decodeURIComponent)
  } catch {
    return null
  }
  if (rawSegments.length < 2) return null

  const owner = rawSegments[0]
  const repo = rawSegments[1].replace(/\.git$/i, '')
  let ref: string | undefined
  let subpath: string | undefined
  let refAndPath: string[] | undefined

  if (rawSegments.length > 2) {
    if (rawSegments[2] === 'tree' && rawSegments.length >= 4) {
      ref = rawSegments[3]
      if (!isValidGitRef(ref)) return null
      refAndPath = rawSegments.slice(3)
      if (rawSegments.length > 4) {
        const subParts = rawSegments.slice(4)
        if (subParts.some((seg) => !seg || seg === '.' || seg === '..' || seg.includes('\\'))) return null
        subpath = subParts.join('/')
      }
    } else if (rawSegments[2] === 'blob' && rawSegments.length >= 5) {
      // Allow pasting a link to plugin.json or SKILL.md inside a repo
      ref = rawSegments[3]
      if (!isValidGitRef(ref)) return null
      refAndPath = rawSegments.slice(3, -1)
      const dirSegments = rawSegments.slice(4, -1)
      if (dirSegments.some((seg) => !seg || seg === '.' || seg === '..' || seg.includes('\\'))) return null
      if (dirSegments.length > 0) {
        subpath = dirSegments.join('/')
      }
    } else {
      return null
    }
  }

  return {
    owner,
    repo,
    ref,
    subpath,
    refAndPath,
    cloneUrl: `https://github.com/${owner}/${repo}.git`,
    canonicalUrl: trimmed
  }
}

/** A branch name may contain `/`, so only the remote's refs say where the ref ends and the subpath starts. */
async function resolveGitHubRefAndPath(github: ParsedGitHubRepoUrl): Promise<{ ref?: string; subpath?: string }> {
  if (!github.refAndPath || github.refAndPath.length < 2) return github
  try {
    const { ref, target } = await resolveGithubCommit(github.cloneUrl, [...github.refAndPath], null)
    if (!isValidGitRef(ref)) return github
    return { ref, subpath: target.kind === 'directory' ? target.path : undefined }
  } catch (error) {
    logger.warn('Could not resolve the GitHub ref from the remote; using the first path segment', {
      url: github.canonicalUrl,
      error: error instanceof Error ? error.message : String(error)
    })
    return github
  }
}

async function copyLocalDirectorySafe(srcDir: string, destDir: string, budget: CopyBudget): Promise<void> {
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
      await copyLocalDirectorySafe(srcPath, destPath, budget)
    } else if (stat.isFile()) {
      if (budget.files + 1 > budget.maxFiles) {
        throw new Error(`Plugin package exceeds the ${budget.maxFiles}-file limit during staging`)
      }
      if (budget.bytes + stat.size > budget.maxBytes) {
        throw new Error(`Plugin package exceeds the ${budget.maxBytes}-byte limit during staging`)
      }
      await fs.promises.copyFile(srcPath, destPath)
      await fs.promises.chmod(destPath, stat.mode)
      budget.files += 1
      budget.bytes += stat.size
    }
  }
}

async function measureDirectoryBytes(rootDir: string): Promise<number> {
  let total = 0
  const walk = async (dir: string): Promise<void> => {
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      const stat = await fs.promises.lstat(fullPath).catch(() => null)
      if (!stat || stat.isSymbolicLink()) continue
      if (stat.isDirectory()) {
        await walk(fullPath)
      } else if (stat.isFile()) {
        total += stat.size
      }
    }
  }
  await walk(rootDir)
  return total
}

async function runBoundedGit(
  args: string[],
  env: NodeJS.ProcessEnv,
  options?: {
    readonly signal?: AbortSignal
    readonly monitorDir?: string
    readonly maxStagingBytes?: number
  }
): Promise<string> {
  if (options?.signal?.aborted) {
    throw new Error('Plugin fetch cancelled')
  }

  return new Promise<string>((resolve, reject) => {
    const child = crossPlatformSpawn('git', args, { env })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let outputBytes = 0
    let abortError: Error | undefined
    let finished = false
    let checkingDisk = false

    const cleanupTimers = () => {
      clearTimeout(timeoutId)
      if (watchdogId) clearInterval(watchdogId)
      options?.signal?.removeEventListener('abort', onAbort)
    }

    const terminate = (err: Error) => {
      if (finished || abortError) return
      abortError = err
      killProcessTree(child)
    }

    const onAbort = () => terminate(new Error('Plugin fetch cancelled'))
    options?.signal?.addEventListener('abort', onAbort, { once: true })

    const timeoutId = setTimeout(() => {
      terminate(new Error(`Git command timed out after ${GIT_CLONE_TIMEOUT_MS}ms`))
    }, GIT_CLONE_TIMEOUT_MS)

    const watchdogId =
      options?.monitorDir && options.maxStagingBytes !== undefined
        ? setInterval(() => {
            if (checkingDisk || finished || abortError) return
            checkingDisk = true
            void measureDirectoryBytes(options.monitorDir!)
              .then((bytes) => {
                if (!finished && bytes > options.maxStagingBytes!) {
                  terminate(
                    new Error(
                      `Plugin git staging (${bytes} bytes) exceeded the ${options.maxStagingBytes}-byte ceiling`
                    )
                  )
                }
              })
              .catch(() => {})
              .finally(() => {
                checkingDisk = false
              })
          }, GIT_WATCHDOG_INTERVAL_MS)
        : undefined

    const collect = (bucket: Buffer[], chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      outputBytes += buf.length
      if (outputBytes > MAX_GIT_OUTPUT_BYTES) {
        terminate(new CommandOutputLimitError(MAX_GIT_OUTPUT_BYTES))
        return
      }
      bucket.push(buf)
    }

    child.stdout?.on('data', (chunk) => collect(stdoutChunks, chunk))
    child.stderr?.on('data', (chunk) => collect(stderrChunks, chunk))
    child.on('error', (error) => {
      if (finished) return
      finished = true
      cleanupTimers()
      reject(error)
    })
    child.on('close', (code) => {
      if (finished) return
      finished = true
      cleanupTimers()
      if (abortError) {
        reject(abortError)
        return
      }
      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      const stderr = Buffer.concat(stderrChunks).toString('utf8')
      if (code === 0) {
        resolve(stdout)
      } else {
        reject(new CommandFailedError(code ?? 1, stdout, stderr))
      }
    })
  })
}

async function resolveGitSubtreeOid(
  repoGitDir: string,
  subpath: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal
): Promise<string> {
  const normalizedSubpath = subpath.replace(/^\/+|\/+$/g, '')
  const output = await runBoundedGit(
    ['--git-dir', repoGitDir, 'ls-tree', '-z', '--full-tree', 'FETCH_HEAD', '--', `:(top,literal)${normalizedSubpath}`],
    env,
    { signal }
  )
  const records = output.split('\0').filter(Boolean)
  if (records.length !== 1) {
    throw new Error(`Subpath "${subpath}" was not found inside repository`)
  }
  const tab = records[0].indexOf('\t')
  if (tab === -1) {
    throw new Error(`Subpath "${subpath}" was not found inside repository`)
  }
  const [, type, oid] = records[0].slice(0, tab).trim().split(/\s+/)
  if (type !== 'tree' || !oid) {
    throw new Error(`Subpath "${subpath}" is not a directory inside repository`)
  }
  return oid
}

export async function fetchViaGitClone(
  cloneUrl: string,
  ref: string | undefined,
  cloneDir: string,
  signal?: AbortSignal,
  options?: {
    readonly subpath?: string
    readonly limits?: PluginFetchLimits
  }
): Promise<string | null> {
  if (signal?.aborted) {
    throw new Error('Plugin fetch cancelled')
  }
  if (ref !== undefined && !isValidGitRef(ref)) {
    throw new Error(`Invalid git ref: ${ref}`)
  }

  const { maxBytes, maxFiles } = resolveLimits(options?.limits)
  const maxStagingBytes = maxBytes + Math.max(64 * 1024, Math.ceil(maxBytes * 0.25))
  const baseEnv = await getShellEnv(signal)
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    ...getProxyEnvironment(),
    GIT_TERMINAL_PROMPT: '0',
    GIT_LFS_SKIP_SMUDGE: '1',
    GIT_ASKPASS: '',
    GCM_INTERACTIVE: 'never'
  }

  const stagingParent = path.dirname(cloneDir)
  await fs.promises.mkdir(stagingParent, { recursive: true })
  const repoGitDir = await fs.promises.mkdtemp(path.join(stagingParent, 'repo-'))
  const objectsDir = path.join(repoGitDir, 'objects')

  try {
    await runBoundedGit(['init', '--bare', '--quiet', repoGitDir], env, { signal })

    const fetchTarget = ref ?? 'HEAD'
    const baseFetchArgs = ['--git-dir', repoGitDir, 'fetch', '--quiet', '--depth', '1', '--no-tags']
    try {
      await runBoundedGit([...baseFetchArgs, `--filter=blob:limit=${maxBytes + 1}`, '--', cloneUrl, fetchTarget], env, {
        signal,
        monitorDir: objectsDir,
        maxStagingBytes
      })
    } catch (filterError) {
      if (
        signal?.aborted ||
        (filterError instanceof Error && /staging.*exceeded|limit|cancelled/i.test(filterError.message))
      ) {
        throw filterError
      }
      // Fall back for hosts or local repositories with uploadpack.allowFilter disabled while keeping active disk budget enforcement
      await fs.promises.rm(repoGitDir, { recursive: true, force: true })
      await runBoundedGit(['init', '--bare', '--quiet', repoGitDir], env, { signal })
      await runBoundedGit([...baseFetchArgs, '--', cloneUrl, fetchTarget], env, {
        signal,
        monitorDir: objectsDir,
        maxStagingBytes
      })
    }

    const treeOid = options?.subpath
      ? await resolveGitSubtreeOid(repoGitDir, options.subpath, env, signal)
      : (await runBoundedGit(['--git-dir', repoGitDir, 'rev-parse', 'FETCH_HEAD^{tree}'], env, { signal })).trim()

    // Reject repositories containing filtered (oversized) blobs without downloading them
    const missingOutput = await runBoundedGit(
      ['--git-dir', repoGitDir, 'rev-list', '--objects', '--missing=print', treeOid],
      env,
      { signal }
    )
    if (missingOutput.split('\n').some((line) => line.startsWith('?'))) {
      throw new Error(`Plugin package contains a file exceeding the ${maxBytes}-byte limit`)
    }

    // Verify file count, folded path collisions, and total uncompressed blob bytes before checkout
    const treeListing = await runBoundedGit(['--git-dir', repoGitDir, 'ls-tree', '-r', '-l', '-z', treeOid], env, {
      signal
    })
    const blobPaths: string[] = []
    const gitSymlinkPaths: string[] = []
    let totalBytes = 0
    for (const record of treeListing.split('\0')) {
      if (!record) continue
      const tab = record.indexOf('\t')
      if (tab === -1) continue
      const header = record.slice(0, tab).trim().split(/\s+/)
      const mode = header[0]
      const type = header[1]
      const sizeStr = header[3]
      if (type !== 'blob') continue
      const entryPath = record.slice(tab + 1)
      if (mode === '120000') {
        gitSymlinkPaths.push(entryPath)
      }
      blobPaths.push(entryPath)
      if (blobPaths.length > maxFiles) {
        throw new Error(`Plugin package contains ${blobPaths.length} files, exceeding the ${maxFiles}-file limit`)
      }
      const parsedSize = sizeStr && sizeStr !== '-' ? Number(sizeStr) : 0
      if (Number.isFinite(parsedSize)) {
        totalBytes += parsedSize
        if (totalBytes > maxBytes) {
          throw new Error(`Plugin package size (${totalBytes} bytes) exceeds the ${maxBytes}-byte limit`)
        }
      }
    }
    assertNoFoldedPathCollisions(blobPaths, 'Plugin package')

    // Disable repo .gitattributes conversions (CRLF/filters) so checkout matches preflight blob bytes
    const infoDir = path.join(repoGitDir, 'info')
    await fs.promises.mkdir(infoDir, { recursive: true })
    await fs.promises.writeFile(
      path.join(infoDir, 'attributes'),
      '* -text -eol -ident -filter -working-tree-encoding\n',
      'utf-8'
    )

    await fs.promises.mkdir(cloneDir, { recursive: true })
    await runBoundedGit(
      [
        '--git-dir',
        repoGitDir,
        `--work-tree=${cloneDir}`,
        '-c',
        'core.sparseCheckout=false',
        '-c',
        'core.autocrlf=false',
        '-c',
        'core.eol=lf',
        '-c',
        'core.safecrlf=false',
        '-c',
        'core.symlinks=false',
        'read-tree',
        '-mu',
        treeOid
      ],
      env,
      { signal }
    )

    for (const relPath of gitSymlinkPaths) {
      const full = resolveContainedLexicalPath(cloneDir, relPath)
      if (full) {
        await fs.promises.rm(full, { recursive: true, force: true }).catch(() => {})
      }
    }
    await sanitizeStagedPackageTree(cloneDir)
    try {
      await assertPluginDirectoryWithinLimits(cloneDir, { maxBytes, maxFiles })
    } catch (limitError) {
      await fs.promises.rm(cloneDir, { recursive: true, force: true }).catch(() => {})
      throw limitError
    }

    let commitSha: string | null = null
    try {
      const sha = await runBoundedGit(['--git-dir', repoGitDir, 'rev-parse', 'FETCH_HEAD'], env, { signal })
      commitSha = sha.trim() || null
    } catch {
      commitSha = null
    }
    if (ref && FULL_COMMIT_SHA_RE.test(ref)) {
      if (!commitSha || commitSha.toLowerCase() !== ref.toLowerCase()) {
        throw new Error(`Fetched commit "${commitSha ?? 'unknown'}" does not match pinned SHA "${ref}"`)
      }
    }
    return commitSha
  } finally {
    await fs.promises.rm(repoGitDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function fetchRemoteUrl(
  input: Extract<PluginInstallSourceInput, { kind: 'url' }>,
  stagingDir: string,
  signal?: AbortSignal,
  limits?: PluginFetchLimits
): Promise<FetchedPluginSource> {
  const trimmed = input.target.trim()
  if (!trimmed) {
    throw new Error('Plugin source URL cannot be empty')
  }

  const { maxBytes } = resolveLimits(limits)
  const downloadLimit = Math.min(MAX_DOWNLOAD_BYTES, maxBytes)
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
      maxBytes: downloadLimit,
      signal,
      headers: { 'User-Agent': 'CherryStudio-PluginInstaller' }
    })
    await extractPluginZip(zipPath, unpackDir)
    const packageRoot = await unwrapSingleTopLevelDir(unpackDir)
    await sanitizeStagedPackageTree(packageRoot)
    await assertPluginDirectoryWithinLimits(packageRoot, limits)
    let fallbackName = path.basename(parsed.pathname).replace(/\.zip$/i, '')
    if (parsed.hostname === 'github.com') {
      const segments = parsed.pathname.split('/').filter(Boolean).map(decodeUnreservedPercentEscapes)
      if (segments.length >= 4 && segments[2] === 'archive' && /\.zip$/i.test(parsed.pathname)) {
        const owner = segments[0]
        const repo = segments[1].replace(/\.git$/i, '')
        fallbackName = deriveDeterministicPluginId('github', `${owner}/${repo}`.toLowerCase(), `${owner}-${repo}`)
      } else {
        fallbackName = decodeUnreservedPercentEscapes(fallbackName)
      }
    }
    return {
      sourceKind: 'remote',
      sourceUrl: trimmed,
      commitSha: null,
      packageRoot,
      fallbackName: fallbackName || undefined
    }
  }

  if (github) {
    // Marketplace URLs encode the entire ref in one segment. A commit pin is also unambiguous.
    const { ref, subpath } =
      input.preserveGithubRef || (github.ref && FULL_COMMIT_SHA_RE.test(github.ref))
        ? github
        : await resolveGitHubRefAndPath(github)
    const archiveZipPath = path.join(stagingDir, 'repo.zip')
    const unpackDir = path.join(stagingDir, 'unpacked')
    const zipUrl = ref
      ? `https://codeload.github.com/${github.owner}/${github.repo}/zip/${ref
          .split('/')
          .map(encodeURIComponent)
          .join('/')}`
      : `https://api.github.com/repos/${github.owner}/${github.repo}/zipball`

    let packageRoot: string | null = null
    let commitSha: string | null = null

    try {
      await fetchRemoteFile(zipUrl, archiveZipPath, {
        maxRedirects: 5,
        maxBytes: downloadLimit,
        signal,
        headers: {
          'User-Agent': 'CherryStudio-PluginInstaller',
          Accept: 'application/vnd.github+json'
        }
      })
      await extractPluginZip(archiveZipPath, unpackDir)
      const repoRoot = await unwrapSingleTopLevelDir(unpackDir)
      // GitHub zipball top-level directory is typically `owner-repo-<shortSha>`
      const dirName = path.basename(repoRoot)
      const shaMatch = /-([0-9a-f]{7,40})$/i.exec(dirName)
      if (shaMatch) commitSha = shaMatch[1]

      // When a 40-char commit SHA is pinned, require the unpacked archive root to prove exact match.
      if (ref && FULL_COMMIT_SHA_RE.test(ref)) {
        if (!commitSha || commitSha.toLowerCase() !== ref.toLowerCase()) {
          throw new Error(`Pinned commit SHA ${ref} could not be verified in repository archive`)
        }
      }

      let resolvedTarget = repoRoot
      if (subpath) {
        const sub = await resolveContainedPath(repoRoot, `./${subpath}`)
        if (!sub) {
          throw new Error(`Subpath "${subpath}" was not found inside repository`)
        }
        resolvedTarget = sub
      }
      await sanitizeStagedPackageTree(resolvedTarget)
      packageRoot = resolvedTarget
    } catch (downloadError) {
      logger.warn('Direct repository archive download failed; falling back to shallow git clone', {
        url: github.canonicalUrl,
        error: downloadError instanceof Error ? downloadError.message : String(downloadError)
      })
      await fs.promises.rm(unpackDir, { recursive: true, force: true }).catch(() => {})
      const cloneDir = path.join(stagingDir, 'clone')
      commitSha = await fetchViaGitClone(github.cloneUrl, ref, cloneDir, signal, {
        subpath,
        limits
      })
      packageRoot = cloneDir
    }

    await assertPluginDirectoryWithinLimits(packageRoot, limits)
    return {
      sourceKind: 'remote',
      sourceUrl: github.canonicalUrl,
      commitSha,
      packageRoot,
      fallbackName: subpath ? path.basename(subpath) : github.repo
    }
  }

  // Generic HTTPS repository URL (or explicit URL) via bounded shallow git fetch
  let parsedUrl: URL
  try {
    parsedUrl = new URL(trimmed)
  } catch {
    throw new Error(`Invalid plugin URL: ${trimmed}`)
  }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    throw new Error(`Unsupported plugin URL protocol: ${parsedUrl.protocol}`)
  }
  if (parsedUrl.hostname.toLowerCase() === 'github.com') {
    throw new Error(`Invalid GitHub plugin URL: ${trimmed}`)
  }
  const cloneDir = path.join(stagingDir, 'clone')
  const commitSha = await fetchViaGitClone(trimmed, undefined, cloneDir, signal, { limits })
  await assertPluginDirectoryWithinLimits(cloneDir, limits)
  return {
    sourceKind: 'remote',
    sourceUrl: trimmed,
    commitSha,
    packageRoot: cloneDir,
    fallbackName: path.basename(parsedUrl.pathname).replace(/\.git$/i, '') || undefined
  }
}

async function resolveCanonicalPath(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath)
  const trailing: string[] = []
  let probe = resolved
  while (true) {
    try {
      const realProbe = await fs.promises.realpath(probe)
      return trailing.length > 0 ? path.join(realProbe, ...trailing.reverse()) : realProbe
    } catch (error) {
      const err = error as NodeJS.ErrnoException
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
        throw error
      }
      const parent = path.dirname(probe)
      if (parent === probe) {
        return resolved
      }
      trailing.push(path.basename(probe))
      probe = parent
    }
  }
}

/**
 * Fetch a plugin source (`url`, `local_dir`, or `zip`) into an isolated `stagingDir`
 * and return a symlink-free package root directory ready for parsing and digesting.
 */
export async function fetchPluginSource(
  input: PluginInstallSourceInput,
  stagingDir: string,
  signal?: AbortSignal,
  limits?: PluginFetchLimits
): Promise<FetchedPluginSource> {
  if (input.kind === 'local_dir') {
    const sourceDir = path.resolve(input.target)
    const stat = await fs.promises.stat(sourceDir)
    if (!stat.isDirectory()) {
      throw new Error(`Plugin source path is not a directory: ${sourceDir}`)
    }
    const [realSource, canonicalStaging] = await Promise.all([
      fs.promises.realpath(sourceDir),
      resolveCanonicalPath(stagingDir)
    ])
    if (
      !isOutsidePath(path.relative(realSource, canonicalStaging)) ||
      !isOutsidePath(path.relative(canonicalStaging, realSource))
    ) {
      throw new Error('Plugin source directory cannot overlap with staging directory')
    }

    await fs.promises.mkdir(stagingDir, { recursive: true })
    const realStaging = await fs.promises.realpath(stagingDir)
    if (
      !isOutsidePath(path.relative(realSource, realStaging)) ||
      !isOutsidePath(path.relative(realStaging, realSource))
    ) {
      throw new Error('Plugin source directory cannot overlap with staging directory')
    }

    const { maxBytes, maxFiles } = resolveLimits(limits)
    const stagedPackage = path.join(stagingDir, 'package')
    await copyLocalDirectorySafe(sourceDir, stagedPackage, { files: 0, bytes: 0, maxBytes, maxFiles })
    await assertPluginDirectoryWithinLimits(stagedPackage, limits)
    return {
      sourceKind: 'local',
      sourceUrl: sourceDir,
      commitSha: null,
      packageRoot: stagedPackage,
      fallbackName: path.basename(sourceDir)
    }
  }

  await fs.promises.mkdir(stagingDir, { recursive: true })

  if (input.kind === 'zip') {
    const zipPath = path.resolve(input.target)
    const unpackDir = path.join(stagingDir, 'unpacked')
    await extractPluginZip(zipPath, unpackDir)
    const packageRoot = await unwrapSingleTopLevelDir(unpackDir)
    await sanitizeStagedPackageTree(packageRoot)
    await assertPluginDirectoryWithinLimits(packageRoot, limits)
    return {
      sourceKind: 'archive',
      sourceUrl: zipPath,
      commitSha: null,
      packageRoot,
      fallbackName: path.basename(zipPath, path.extname(zipPath))
    }
  }

  return fetchRemoteUrl(input, stagingDir, signal, limits)
}

/**
 * Stage a renderer-uploaded archive buffer (`.zip`, `.dxt`, `.mcpb`) into `stagingDir`
 * with filename, payload size, zip-slip, folded-collision, and tree-limit checks.
 */
export async function fetchPluginArchiveBuffer(
  buffer: ArrayBuffer | NodeJS.ArrayBufferView,
  fileName: string,
  stagingDir: string,
  limits?: PluginFetchLimits
): Promise<FetchedPluginSource> {
  const fileData = validateArchiveUploadPayload(buffer, fileName, ['zip', 'dxt', 'mcpb'])
  await fs.promises.mkdir(stagingDir, { recursive: true })
  const safeName = path.basename(fileName)
  const tempArchivePath = path.join(stagingDir, safeName)
  await fs.promises.writeFile(tempArchivePath, fileData)
  try {
    const unpackDir = path.join(stagingDir, 'unpacked')
    await extractPluginZip(tempArchivePath, unpackDir)
    const packageRoot = await unwrapSingleTopLevelDir(unpackDir)
    await sanitizeStagedPackageTree(packageRoot)
    await assertPluginDirectoryWithinLimits(packageRoot, limits)
    return {
      sourceKind: 'archive',
      sourceUrl: safeName,
      commitSha: null,
      packageRoot,
      fallbackName: path.basename(safeName, path.extname(safeName)) || undefined
    }
  } finally {
    await fs.promises.rm(tempArchivePath, { force: true }).catch(() => {})
  }
}
