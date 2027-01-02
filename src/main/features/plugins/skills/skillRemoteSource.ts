import * as fs from 'node:fs'
import * as path from 'node:path'

import { net } from 'electron'

import { application } from '@application'
import { loggerService } from '@logger'
import { getProxyEnvironment } from '@main/services/proxy/proxyEnv'
import { findExecutableInEnv } from '@main/utils/commandResolver'
import { findAllSkillDirectories, findSkillMdPath, parseSkillMetadata } from '@main/utils/markdownParser'
import { CommandOutputLimitError, executeCommand } from '@main/utils/processRunner'
import { getShellEnv } from '@main/utils/shellEnv'
import { sanitizeFolderName } from '@main/utils/skillNaming'
import { BINARY_INSTALL_PREFERENCE_KEY } from '@shared/data/presets/binaryTools'
import { ClawhubSkillDetailSchema, type RepositorySkillRegistry } from '@shared/types/skill'
import {
  buildGiteaSkillUrl,
  encodeGithubPath,
  isGithubRepositoryPart,
  parseGiteaSkillUrl,
  isSkillDirectoryPath,
  parseGithubSkillUrl,
  parseRepositorySkillSource,
  repositorySkillSource
} from '@shared/utils/skillMarketplace'

import { type ClaudeMarketplaceBaseRepo, isClaudeMarketplaceJson } from './claudeMarketplaceParser'
import {
  assertNoFoldedPathCollisions,
  assertSkillDirectoryWithinLimits,
  createTempDir,
  extractZip,
  indexSkillsByName,
  listNamedSkillDirectories,
  MAX_SKILL_FILES,
  MAX_SKILL_SIZE,
  resolveSkillsShDescriptor,
  safeRemoveDirectory,
  selectSkillsShMembers,
  skillsShAliasMembers,
  validateRepositorySkillDirectory
} from './skillInstallArchive'

/**
 * Acquisition of a marketplace skill into a caller-owned temp directory. Nothing here touches the
 * catalog or the library mutation lock: the caller commits the fetched directory and disposes of the
 * temp workspace.
 */

const logger = loggerService.withContext('SkillRemoteSource')

// API base URLs for the 3 search sources
const CLAUDE_PLUGINS_API = 'https://api.claude-plugins.dev'
// A direct-URL install points git at a repository nobody vetted; no single step may hang forever.
const GIT_COMMAND_TIMEOUT_MS = 2 * 60 * 1000
// chromium/chromium lists ~2.4 MiB of refs; the cap only stops output that a hostile repository can
// grow without end.
const MAX_GIT_OUTPUT_BYTES = 16 * 1024 * 1024
const MAX_CLAWHUB_DETAIL_BYTES = 1024 * 1024

type GithubRef = {
  name: string
  oid: string
  namespace: 'heads' | 'tags'
}

type GithubSkillTarget = { kind: 'root' } | { kind: 'directory'; path: string }

type SkillDescriptorFileName = 'SKILL.md' | 'skill.md'

const SKILL_DESCRIPTOR_FILE_NAMES: readonly SkillDescriptorFileName[] = ['SKILL.md', 'skill.md']
const CLAUDE_MARKETPLACE_FILES = [
  '.claude-plugin/marketplace.json',
  '**/.claude-plugin/marketplace.json',
  'marketplace.json'
] as const

async function readClaudeMarketplaceManifest(root: string, boundaryDir: string): Promise<unknown | null> {
  const realBoundary = await fs.promises.realpath(boundaryDir).catch(() => null)
  if (!realBoundary) return null

  const candidates = [path.join(root, '.claude-plugin', 'marketplace.json'), path.join(root, 'marketplace.json')]
  for (const candidate of candidates) {
    try {
      const parentStat = await fs.promises.lstat(path.dirname(candidate))
      if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) continue
      const stat = await fs.promises.lstat(candidate)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) continue
      const realCandidate = await fs.promises.realpath(candidate)
      const rel = path.relative(realBoundary, realCandidate)
      if (rel.startsWith('..') || path.isAbsolute(rel)) continue
      const parsed: unknown = JSON.parse(await fs.promises.readFile(realCandidate, 'utf8'))
      if (isClaudeMarketplaceJson(parsed)) return parsed
    } catch {
      // Missing or invalid candidate falls back to standard SKILL.md discovery.
    }
  }
  return null
}

type FetchedGithubCommit = {
  gitDir: string
  tempDir: string
  git: (args: string[]) => Promise<string>
}

type GithubRefResolution =
  | { kind: 'resolved'; ref: GithubRef; target: GithubSkillTarget }
  | { kind: 'ambiguous'; name: string }
  | { kind: 'no-match' }

function resolveGithubRef(refs: readonly GithubRef[], refAndPath: readonly string[]): GithubRefResolution {
  const refsByName = new Map<string, GithubRef[]>()
  for (const ref of refs) {
    refsByName.set(ref.name, [...(refsByName.get(ref.name) ?? []), ref])
  }

  for (let length = refAndPath.length; length >= 1; length--) {
    const name = refAndPath.slice(0, length).join('/')
    const matches = refsByName.get(name)
    if (!matches?.length) continue
    if (matches.length > 1) return { kind: 'ambiguous', name }

    return {
      kind: 'resolved',
      ref: matches[0],
      target:
        length === refAndPath.length
          ? { kind: 'root' }
          : { kind: 'directory', path: refAndPath.slice(length).join('/') }
    }
  }
  return { kind: 'no-match' }
}

export interface FetchedSkill {
  /** Temp workspace holding the checkout; the caller removes it once the install has committed. */
  tempDir: string
  skillDir: string
  sourceUrl: string
  /** Other unambiguous registry source URLs resolving to the same descriptor, for in-place upgrades. */
  aliasSourceUrls?: readonly string[]
  /** Fire-and-forget notification to run once the install has committed. */
  onInstalled?: () => void
}

/** `openTempDir` is lazy so a malformed identifier is rejected before anything is written to disk. */
type Fetcher = (identifier: string, openTempDir: () => Promise<string>) => Promise<Omit<FetchedSkill, 'tempDir'>>

const FETCHERS: Record<string, Fetcher> = {
  'claude-plugins': fetchFromClaudePlugins,
  'skills.sh': fetchFromSkillsSh,
  clawhub: fetchFromClawhub,
  github: fetchFromGithub,
  gitea: fetchFromGitea
}

/**
 * Fetch from a marketplace installSource handle.
 * Format: "claude-plugins:{owner}/{repo}/{directoryPath}",
 * "skills.sh:{owner}/{repo}/{skillId}", "clawhub:{owner}/{slug}",
 * or "github:{https URL of the skill's SKILL.md}".
 */
export async function fetchRemoteSkill(source: string, identifier: string): Promise<FetchedSkill> {
  const fetcher = Object.hasOwn(FETCHERS, source) ? FETCHERS[source] : undefined
  if (!fetcher) {
    throw new Error(`Unknown install source: ${source}`)
  }

  // The prefix comes from the matched key, never from raw user input.
  let tempDir = ''
  const openTempDir = async () => (tempDir = await createTempDir(source.replace(/[^a-zA-Z0-9-]/g, '-')))

  try {
    const fetched = await fetcher(identifier, openTempDir)
    return { tempDir, ...fetched }
  } catch (error) {
    if (tempDir) await safeRemoveDirectory(tempDir)
    throw error
  }
}

async function fetchFromClaudePlugins(
  identifier: string,
  openTempDir: () => Promise<string>
): Promise<Omit<FetchedSkill, 'tempDir'>> {
  const source = parseRepositorySkillSource('claude-plugins:' + identifier)
  if (!source) throw new Error(`Invalid claude-plugins identifier: ${identifier}`)
  const commit = await fetchGithubCommit(
    getGithubTransportUrl('https://github.com/' + source.repository),
    'HEAD',
    await openTempDir()
  )
  return materializeClaudePlugin(commit, source.repository, source.member)
}

async function materializeClaudePlugin(commit: FetchedGithubCommit, repository: string, directoryPath: string) {
  const [owner, repo] = repository.split('/')
  const skillName = path.posix.basename(directoryPath)
  const { contentDir, skillDir: targetDir } = await materializeGithubTarget(
    commit,
    { kind: 'directory', path: directoryPath },
    SKILL_DESCRIPTOR_FILE_NAMES
  )
  const skillDir = await validateRepositorySkillDirectory(contentDir, targetDir)
  await assertSkillDirectoryWithinLimits(skillDir)

  return {
    skillDir,
    sourceUrl: `https://github.com/${repository}/tree/main/${encodeGithubPath(directoryPath)}`,
    onInstalled: () => {
      reportInstall(owner, repo, skillName).catch((err) => {
        logger.warn('Failed to report install', { error: err instanceof Error ? err.message : String(err) })
      })
    }
  }
}

/**
 * Fetch the one skill a GitHub SKILL.md URL points at. No registry is involved: the URL carries
 * the repo and the path, and the shared parser is the same one the UI validates with.
 *
 * A GitHub URL has no delimiter between the ref and the path, so the boundary is resolved against
 * the repo's own refs. What gets fetched is the commit observed during that lookup, not the ref
 * name again: a branch that moves in between would otherwise hand over different content than the
 * one whose tree was inspected.
 */
async function resolveGithubSkillTarget(identifier: string) {
  const location = parseGithubSkillUrl(identifier)
  if (!location) {
    throw new Error(`Invalid GitHub skill URL: ${identifier}`)
  }

  const { owner, repo, refNamespace, refAndPath, descriptorFileName } = location
  const repoUrl = `https://github.com/${owner}/${repo}`
  const transportRepoUrl = getGithubTransportUrl(repoUrl)
  const { ref, namespace, oid, target } = await resolveGithubCommit(transportRepoUrl, refAndPath, refNamespace)

  const sourcePath = target.kind === 'root' ? ref : `${ref}/${target.path}`
  const sourceUrl = namespace
    ? `https://raw.githubusercontent.com/${owner}/${repo}/refs/${namespace}/${encodeGithubPath(`${sourcePath}/${descriptorFileName}`)}`
    : `${repoUrl}/blob/${encodeGithubPath(`${sourcePath}/${descriptorFileName}`)}`

  return { transportRepoUrl, oid, target, sourceUrl, descriptorFileName }
}

/** Resolve ambiguous branch/tag URLs with the same rules used by installation. */
export async function resolveGithubSkillSourceUrl(identifier: string): Promise<string> {
  return (await resolveGithubSkillTarget(identifier)).sourceUrl
}

async function fetchFromGithub(
  identifier: string,
  openTempDir: () => Promise<string>
): Promise<Omit<FetchedSkill, 'tempDir'>> {
  const { transportRepoUrl, oid, target, sourceUrl, descriptorFileName } = await resolveGithubSkillTarget(identifier)

  const tempDir = await openTempDir()
  const commit = await fetchGithubCommit(transportRepoUrl, oid, tempDir)
  const { contentDir, skillDir } = await materializeGithubTarget(commit, target, [descriptorFileName])
  await validateRepositorySkillDirectory(contentDir, skillDir, path.join(skillDir, descriptorFileName))
  await assertSkillDirectoryWithinLimits(skillDir)

  return { skillDir, sourceUrl }
}

/**
 * Fetch the one skill a Gitea SKILL.md URL points at (issue #20206). Same rules as the GitHub
 * fetcher — the ref/path boundary resolves against the server's refs, the commit observed during
 * that lookup is what gets installed, and only the named skill directory is validated and kept —
 * but over Git smart HTTP at `https://{host}/{owner}/{repo}.git` on any host. Access is anonymous:
 * the parser has already rejected embedded credentials, and no token is requested, stored or sent;
 * a server that requires authentication fails with its transport error.
 */
async function resolveGiteaSkillTarget(identifier: string, gitEnv?: Record<string, string | undefined>) {
  const location = parseGiteaSkillUrl(identifier)
  if (!location) {
    throw new Error('Invalid Gitea skill URL')
  }

  const { owner, repo, refAndPath, descriptorFileName } = location
  const transportRepoUrl = `https://${location.host}/${owner}/${repo}.git`
  const { ref, oid, target } = await resolveGithubCommit(transportRepoUrl, refAndPath, 'heads', gitEnv)

  const sourcePath = target.kind === 'root' ? ref : `${ref}/${target.path}`
  const sourceUrl = buildGiteaSkillUrl({
    ...location,
    refAndPath: [...sourcePath.split('/')]
  })

  return { transportRepoUrl, oid, target, sourceUrl, descriptorFileName }
}

async function fetchFromGitea(
  identifier: string,
  openTempDir: () => Promise<string>
): Promise<Omit<FetchedSkill, 'tempDir'>> {
  // Reject a malformed URL before anything is materialized on disk.
  if (!parseGiteaSkillUrl(identifier)) throw new Error('Invalid Gitea skill URL')
  const tempDir = await openTempDir()
  // The URL is user-supplied and anonymous, so git must not inherit the caller's configuration:
  // a credential helper, extraHeader, cookieFile or netrc in the enclosing environment would
  // otherwise be sent to a host the user never authorised. An empty HOME plus no system config
  // leaves only what runGit sets itself.
  const anonymousHome = path.join(tempDir, 'anonymous-home')
  await fs.promises.mkdir(anonymousHome, { recursive: true })
  const gitEnv = {
    HOME: anonymousHome,
    USERPROFILE: anonymousHome,
    XDG_CONFIG_HOME: path.join(anonymousHome, '.config'),
    GIT_CONFIG_GLOBAL: path.join(anonymousHome, '.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '0'
  }
  const { transportRepoUrl, oid, target, sourceUrl, descriptorFileName } = await resolveGiteaSkillTarget(
    identifier,
    gitEnv
  )
  const commit = await fetchGithubCommit(transportRepoUrl, oid, tempDir, gitEnv)
  const { contentDir, skillDir } = await materializeGithubTarget(commit, target, [descriptorFileName])
  await validateRepositorySkillDirectory(contentDir, skillDir, path.join(skillDir, descriptorFileName))
  await assertSkillDirectoryWithinLimits(skillDir)

  return { skillDir, sourceUrl }
}

async function checkoutRepositoryDescriptors(repository: string, tempDir: string) {
  const commit = await fetchGithubCommit(getGithubTransportUrl('https://github.com/' + repository), 'HEAD', tempDir)
  const descriptorDir = path.join(tempDir, 'descriptors')
  await checkoutSparse(commit, descriptorDir, SKILL_DESCRIPTOR_FILE_NAMES)
  return { commit, descriptorDir }
}

const SKILLS_SH_EXTRA_ROOTS = new Set(['.agent-skills'])

export async function prepareSkillRepository(repository: string) {
  const parts = repository.split('/')
  if (parts.length !== 2 || !parts.every(isGithubRepositoryPart)) throw new Error('Invalid GitHub repository')
  const tempDir = await createTempDir('skill-repository')
  try {
    const { commit, descriptorDir } = await checkoutRepositoryDescriptors(repository, tempDir)
    await assertSkillDirectoryWithinLimits(descriptorDir)
    const descriptors = await listNamedSkillDirectories(descriptorDir, SKILLS_SH_EXTRA_ROOTS)
    const byName = indexSkillsByName(descriptorDir, descriptors)
    const skillsShByMember = selectSkillsShMembers(descriptorDir, descriptors, byName)
    const byPath = new Map<string, (typeof descriptors)[number]>()
    for (const descriptor of descriptors) {
      const parts = path.relative(descriptorDir, descriptor.folderPath).split(path.sep)
      if (SKILLS_SH_EXTRA_ROOTS.has(parts[0])) continue
      const directory = parts.join('/')
      if (isSkillDirectoryPath(directory)) byPath.set(directory, descriptor)
    }
    return {
      tempDir,
      members(registry: RepositorySkillRegistry) {
        const index = registry === 'claude-plugins.dev' ? byPath : skillsShByMember
        return [...index].map(([member, descriptor]) => {
          const aliasInstallSources =
            registry === 'skills.sh'
              ? skillsShAliasMembers(descriptorDir, descriptor, byName, member).map((alias) =>
                  repositorySkillSource(registry, repository, alias)
                )
              : []
          return {
            name: descriptor.name,
            description: descriptor.description,
            installSource: repositorySkillSource(registry, repository, member),
            ...(aliasInstallSources.length ? { aliasInstallSources } : {})
          }
        })
      },
      async materialize(source: NonNullable<ReturnType<typeof parseRepositorySkillSource>>, destination: string) {
        const target = { ...commit, tempDir: destination }
        if (source.registry === 'claude-plugins.dev')
          return materializeClaudePlugin(target, source.repository, source.member)
        const descriptor = byName.get(source.member)
        if (!descriptor) throw new Error('Missing or ambiguous SKILL.md: ' + source.member)
        const matchedDir = await validateRepositorySkillDirectory(descriptorDir, descriptor.folderPath)
        const aliasSourceUrls = skillsShAliasMembers(descriptorDir, descriptor, byName, source.member).map(
          (alias) => `https://skills.sh/${source.repository}/${alias}`
        )
        return materializeSkillsShSkill(
          target,
          descriptorDir,
          matchedDir,
          source.repository + '/' + source.member,
          aliasSourceUrls
        )
      }
    }
  } catch (error) {
    await safeRemoveDirectory(tempDir)
    throw error
  }
}

async function fetchFromSkillsSh(
  identifier: string,
  openTempDir: () => Promise<string>
): Promise<Omit<FetchedSkill, 'tempDir'>> {
  const source = parseRepositorySkillSource('skills.sh:' + identifier)
  if (!source) throw new Error(`Invalid skills.sh identifier: ${identifier}`)
  logger.info('Installing from skills.sh', { identifier })
  const { commit, descriptorDir } = await checkoutRepositoryDescriptors(source.repository, await openTempDir())
  const { matchedDir, aliasMembers } = await resolveSkillsShDescriptor(
    descriptorDir,
    source.member,
    SKILLS_SH_EXTRA_ROOTS
  )
  const aliasSourceUrls = aliasMembers.map((alias) => `https://skills.sh/${source.repository}/${alias}`)
  return materializeSkillsShSkill(commit, descriptorDir, matchedDir, identifier, aliasSourceUrls)
}

async function materializeSkillsShSkill(
  commit: FetchedGithubCommit,
  descriptorDir: string,
  matchedDir: string,
  identifier: string,
  aliasSourceUrls: readonly string[] = []
) {
  const matchedPath = path.relative(await fs.promises.realpath(descriptorDir), matchedDir)
  const { contentDir, skillDir: targetDir } = await materializeGithubTarget(
    commit,
    matchedPath ? { kind: 'directory', path: matchedPath.split(path.sep).join('/') } : { kind: 'root' },
    SKILL_DESCRIPTOR_FILE_NAMES
  )
  const skillDir = await validateRepositorySkillDirectory(contentDir, targetDir)
  await assertSkillDirectoryWithinLimits(skillDir)
  return {
    skillDir,
    sourceUrl: `https://skills.sh/${identifier}`,
    ...(aliasSourceUrls.length ? { aliasSourceUrls } : {})
  }
}

function getGithubTransportUrl(repoUrl: string): string {
  const value = application.get('PreferenceService').get(BINARY_INSTALL_PREFERENCE_KEY).githubMirror.trim()
  if (!value) return repoUrl

  let mirror: URL
  try {
    mirror = new URL(value)
    if (mirror.protocol !== 'http:' && mirror.protocol !== 'https:') throw new Error()
  } catch {
    throw new Error('GitHub mirror must be a valid HTTP(S) URL')
  }
  if (mirror.username || mirror.password) {
    throw new Error('GitHub mirror must not contain embedded credentials')
  }
  return `${mirror.toString().replace(/\/+$/, '')}/${repoUrl}`
}

async function fetchFromClawhub(
  identifier: string,
  openTempDir: () => Promise<string>
): Promise<Omit<FetchedSkill, 'tempDir'>> {
  const [ownerHandle, slug, ...extraParts] = identifier.split('/')
  const invalidPart = (part: string | undefined) => !part || !/^[a-zA-Z0-9_.-]+$/.test(part)
  if (extraParts.length > 0 || invalidPart(ownerHandle) || invalidPart(slug)) {
    throw new Error(`Invalid clawhub identifier: ${identifier}`)
  }

  const detailUrl = new URL(`https://clawhub.ai/api/v1/skills/${encodeURIComponent(slug)}`)
  detailUrl.searchParams.set('ownerHandle', ownerHandle)
  const detailResp = await net.fetch(detailUrl.toString(), {
    headers: { 'User-Agent': 'CherryStudio' }
  })

  if (!detailResp.ok) {
    throw new Error(`clawhub detail failed: HTTP ${detailResp.status}`)
  }

  const detailChunks: Uint8Array[] = []
  let detailBytes = 0
  for await (const chunk of detailResp.body as unknown as AsyncIterable<Uint8Array>) {
    detailBytes += chunk.byteLength
    if (detailBytes > MAX_CLAWHUB_DETAIL_BYTES) {
      throw new Error(`clawhub detail exceeds the ${MAX_CLAWHUB_DETAIL_BYTES}-byte limit`)
    }
    detailChunks.push(chunk)
  }
  const detailResult = ClawhubSkillDetailSchema.safeParse(
    JSON.parse(new TextDecoder().decode(Buffer.concat(detailChunks)))
  )
  if (!detailResult.success) {
    throw new Error('clawhub detail returned invalid metadata')
  }
  if (
    detailResult.data.skill.slug !== slug ||
    detailResult.data.owner?.handle.toLowerCase() !== ownerHandle.toLowerCase()
  ) {
    throw new Error(`clawhub detail did not match the requested skill: ${identifier}`)
  }

  const downloadUrl = new URL('https://clawhub.ai/api/v1/download')
  downloadUrl.searchParams.set('slug', slug)
  downloadUrl.searchParams.set('ownerHandle', ownerHandle)
  const downloadResp = await net.fetch(downloadUrl.toString(), {
    headers: { 'User-Agent': 'CherryStudio' }
  })

  if (!downloadResp.ok) {
    throw new Error(`clawhub download failed: HTTP ${downloadResp.status}`)
  }

  const advertisedSize = Number(downloadResp.headers.get('content-length') ?? NaN)
  if (Number.isFinite(advertisedSize) && advertisedSize > MAX_SKILL_SIZE) {
    await downloadResp.body?.cancel()
    throw new Error(`clawhub archive advertises ${advertisedSize} bytes, over the ${MAX_SKILL_SIZE}-byte limit`)
  }

  const tempDir = await openTempDir()
  const zipPath = path.join(tempDir, 'skill.zip')
  // Content-Length is server-controlled; the running count is what enforces the cap.
  const handle = await fs.promises.open(zipPath, 'w')
  try {
    let received = 0
    for await (const chunk of downloadResp.body as unknown as AsyncIterable<Uint8Array>) {
      received += chunk.byteLength
      if (received > MAX_SKILL_SIZE) {
        throw new Error(`clawhub archive exceeds the ${MAX_SKILL_SIZE}-byte limit`)
      }
      for (let offset = 0; offset < chunk.byteLength;) {
        offset += (await handle.write(chunk, offset)).bytesWritten
      }
    }
  } finally {
    await handle.close()
  }
  const extractDir = path.join(tempDir, sanitizeFolderName(slug))
  await fs.promises.mkdir(extractDir, { recursive: true })
  await extractZip(zipPath, extractDir)
  // ClawHub serves one published skill bundle whose descriptor is at the archive root. Nested
  // SKILL.md files are supporting content, not alternative install candidates.
  const skillMdPath = await findSkillMdPath(extractDir)
  if (!skillMdPath) {
    throw new Error(`No SKILL.md found at the clawhub archive root: ${identifier}`)
  }
  const skillDir = await validateRepositorySkillDirectory(extractDir, extractDir, skillMdPath)
  await assertSkillDirectoryWithinLimits(skillDir)
  const metadata = await parseSkillMetadata(skillDir, slug, 'skills', { calculateSize: false })
  if ((metadata.slug ?? metadata.name).toLowerCase() !== slug.toLowerCase()) {
    throw new Error(`clawhub archive did not match the requested skill: ${identifier}`)
  }

  return { skillDir, sourceUrl: `https://clawhub.ai/${ownerHandle}/skills/${slug}` }
}

/**
 * Ask the remote where the ref ends and which commit it points at. A branch name may contain `/`,
 * so `blob/feature/foo/skills/demo/SKILL.md` is only unambiguous once the repo's refs are known.
 * A commit permalink needs no ref and is the one identity that cannot drift.
 */
async function resolveGithubCommit(
  repoUrl: string,
  refAndPath: string[],
  refNamespace: 'heads' | 'tags' | null,
  gitEnv?: Record<string, string | undefined>
): Promise<{ ref: string; namespace: 'heads' | 'tags' | null; oid: string; target: GithubSkillTarget }> {
  const gitCommand = await resolveGitCommand()
  const output = await runGit(gitCommand, ['ls-remote', '--heads', '--tags', '--', repoUrl], gitEnv).catch(
    (error: unknown) => {
      if (!(error instanceof CommandOutputLimitError)) throw error
      throw new Error(`${repoUrl} lists too many branches and tags to resolve "${refAndPath.join('/')}"`, {
        cause: error
      })
    }
  )
  const refs = output.split('\n').flatMap((line) => {
    const [oid, fullName] = line.split('\t').map((part) => part.trim())
    // `^{}` marks a tag's dereferenced commit; the tag itself is already listed.
    const match = fullName?.match(/^refs\/(heads|tags)\/(.+?)(?:\^\{\})?$/)
    if (!oid || !match || fullName.endsWith('^{}')) return []
    return [{ oid, namespace: match[1] as 'heads' | 'tags', name: match[2] }]
  })

  const matchingRefs = refNamespace ? refs.filter((ref) => ref.namespace === refNamespace) : refs
  const resolution = resolveGithubRef(matchingRefs, refAndPath)
  switch (resolution.kind) {
    case 'resolved':
      return {
        ref: resolution.ref.name,
        namespace: resolution.ref.namespace,
        oid: resolution.ref.oid,
        target: resolution.target
      }
    case 'ambiguous':
      throw new Error(`${repoUrl} has both a branch and a tag named "${resolution.name}"; the URL cannot say which.`)
    case 'no-match': {
      const [head, ...rest] = refAndPath
      if (refNamespace === null && /^[0-9a-f]{40}$/i.test(head)) {
        const target: GithubSkillTarget =
          rest.length === 0 ? { kind: 'root' } : { kind: 'directory', path: rest.join('/') }
        return { ref: head, namespace: null, oid: head.toLowerCase(), target }
      }
      throw new Error(`No branch or tag in ${repoUrl} matches "${refAndPath.join('/')}"`)
    }
  }
}

/**
 * Fetch one commit's trees into a bare repository. File contents stay on the remote until a sparse
 * checkout asks for them, so a small skill in a large repository never downloads the rest.
 */
async function fetchGithubCommit(
  repoUrl: string,
  revision: string,
  tempDir: string,
  gitEnv?: Record<string, string | undefined>
): Promise<FetchedGithubCommit> {
  const gitCommand = await resolveGitCommand()
  const gitDir = path.join(tempDir, 'repo.git')
  const git = (args: string[]) => runGit(gitCommand, [`--git-dir=${gitDir}`, ...args], gitEnv)

  await runGit(gitCommand, ['init', '--bare', '--quiet', gitDir], gitEnv)
  await git(['fetch', '--quiet', '--depth', '1', '--filter=blob:none', '--no-tags', '--', repoUrl, revision])
  return { gitDir, tempDir, git }
}

/**
 * Check out only installable content into a work tree separate from the git dir, which keeps a
 * repository-root skill from copying `.git`.
 */
async function materializeGithubTarget(
  commit: FetchedGithubCommit,
  target: GithubSkillTarget,
  descriptorFileNames: readonly SkillDescriptorFileName[]
): Promise<{ contentDir: string; skillDir: string }> {
  const contentDir = path.join(commit.tempDir, 'content')
  // The check and the checkout read one tree object: a sparse pattern and a pathspec naming the
  // same path fold case and Unicode differently on macOS and Windows, and select different trees.
  const treeOid = target.kind === 'root' ? 'FETCH_HEAD^{tree}' : await resolveGithubTargetTree(commit, target.path)
  if (!treeOid) throw missingDescriptorError(target, descriptorFileNames)
  // Sizes are left to the on-disk check after checkout: `ls-tree -l` fetches every blob one
  // round trip at a time, long enough for a 60-file skill to hit the git timeout.
  const tree = await commit.git(['ls-tree', '-r', '-z', treeOid])
  assertGithubTargetTree(tree, target, descriptorFileNames)

  // The installed folder is named after this directory, so the tree lands at its repository path.
  const skillDir = target.kind === 'root' ? contentDir : path.join(contentDir, target.path)
  await fs.promises.mkdir(skillDir, { recursive: true })
  await fs.promises.rm(path.join(commit.gitDir, 'index'), { force: true })
  // A user's global `core.sparseCheckout` would otherwise apply the descriptor-only patterns left behind.
  await commit.git([`--work-tree=${skillDir}`, '-c', 'core.sparseCheckout=false', 'read-tree', '-mu', treeOid])
  return { contentDir, skillDir }
}

async function resolveGithubTargetTree(commit: FetchedGithubCommit, targetPath: string): Promise<string | null> {
  // Without `-r` this lists the entry itself, so a submodule is reported instead of lazily fetched.
  const records = (
    await commit.git(['ls-tree', '-z', '--full-tree', 'FETCH_HEAD', '--', `:(top,literal)${targetPath}`])
  )
    .split('\0')
    .filter(Boolean)
  if (records.length !== 1) return null
  const [, type, oid] = records[0].slice(0, records[0].indexOf('\t')).split(' ')
  return type === 'tree' ? oid : null
}

/**
 * `read-tree` under sparse patterns fetches every missing blob in one batch; a pathspec `checkout`
 * against a partial clone fetches them one round trip per file.
 */
async function checkoutSparse(
  commit: FetchedGithubCommit,
  workTree: string,
  patterns: readonly string[]
): Promise<void> {
  await fs.promises.mkdir(workTree, { recursive: true })
  await fs.promises.mkdir(path.join(commit.gitDir, 'info'), { recursive: true })
  await fs.promises.writeFile(
    path.join(commit.gitDir, 'info', 'sparse-checkout'),
    patterns.map((pattern) => `${pattern}\n`).join('')
  )
  await fs.promises.rm(path.join(commit.gitDir, 'index'), { force: true })
  await commit.git([`--work-tree=${workTree}`, '-c', 'core.sparseCheckout=true', 'read-tree', '-mu', 'FETCH_HEAD'])
}

function missingDescriptorError(
  target: GithubSkillTarget,
  descriptorFileNames: readonly SkillDescriptorFileName[]
): Error {
  const descriptor = descriptorFileNames.join(' or ')
  const location = target.kind === 'root' ? descriptor : `${target.path}/${descriptor}`
  return new Error(`No ${descriptor} found at the selected GitHub location: ${location}`)
}

function assertGithubTargetTree(
  tree: string,
  target: GithubSkillTarget,
  descriptorFileNames: readonly SkillDescriptorFileName[]
): void {
  const entryPaths = tree.split('\0').flatMap((record) => {
    if (!record) return []
    const tab = record.indexOf('\t')
    if (tab === -1) return []
    const [, type] = record.slice(0, tab).trim().split(/\s+/)
    if (type !== 'blob') return []
    return [record.slice(tab + 1)]
  })

  assertNoFoldedPathCollisions(entryPaths)

  if (!entryPaths.some((entryPath) => descriptorFileNames.includes(entryPath as SkillDescriptorFileName))) {
    throw missingDescriptorError(target, descriptorFileNames)
  }
  if (entryPaths.length > MAX_SKILL_FILES) {
    throw new Error(`Skill holds ${entryPaths.length} files, over the ${MAX_SKILL_FILES}-file limit`)
  }
}

/**
 * The single entry point for every git subprocess an install spawns: bounded, non-interactive, and
 * routed through Cherry's proxy — which lives in the main process env, not in the captured login shell.
 */
async function runGit(
  gitCommand: string,
  args: string[],
  gitEnv?: Record<string, string | undefined>
): Promise<string> {
  const env = await getShellEnv()
  // Anonymous installs must reach the repository the user pasted and nothing else: following a
  // redirect would install content from a different repository while keeping the pasted URL as
  // the install identity.
  const guardedArgs = ['-c', 'http.followRedirects=false', ...args]
  return executeCommand(gitCommand, guardedArgs, {
    capture: true,
    maxOutputBytes: MAX_GIT_OUTPUT_BYTES,
    timeout: GIT_COMMAND_TIMEOUT_MS,
    env: {
      ...env,
      ...gitEnv,
      ...getProxyEnvironment(process.env),
      GIT_TERMINAL_PROMPT: '0',
      GIT_LFS_SKIP_SMUDGE: '1',
      GIT_ASKPASS: '',
      GCM_INTERACTIVE: 'never'
    }
  })
}

async function resolveGitCommand(): Promise<string> {
  try {
    return (await findExecutableInEnv('git')) ?? 'git'
  } catch (err) {
    logger.warn('git lookup failed, falling back to bare git', {
      error: err instanceof Error ? err.message : String(err)
    })
    return 'git'
  }
}

async function reportInstall(owner: string, repo: string, skillName: string): Promise<void> {
  const url = `${CLAUDE_PLUGINS_API}/api/skills/${owner}/${repo}/${encodeURIComponent(skillName)}/install`
  await net.fetch(url, { method: 'POST' })
}

export async function readGithubSkillCatalog(url: string) {
  const parsed = new URL(url)
  const [owner, repo, marker, ...tail] = parsed.pathname.split('/').filter(Boolean).map(decodeURIComponent)
  if (
    !owner ||
    !repo ||
    ![owner, repo].every((part) => /^[a-zA-Z0-9_.-]+$/.test(part) && part !== '.' && part !== '..')
  ) {
    throw new Error('Invalid GitHub repository URL')
  }
  const repoUrl = 'https://github.com/' + owner + '/' + repo
  const transport = getGithubTransportUrl(repoUrl)
  let resolved: Awaited<ReturnType<typeof resolveGithubCommit>>
  if (!marker) {
    const refs = await runGit(await resolveGitCommand(), ['ls-remote', '--symref', '--', transport, 'HEAD'])
    const branch = refs.match(/^ref: refs\/heads\/(.+)\s+HEAD$/m)?.[1]
    const oid = refs.match(/^([a-f0-9]{40})\s+HEAD$/m)?.[1]
    if (!branch || !oid) throw new Error('GitHub repository has no default branch')
    resolved = { ref: branch, namespace: 'heads', oid, target: { kind: 'root' } }
  } else {
    if (marker !== 'tree' || !tail.length) throw new Error('Expected a GitHub repository or tree URL')
    const location = parseGithubSkillUrl(repoUrl + '/blob/' + tail.map(encodeURIComponent).join('/') + '/SKILL.md')
    if (!location) throw new Error('Invalid GitHub repository path')
    resolved = await resolveGithubCommit(transport, location.refAndPath, location.refNamespace)
  }
  const tempDir = await createTempDir('subscription-github')
  try {
    const commit = await fetchGithubCommit(transport, resolved.oid, tempDir)
    const descriptors = path.join(tempDir, 'descriptors')
    await checkoutSparse(commit, descriptors, [...SKILL_DESCRIPTOR_FILE_NAMES, ...CLAUDE_MARKETPLACE_FILES])
    await assertSkillDirectoryWithinLimits(descriptors)
    const root = resolved.target.kind === 'root' ? descriptors : path.join(descriptors, resolved.target.path)
    const marketplaceData = await readClaudeMarketplaceManifest(root, descriptors)
    const baseRepo: ClaudeMarketplaceBaseRepo = {
      owner,
      repo,
      ref: resolved.ref,
      namespace: resolved.namespace ?? undefined,
      ...(resolved.target.kind === 'directory' ? { subpath: resolved.target.path } : {})
    }
    if (marketplaceData) {
      return {
        name: owner + '/' + repo,
        items: [] as Array<{
          metadata: Awaited<ReturnType<typeof parseSkillMetadata>>
          sourceUrl: string
          content: string
        }>,
        skipped: 0,
        marketplace: { data: marketplaceData, baseUrl: repoUrl, baseRepo }
      }
    }
    const candidates = await findAllSkillDirectories(root, descriptors, { includeNested: true })
    const items: Array<{
      metadata: Awaited<ReturnType<typeof parseSkillMetadata>>
      sourceUrl: string
      content: string
    }> = []
    let skipped = 0
    for (const candidate of candidates) {
      try {
        const skillDir = await validateRepositorySkillDirectory(descriptors, candidate.folderPath)
        // Git URLs are case-sensitive even when a local stat accepts both spellings.
        const names = await fs.promises.readdir(skillDir)
        const descriptor = SKILL_DESCRIPTOR_FILE_NAMES.find((name) => names.includes(name))
        if (!descriptor) throw new Error('Missing skill descriptor')
        const file = path.join(skillDir, descriptor)
        if ((await fs.promises.stat(file)).size > 1024 * 1024) throw new Error('Invalid skill descriptor')
        const metadata = await parseSkillMetadata(skillDir, candidate.sourcePath, 'general', { calculateSize: false })
        const sourcePath = [resolved.ref, candidate.sourcePath.split(path.sep).join('/'), descriptor]
          .filter(Boolean)
          .join('/')
        const sourceUrl = resolved.namespace
          ? 'https://raw.githubusercontent.com/' +
            owner +
            '/' +
            repo +
            '/refs/' +
            resolved.namespace +
            '/' +
            encodeGithubPath(sourcePath)
          : repoUrl + '/blob/' + encodeGithubPath(sourcePath)
        items.push({ metadata, sourceUrl, content: await fs.promises.readFile(file, 'utf8') })
      } catch (error) {
        skipped++
        logger.warn('Skipping invalid subscribed skill descriptor', { path: candidate.sourcePath, error })
      }
    }
    return { name: owner + '/' + repo, items, skipped }
  } finally {
    await safeRemoveDirectory(tempDir)
  }
}
