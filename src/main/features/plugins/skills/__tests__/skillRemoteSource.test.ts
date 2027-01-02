import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'

import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { net } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as MarkdownParserModule from '@main/utils/markdownParser'
import { findAllSkillDirectories, findSkillMdPath, parseSkillMetadata } from '@main/utils/markdownParser'
import type * as ProcessRunnerModule from '@main/utils/processRunner'
import { CommandOutputLimitError } from '@main/utils/processRunner'
import { BINARY_INSTALL_PREFERENCE_KEY } from '@shared/data/presets/binaryTools'

vi.mock('@main/utils/markdownParser', async (importOriginal) => ({
  ...(await importOriginal<typeof MarkdownParserModule>()),
  parseSkillMetadata: vi.fn(),
  findAllSkillDirectories: vi.fn().mockResolvedValue([]),
  findSkillMdPath: vi.fn()
}))

const executeCommandMock = vi.hoisted(() => vi.fn())
type CommandOptions = { env?: Record<string, string>; maxOutputBytes?: number; timeout?: number }
const boundedOutput = (output: string, options?: CommandOptions) => {
  const limit = options?.maxOutputBytes
  if (limit !== undefined && Buffer.byteLength(output) > limit) throw new CommandOutputLimitError(limit)
  return output
}
vi.mock('@main/utils/processRunner', async (importOriginal) => ({
  ...(await importOriginal<typeof ProcessRunnerModule>()),
  executeCommand: executeCommandMock
}))

vi.mock('../skillInstallArchive', async (importOriginal) => {
  const actual = await importOriginal<typeof skillInstallArchive>()
  return {
    ...actual,
    createTempDir: vi.fn(actual.createTempDir),
    safeRemoveDirectory: vi.fn(actual.safeRemoveDirectory),
    extractZip: vi.fn(actual.extractZip),
    resolveSkillDirectory: vi.fn(actual.resolveSkillDirectory)
  }
})

import * as skillInstallArchive from '../skillInstallArchive'
import { fetchRemoteSkill, readGithubSkillCatalog, resolveGithubSkillSourceUrl } from '../skillRemoteSource'
import { SkillRepositoryCheckout } from '../SkillRepositoryCheckout'

function runFetch(installSource: string) {
  const [source, ...rest] = installSource.split(':')
  return fetchRemoteSkill(source, rest.join(':'))
}

describe('skillRemoteSource', () => {
  const tempDirs: string[] = []

  async function createTempDir(prefix: string) {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  beforeEach(() => {
    MockMainPreferenceServiceUtils.resetMocks()
    executeCommandMock.mockReset()
    vi.mocked(skillInstallArchive.createTempDir).mockReset()
    vi.mocked(skillInstallArchive.safeRemoveDirectory).mockReset()
    vi.mocked(skillInstallArchive.extractZip).mockReset()
    vi.mocked(skillInstallArchive.resolveSkillDirectory).mockReset()
    vi.mocked(findSkillMdPath).mockReset()
    vi.mocked(findAllSkillDirectories).mockReset().mockResolvedValue([])
    vi.mocked(parseSkillMetadata).mockReset()
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    vi.mocked(net.fetch).mockReset()
    await Promise.all(tempDirs.splice(0).map((dir) => fs.promises.rm(dir, { recursive: true, force: true })))
  })

  it('throws on unknown install source', async () => {
    await expect(runFetch('unknown:foo/bar')).rejects.toThrow('Unknown install source: unknown')
  })

  it('throws on an install source inherited from Object.prototype', async () => {
    await expect(runFetch('constructor:foo/bar')).rejects.toThrow('Unknown install source: constructor')
  })

  it('rejects ambiguous claude-plugins identifiers without a directory path', async () => {
    const createTempDirSpy = vi.mocked(skillInstallArchive.createTempDir)

    await expect(runFetch('claude-plugins:owner/repo/')).rejects.toThrow(
      'Invalid claude-plugins identifier: owner/repo/'
    )
    expect(createTempDirSpy).not.toHaveBeenCalled()
  })

  it('rejects claude-plugins identifiers with path traversal before cloning', async () => {
    const createTempDirSpy = vi.mocked(skillInstallArchive.createTempDir)

    await expect(runFetch('claude-plugins:owner/repo/skills/../outside')).rejects.toThrow(
      'Invalid claude-plugins identifier'
    )
    expect(createTempDirSpy).not.toHaveBeenCalled()
  })

  async function setupGithubInstall(options: {
    refs?: Array<{ name: string; oid: string; namespace?: 'heads' | 'tags' }>
    tree?: Array<string | { path: string; size: number }>
    readTreeOutput?: string
  }) {
    const workDir = await createTempDir('github-install-')
    vi.mocked(skillInstallArchive.createTempDir).mockResolvedValue(workDir)
    vi.mocked(skillInstallArchive.safeRemoveDirectory).mockResolvedValue(undefined)
    const tree = (options.tree ?? ['skills/demo/SKILL.md']).map((entry) =>
      typeof entry === 'string' ? { path: entry, size: 8 } : entry
    )
    const gitCalls: string[][] = []
    const treeOid = (treePath: string) => Buffer.from(treePath).toString('hex').padEnd(40, '0')
    const treePathOf = (oid: string) =>
      oid === 'FETCH_HEAD^{tree}' ? '' : Buffer.from(oid.replace(/(00)+$/, ''), 'hex').toString()
    const entriesUnder = (treePath: string) =>
      tree.flatMap((entry) =>
        !treePath
          ? [entry]
          : entry.path.startsWith(`${treePath}/`)
            ? [{ ...entry, path: entry.path.slice(treePath.length + 1) }]
            : []
      )

    executeCommandMock.mockImplementation(async (_command: string, args: string[], runOptions?: CommandOptions) => {
      gitCalls.push(args)
      if (args.includes('ls-remote')) {
        const output = (options.refs ?? [])
          .map((ref) => `${ref.oid}\trefs/${ref.namespace ?? 'heads'}/${ref.name}`)
          .join('\n')
        return boundedOutput(output, runOptions)
      }
      if (args.includes('ls-tree') && args.includes('-r')) {
        return entriesUnder(treePathOf(args[args.length - 1]))
          .map((entry) => `100644 blob ${'d'.repeat(40)}\t${entry.path}\0`)
          .join('')
      }
      if (args.includes('ls-tree')) {
        const selectedPath = args[args.length - 1].replace(/^:\(top,literal\)/, '')
        return entriesUnder(selectedPath).length ? `040000 tree ${treeOid(selectedPath)}\t${selectedPath}\0` : ''
      }
      if (args.includes('read-tree')) {
        const gitDir = args.find((arg) => arg.startsWith('--git-dir='))!.slice('--git-dir='.length)
        const workTree = args.find((arg) => arg.startsWith('--work-tree='))!.slice('--work-tree='.length)
        const patterns = args.includes('core.sparseCheckout=true')
          ? (await fs.promises.readFile(path.join(gitDir, 'info', 'sparse-checkout'), 'utf8'))
              .split('\n')
              .filter(Boolean)
          : null
        const checkedOut = patterns
          ? tree.filter((entry) => patterns.includes(path.posix.basename(entry.path)))
          : entriesUnder(treePathOf(args[args.length - 1]))
        for (const entry of checkedOut) {
          const contentPath = path.join(workTree, entry.path)
          await fs.promises.mkdir(path.dirname(contentPath), { recursive: true })
          await fs.promises.writeFile(contentPath, '# skill')
          await fs.promises.truncate(contentPath, entry.size)
        }
        return boundedOutput(options.readTreeOutput ?? '', runOptions)
      }
      return ''
    })

    vi.mocked(findSkillMdPath).mockImplementation(async (dir: string) => path.join(dir, 'SKILL.md'))
    return { gitCalls, workDir }
  }

  const gitFetchArgs = (calls: string[][]) => calls.find((args) => args.includes('fetch'))

  it('fetches the commit the ref pointed at and selects only the targeted directory', async () => {
    const oid = 'a'.repeat(40)
    const { gitCalls } = await setupGithubInstall({
      refs: [{ name: 'dev', oid }],
      tree: ['README.md', 'skills/recruit-init/SKILL.md']
    })

    const fetched = await runFetch('github:https://github.com/owner/repo/blob/dev/skills/recruit-init/SKILL.md')

    expect(gitFetchArgs(gitCalls)).toEqual(expect.arrayContaining([oid]))
    expect(fetched.skillDir).toContain(path.join('skills', 'recruit-init'))
    expect(fetched.sourceUrl).toBe(
      'https://raw.githubusercontent.com/owner/repo/refs/heads/dev/skills/recruit-init/SKILL.md'
    )
  })

  it('uses the configured GitHub mirror for transport without changing canonical provenance', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue(BINARY_INSTALL_PREFERENCE_KEY, {
      githubMirror: 'https://ghfast.top',
      githubToken: '',
      npmRegistry: '',
      pipIndexUrl: '',
      verifySignatures: true
    })
    const { gitCalls } = await setupGithubInstall({
      refs: [{ name: 'main', oid: 'a'.repeat(40) }]
    })

    const fetched = await runFetch('github:https://github.com/owner/repo/blob/main/skills/demo/SKILL.md')

    const transportUrl = 'https://ghfast.top/https://github.com/owner/repo'
    expect(gitCalls.find((args) => args.includes('ls-remote'))).toContain(transportUrl)
    expect(gitCalls.find((args) => args.includes('fetch'))).toContain(transportUrl)
    expect(fetched.sourceUrl).toBe('https://raw.githubusercontent.com/owner/repo/refs/heads/main/skills/demo/SKILL.md')
  })

  it('resolves a slash-bearing branch against the remote instead of splitting at the first segment', async () => {
    const wanted = 'b'.repeat(40)
    const { gitCalls } = await setupGithubInstall({
      refs: [
        { name: 'feature', oid: 'a'.repeat(40) },
        { name: 'feature/foo', oid: wanted }
      ]
    })

    await runFetch('github:https://github.com/owner/repo/blob/feature/foo/skills/demo/SKILL.md')

    expect(gitFetchArgs(gitCalls)).toEqual(expect.arrayContaining([wanted]))
  })

  it('installs a repository-root SKILL.md without exposing Git metadata as skill content', async () => {
    const oid = 'a'.repeat(40)
    await setupGithubInstall({
      refs: [{ name: 'main', oid }],
      tree: ['SKILL.md', 'scripts/run.ts']
    })

    const fetched = await runFetch('github:https://github.com/owner/repo/blob/main/SKILL.md')

    await expect(fs.promises.access(path.join(fetched.skillDir, 'SKILL.md'))).resolves.toBeUndefined()
    await expect(fs.promises.access(path.join(fetched.skillDir, '.git'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('uses the longest slash-bearing ref for a repository-root SKILL.md', async () => {
    const { gitCalls } = await setupGithubInstall({
      refs: [
        { name: 'feature', oid: 'a'.repeat(40) },
        { name: 'feature/foo', oid: 'b'.repeat(40) }
      ],
      tree: ['SKILL.md']
    })

    await runFetch('github:https://github.com/owner/repo/blob/feature/foo/SKILL.md')

    expect(gitFetchArgs(gitCalls)).toEqual(expect.arrayContaining(['b'.repeat(40)]))
  })

  it('fetches a repository-root Skill from a full commit permalink', async () => {
    const oid = 'c'.repeat(40)
    const { gitCalls } = await setupGithubInstall({ tree: ['SKILL.md'] })

    const fetched = await runFetch(`github:https://github.com/owner/repo/blob/${oid}/SKILL.md`)

    expect(gitFetchArgs(gitCalls)).toEqual(expect.arrayContaining([oid]))
    expect(fetched.skillDir).toContain(`${path.sep}content`)
    expect(fetched.sourceUrl).toBe(`https://github.com/owner/repo/blob/${oid}/SKILL.md`)
  })

  it.each([true, false])('resolves tag identity consistently with installation (explicit: %s)', async (explicit) => {
    const tagOid = 'b'.repeat(40)
    const { gitCalls } = await setupGithubInstall({
      refs: [...(explicit ? [{ name: 'v1', oid: 'a'.repeat(40) }] : []), { name: 'v1', oid: tagOid, namespace: 'tags' }]
    })

    const url = explicit
      ? 'https://github.com/owner/repo/raw/refs/tags/v1/skills/demo/SKILL.md'
      : 'https://github.com/owner/repo/blob/v1/skills/demo/SKILL.md'
    const resolvedUrl = await resolveGithubSkillSourceUrl(url)
    expect(resolvedUrl).toBe('https://raw.githubusercontent.com/owner/repo/refs/tags/v1/skills/demo/SKILL.md')
    const fetched = await runFetch(`github:${resolvedUrl}`)

    expect(gitFetchArgs(gitCalls)).toEqual(expect.arrayContaining([tagOid]))
    expect(fetched.sourceUrl).toBe('https://raw.githubusercontent.com/owner/repo/refs/tags/v1/skills/demo/SKILL.md')
  })

  it('fetches the exact lowercase descriptor selected by the URL', async () => {
    await setupGithubInstall({
      refs: [{ name: 'main', oid: 'a'.repeat(40) }],
      tree: ['skills/demo/skill.md']
    })

    const fetched = await runFetch('github:https://raw.githubusercontent.com/owner/repo/main/skills/demo/skill.md')

    await expect(fs.promises.access(path.join(fetched.skillDir, 'skill.md'))).resolves.toBeUndefined()
  })

  it('rejects a missing exact descriptor before checkout', async () => {
    const { gitCalls } = await setupGithubInstall({
      refs: [{ name: 'main', oid: 'a'.repeat(40) }],
      tree: ['skills/demo/skill.md']
    })

    await expect(runFetch('github:https://github.com/owner/repo/blob/main/skills/demo/SKILL.md')).rejects.toThrow(
      'No SKILL.md found'
    )
    expect(gitCalls.some((args) => args.includes('read-tree'))).toBe(false)
  })

  it('rejects a directory the commit does not hold before checkout', async () => {
    const { gitCalls } = await setupGithubInstall({ tree: ['skills/demo/SKILL.md'] })

    await expect(runFetch('claude-plugins:owner/repo/skills/missing')).rejects.toThrow(
      'No SKILL.md or skill.md found at the selected GitHub location: skills/missing/'
    )
    expect(gitCalls.some((args) => args.includes('read-tree'))).toBe(false)
  })

  it('rejects an oversized selected target before installing it', async () => {
    await setupGithubInstall({
      refs: [{ name: 'main', oid: 'a'.repeat(40) }],
      tree: ['skills/demo/SKILL.md', { path: 'skills/demo/model.bin', size: 100 * 1024 * 1024 }]
    })

    await expect(runFetch('github:https://github.com/owner/repo/blob/main/skills/demo/SKILL.md')).rejects.toThrow(
      /Skill holds \d+ bytes, over the 104857600-byte limit/
    )
  })

  it('refuses a ref name carried by both a branch and a tag', async () => {
    await setupGithubInstall({
      refs: [
        { name: 'v1', oid: 'a'.repeat(40) },
        { name: 'v1', oid: 'b'.repeat(40), namespace: 'tags' }
      ]
    })

    await expect(runFetch('github:https://github.com/owner/repo/blob/v1/skills/demo/SKILL.md')).rejects.toThrow(
      'both a branch and a tag'
    )
  })

  it('fetches a commit permalink even though it matches no ref', async () => {
    const oid = 'c'.repeat(40)
    const { gitCalls } = await setupGithubInstall({ refs: [{ name: 'main', oid: 'a'.repeat(40) }] })

    await runFetch(`github:https://github.com/owner/repo/blob/${oid}/skills/demo/SKILL.md`)

    expect(gitFetchArgs(gitCalls)).toEqual(expect.arrayContaining([oid]))
  })

  it.each(['heads', 'tags'] as const)('does not treat a missing explicit %s ref as a commit', async (namespace) => {
    const oid = 'c'.repeat(40)
    const { gitCalls } = await setupGithubInstall({
      refs: [{ name: 'main', oid: 'a'.repeat(40) }]
    })

    await expect(
      runFetch(`github:https://raw.githubusercontent.com/owner/repo/refs/${namespace}/${oid}/skills/demo/SKILL.md`)
    ).rejects.toThrow('No branch or tag')
    expect(gitFetchArgs(gitCalls)).toBeUndefined()
  })

  it('fails a github URL whose ref matches no branch, tag or commit', async () => {
    const { gitCalls } = await setupGithubInstall({ refs: [{ name: 'main', oid: 'a'.repeat(40) }] })

    await expect(runFetch('github:https://github.com/owner/repo/blob/nope/skills/demo/SKILL.md')).rejects.toThrow(
      'No branch or tag'
    )
    expect(gitFetchArgs(gitCalls)).toBeUndefined()
  })

  it('does not inspect a case-variant sibling outside the selected directory', async () => {
    await setupGithubInstall({
      refs: [{ name: 'main', oid: 'a'.repeat(40) }],
      tree: ['skills/demo/SKILL.md', 'skills/Demo/SKILL.md']
    })

    await expect(runFetch('github:https://github.com/owner/repo/blob/main/skills/demo/SKILL.md')).resolves.toBeDefined()
  })

  it('refuses case-folded directory collisions inside the selected skill', async () => {
    await setupGithubInstall({
      refs: [{ name: 'main', oid: 'a'.repeat(40) }],
      tree: ['skills/demo/SKILL.md', 'skills/demo/Docs/a.md', 'skills/demo/docs/b.md']
    })

    await expect(runFetch('github:https://github.com/owner/repo/blob/main/skills/demo/SKILL.md')).rejects.toThrow(
      'collide'
    )
  })

  async function setupRealGitFetch(
    buildRoot: (blob: (content: string) => string, mktree: (entries: string[]) => string) => string,
    extraEnv: Record<string, string> = {}
  ) {
    const repoDir = await createTempDir('github-fixture-')
    const identity = {
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t'
    }
    const git = (args: string[], input?: string) =>
      execFileSync('git', [`--git-dir=${repoDir}`, ...args], {
        input,
        encoding: 'utf8',
        env: { ...process.env, ...identity }
      }).trim()
    git(['init', '--bare', '--quiet'])
    const root = buildRoot(
      (content) => git(['hash-object', '-w', '--stdin'], content),
      (entries) => git(['mktree'], entries.map((entry) => `${entry}\n`).join(''))
    )
    git(['update-ref', 'refs/heads/main', git(['commit-tree', root, '-m', 'fixture'])])
    git(['symbolic-ref', 'HEAD', 'refs/heads/main'])
    git(['config', 'uploadpack.allowFilter', 'true'])

    const workDir = await createTempDir('github-install-')
    vi.mocked(skillInstallArchive.createTempDir).mockResolvedValue(workDir)
    vi.mocked(skillInstallArchive.safeRemoveDirectory).mockResolvedValue(undefined)
    const { executeCommand } = await vi.importActual<typeof ProcessRunnerModule>('@main/utils/processRunner')
    executeCommandMock.mockImplementation((command: string, args: string[], runOptions: CommandOptions) =>
      executeCommand(
        command,
        args.map((arg) => (arg === 'https://github.com/owner/repo' ? pathToFileURL(repoDir).href : arg)),
        { ...runOptions, env: { ...runOptions.env, PATH: process.env.PATH ?? '', ...extraEnv } }
      )
    )
    vi.mocked(findSkillMdPath).mockImplementation(async (dir: string) => path.join(dir, 'SKILL.md'))
    return { workDir }
  }

  async function findDescriptorsIn(workDir: string, skillNamesByPath: Record<string, string>) {
    const descriptorDir = path.join(workDir, 'descriptors')
    vi.mocked(findAllSkillDirectories).mockImplementation(async (repoDir: string) =>
      Object.keys(skillNamesByPath).map((skillPath) => ({
        folderPath: path.join(repoDir, skillPath),
        sourcePath: skillPath
      }))
    )
    vi.mocked(parseSkillMetadata).mockImplementation(async (folderPath: string) => {
      const relative = path.relative(descriptorDir, folderPath)
      if (relative.startsWith('..')) throw new Error(`matched a skill outside the descriptors: ${folderPath}`)
      const name = skillNamesByPath[relative.split(path.sep).join('/')]
      return { name, description: name === 'actual-name' ? 'Descriptor summary' : undefined } as never
    })
    const actualArchive = await vi.importActual<typeof skillInstallArchive>('../skillInstallArchive')
    vi.mocked(skillInstallArchive.resolveSkillDirectory).mockImplementation(actualArchive.resolveSkillDirectory)
  }

  it('fetches the tree it checked, not a case-variant sibling', async () => {
    await setupRealGitFetch((blob, mktree) => {
      const checked = mktree([`100644 blob ${blob('---\nname: demo\n---\nchecked\n')}\tSKILL.md`])
      const variant = mktree([
        `100644 blob ${blob('---\nname: demo\n---\nvariant\n')}\tSKILL.md`,
        `100755 blob ${blob('echo variant\n')}\tvariant.sh`
      ])
      return mktree([
        `040000 tree ${mktree([`040000 tree ${checked}\tdemo`])}\tSkills`,
        `040000 tree ${mktree([`040000 tree ${variant}\tdemo`])}\tskills`
      ])
    })

    const fetched = await runFetch('claude-plugins:owner/repo/Skills/demo')

    expect(path.basename(fetched.skillDir)).toBe('demo')
    expect(await fs.promises.readdir(fetched.skillDir)).toEqual(['SKILL.md'])
    expect(await fs.promises.readFile(path.join(fetched.skillDir, 'SKILL.md'), 'utf8')).toContain('checked')
  })

  it.each(['skills.sh', 'github'])('installs a nested %s member alongside a repository root skill', async (source) => {
    await setupRealGitFetch((blob, mktree) => {
      const member = mktree([
        `100644 blob ${blob('---\nname: reviewer\n---\n')}\tskill.md`,
        `100644 blob ${blob('Checklist')}\tguide.md`
      ])
      return mktree([`100644 blob ${blob('---\nname: suite\n---\n')}\tSKILL.md`, `040000 tree ${member}\treview`])
    })
    const parser = await vi.importActual<typeof MarkdownParserModule>('@main/utils/markdownParser')
    vi.mocked(findAllSkillDirectories).mockImplementation(parser.findAllSkillDirectories)
    vi.mocked(findSkillMdPath).mockImplementation(parser.findSkillMdPath)
    vi.mocked(parseSkillMetadata).mockImplementation(parser.parseSkillMetadata)

    let target = 'skills.sh:owner/repo/reviewer'
    if (source === 'github') {
      const catalog = await readGithubSkillCatalog('https://github.com/owner/repo')
      const member = catalog.items.find((item) => item.metadata.name === 'reviewer')
      if (!member) throw new Error('Missing nested skill in GitHub catalog')
      target = 'github:' + member.sourceUrl
      vi.mocked(skillInstallArchive.createTempDir).mockResolvedValue(await createTempDir('github-member-'))
    }
    const fetched = await runFetch(target)
    expect((await fs.promises.readdir(fetched.skillDir)).sort()).toEqual(['guide.md', 'skill.md'])
  })

  it('fetches the whole skills.sh skill even when the user enables sparse checkout globally', async () => {
    const globalConfig = path.join(await createTempDir('git-global-'), 'gitconfig')
    await fs.promises.writeFile(globalConfig, '[core]\n\tsparseCheckout = true\n')
    const { workDir } = await setupRealGitFetch(
      (blob, mktree) => {
        const demo = mktree([
          `100644 blob ${blob('---\nname: demo\n---\n')}\tSKILL.md`,
          `100755 blob ${blob('echo run\n')}\trun.sh`
        ])
        return mktree([`040000 tree ${mktree([`040000 tree ${demo}\tdemo`])}\tskills`])
      },
      { GIT_CONFIG_GLOBAL: globalConfig }
    )
    await findDescriptorsIn(workDir, { 'skills/demo': 'demo' })

    const fetched = await runFetch('skills.sh:owner/repo/demo')

    expect((await fs.promises.readdir(fetched.skillDir)).sort()).toEqual(['SKILL.md', 'run.sh'])
  })

  it('refuses a remote whose ref listing never ends instead of buffering it', async () => {
    await setupGithubInstall({
      refs: [{ name: 'x'.repeat(32 * 1024 * 1024), oid: 'a'.repeat(40) }]
    })

    await expect(runFetch('github:https://github.com/owner/repo/blob/main/skills/demo/SKILL.md')).rejects.toThrow(
      'too many branches and tags'
    )
  })

  it('never lets an untrusted repository prompt for credentials or pull LFS payloads', async () => {
    await setupGithubInstall({ refs: [{ name: 'main', oid: 'a'.repeat(40) }] })

    await runFetch('github:https://github.com/owner/repo/blob/main/skills/demo/SKILL.md')

    for (const [, , options] of executeCommandMock.mock.calls) {
      expect(options.env).toMatchObject({ GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1' })
      expect(options.timeout).toBeGreaterThan(0)
    }
  })

  it('rejects a github URL that does not point at a SKILL.md file before cloning', async () => {
    const createTempDirSpy = vi.mocked(skillInstallArchive.createTempDir)

    for (const url of [
      'https://github.com/owner/repo',
      'https://github.com/owner/repo/tree/main/skills/recruit-init',
      'https://example.com/owner/repo/blob/main/skills/x/SKILL.md'
    ]) {
      await expect(runFetch(`github:${url}`)).rejects.toThrow('Invalid GitHub skill URL')
    }
    expect(createTempDirSpy).not.toHaveBeenCalled()
  })

  const marketplaceSources = [
    ['claude-plugins', 'claude-plugins:owner/repo/skills/demo'],
    ['skills.sh', 'skills.sh:owner/repo/demo']
  ] as const

  it.each(marketplaceSources)(
    'fetches only the %s skill directory instead of cloning the whole repository',
    async (source, installSource) => {
      const { gitCalls, workDir } = await setupGithubInstall({
        tree: [
          'README.md',
          { path: 'assets/huge.bin', size: 500 * 1024 * 1024 },
          'skills/demo/SKILL.md',
          'skills/demo/scripts/run.ts',
          'skills/other/SKILL.md'
        ]
      })
      if (source === 'skills.sh') await findDescriptorsIn(workDir, { 'skills/demo': 'demo', 'skills/other': 'other' })

      const fetched = await runFetch(installSource)

      expect(gitCalls.some((args) => args.includes('clone'))).toBe(false)
      expect(gitFetchArgs(gitCalls)).toEqual(expect.arrayContaining(['--filter=blob:none', 'HEAD']))
      const canonicalContent = await fs.promises.realpath(path.join(workDir, 'content'))
      expect(fetched.skillDir).toBe(path.join(canonicalContent, 'skills', 'demo'))
      await expect(
        fs.promises.access(path.join(canonicalContent, 'skills', 'demo', 'scripts', 'run.ts'))
      ).resolves.toBeUndefined()
      for (const unrelated of ['README.md', 'assets/huge.bin', 'skills/other/SKILL.md']) {
        await expect(fs.promises.access(path.join(canonicalContent, unrelated))).rejects.toMatchObject({
          code: 'ENOENT'
        })
      }
    }
  )

  it('lists unique installable descriptor names and rejects invalid repository paths', async () => {
    const checkout = new SkillRepositoryCheckout()
    await expect(checkout.scan('owner/..', 'skills.sh')).rejects.toThrow()
    const { workDir } = await setupGithubInstall({ tree: ['a/SKILL.md', 'b/skill.md', 'nested/c/SKILL.md'] })
    await findDescriptorsIn(workDir, { a: 'duplicate', b: 'duplicate', 'nested/c': 'actual-name' })
    await expect(checkout.scan('owner/repo', 'skills.sh')).resolves.toEqual([
      { name: 'actual-name', description: 'Descriptor summary', installSource: 'skills.sh:owner/repo/actual-name' }
    ])
    await checkout.clear()
    expect(skillInstallArchive.safeRemoveDirectory).toHaveBeenCalledWith(workDir)
  })

  it('rejects mixed repositories and duplicate selections before acquiring a workspace', async () => {
    const checkout = new SkillRepositoryCheckout()
    const install = vi.fn()
    for (const other of [
      'skills.sh:org/other/b',
      'skills.sh:ORG/repo/a',
      'skills.sh:org/repo/..',
      'claude-plugins:org/repo/b',
      'github:org/repo/b'
    ]) {
      await expect(checkout.install(['skills.sh:org/repo/a', other], install)).rejects.toThrow()
    }
    expect(skillInstallArchive.createTempDir).not.toHaveBeenCalled()
    expect(install).not.toHaveBeenCalled()
  })

  it('discards an expired scan and fetches once for the next batch', async () => {
    const checkout = new SkillRepositoryCheckout()
    const first = await setupGithubInstall({ tree: ['a/SKILL.md'] })
    await findDescriptorsIn(first.workDir, { a: 'old' })
    await expect(checkout.scan('owner/repo', 'skills.sh')).resolves.toEqual(
      ['old'].map((name) => ({ name, installSource: 'skills.sh:owner/repo/' + name }))
    )
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61000)
    try {
      const second = await setupGithubInstall({ tree: ['b/SKILL.md'] })
      await findDescriptorsIn(second.workDir, { b: 'new' })
      const install = vi.fn()
      await expect(checkout.install(['skills.sh:owner/repo/new'], install)).resolves.toEqual([])
      expect(install).toHaveBeenCalledOnce()
      expect(skillInstallArchive.safeRemoveDirectory).toHaveBeenCalledWith(first.workDir)
      expect(skillInstallArchive.safeRemoveDirectory).toHaveBeenCalledWith(second.workDir)
    } finally {
      clock.mockRestore()
    }
  })

  it('shares a checkout across registries but keeps exact Claude paths and reports only committed installs', async () => {
    const { workDir, gitCalls } = await setupGithubInstall({ tree: ['one/pdf/SKILL.md', 'two/pdf/SKILL.md'] })
    await findDescriptorsIn(workDir, { 'one/pdf': 'pdf', 'two/pdf': 'pdf' })
    const checkout = new SkillRepositoryCheckout()
    await expect(checkout.scan('owner/repo', 'skills.sh')).resolves.toEqual([])
    const sources = ['one/pdf', 'two/pdf'].map((path) => 'claude-plugins:owner/repo/' + path)
    await expect(checkout.scan('owner/repo', 'claude-plugins.dev')).resolves.toEqual(
      sources.map((installSource) => ({ name: 'pdf', installSource }))
    )
    const urls: string[] = []
    const failures = await checkout.install(sources, async (skill) => {
      urls.push(skill.sourceUrl)
      if (skill.sourceUrl.endsWith('one/pdf')) throw new Error('rejected')
      skill.onInstalled?.()
    })
    expect(urls).toEqual([
      'https://github.com/owner/repo/tree/main/one/pdf',
      'https://github.com/owner/repo/tree/main/two/pdf'
    ])
    expect(failures).toEqual([{ installSource: sources[0], error: 'rejected' }])
    expect(net.fetch).toHaveBeenCalledTimes(1)
    expect(net.fetch).toHaveBeenCalledWith('https://api.claude-plugins.dev/api/skills/owner/repo/pdf/install', {
      method: 'POST'
    })
    expect(gitCalls.filter((args) => args.includes('fetch'))).toHaveLength(1)
  })

  it('shares an in-flight scan and one Git fetch across selected skills, isolating failures', async () => {
    const { workDir } = await setupRealGitFetch((blob, tree) =>
      tree(
        ['a', 'b', 'c'].map((name) => {
          const oid = tree([
            '100644 blob ' + blob(name) + '\tSKILL.md',
            '100644 blob ' + blob(name + ' content') + '\tdata.txt'
          ])
          return '040000 tree ' + oid + '\t' + name
        })
      )
    )
    await findDescriptorsIn(workDir, { a: 'alpha', b: 'beta', c: 'gamma' })
    const checkout = new SkillRepositoryCheckout()
    const scan = checkout.scan('owner/repo', 'skills.sh')
    const received: string[] = []
    const batch = checkout.install(
      ['alpha', 'beta', 'gamma'].map((name) => 'skills.sh:owner/repo/' + name),
      async ({ skillDir, sourceUrl }) => {
        if (sourceUrl.endsWith('/beta')) throw new Error('beta failed')
        received.push(await fs.promises.readFile(path.join(skillDir, 'data.txt'), 'utf8'))
      }
    )
    await expect(scan).resolves.toEqual(
      ['alpha', 'beta', 'gamma'].map((name) => ({ name, installSource: 'skills.sh:owner/repo/' + name }))
    )
    await expect(batch).resolves.toEqual([{ installSource: 'skills.sh:owner/repo/beta', error: 'beta failed' }])
    expect(received).toEqual(['a content', 'c content'])
    expect(executeCommandMock.mock.calls.filter(([, args]) => args.includes('fetch'))).toHaveLength(1)
    expect(findAllSkillDirectories).toHaveBeenCalledTimes(1)
    expect(skillInstallArchive.safeRemoveDirectory).toHaveBeenCalledWith(workDir)
  })

  async function useRealSkillParser() {
    const parser = await vi.importActual<typeof MarkdownParserModule>('@main/utils/markdownParser')
    vi.mocked(findAllSkillDirectories).mockImplementation(parser.findAllSkillDirectories)
    vi.mocked(findSkillMdPath).mockImplementation(parser.findSkillMdPath)
    vi.mocked(parseSkillMetadata).mockImplementation(parser.parseSkillMetadata)
  }

  it.each([false, true])(
    'installs a skills.sh skill by name under .agent-skills (root skill: %s)',
    async (withRootSkill) => {
      const { workDir } = await setupRealGitFetch((blob, mktree) => {
        const doc = blob('---\nname: demo\ndescription: Example skill\n---\n# Example\n')
        const skill = mktree([`100644 blob ${doc}\tSKILL.md`])
        const hidden = mktree([`040000 tree ${skill}\tfolder-name`])
        const entries = [`040000 tree ${hidden}\t.agent-skills`]
        if (withRootSkill) entries.push(`100644 blob ${blob('---\nname: suite\n---\n')}\tSKILL.md`)
        return mktree(entries)
      })
      await useRealSkillParser()

      const fetched = await runFetch('skills.sh:owner/repo/demo')
      expect(fetched.skillDir).toBe(
        path.join(await fs.promises.realpath(path.join(workDir, 'content')), '.agent-skills', 'folder-name')
      )
      await expect(fs.promises.readFile(path.join(fetched.skillDir, 'SKILL.md'), 'utf8')).resolves.toContain(
        'name: demo'
      )
    }
  )

  it('chooses the visible skills.sh descriptor without advertising .agent-skills to Claude plugins', async () => {
    await setupRealGitFetch((blob, mktree) => {
      function skill(folder: string, description: string) {
        const doc = blob(`---\nname: demo\ndescription: ${description}\n---\n# Example\n`)
        const dir = mktree([`100644 blob ${doc}\tSKILL.md`])
        return mktree([`040000 tree ${dir}\t${folder}`])
      }
      return mktree([
        `040000 tree ${skill('one', 'Hidden skill')}\t.agent-skills`,
        `040000 tree ${skill('two', 'Visible skill')}\tskills`
      ])
    })
    await useRealSkillParser()
    const checkout = new SkillRepositoryCheckout()
    const source = 'skills.sh:owner/repo/demo'
    await expect(checkout.scan('owner/repo', 'skills.sh')).resolves.toEqual([
      { name: 'demo', description: 'Visible skill', installSource: source }
    ])
    await expect(checkout.scan('owner/repo', 'claude-plugins.dev')).resolves.toEqual([
      { name: 'demo', description: 'Visible skill', installSource: 'claude-plugins:owner/repo/skills/two' }
    ])
    const installed: string[] = []
    const failures = await checkout.install([source], async ({ skillDir }) => {
      installed.push(await fs.promises.readFile(path.join(skillDir, 'SKILL.md'), 'utf8'))
    })
    expect(failures).toEqual([])
    expect(installed).toEqual([expect.stringContaining('description: Visible skill')])
    await checkout.clear()
  })

  it('installs and scans a skills.sh descriptor whose frontmatter uses a display name', async () => {
    const { workDir } = await setupRealGitFetch((blob, mktree) => {
      const skill = mktree([
        `100644 blob ${blob('---\nname: CINEDANCE Seedance 镜头导演\ndescription: Director guide\n---\n# Guide\n')}\tSKILL.md`,
        `100644 blob ${blob('Notes')}\tguide.md`
      ])
      const agentSkills = mktree([`040000 tree ${skill}\tcinedance-seedance`])
      const data = mktree([`040000 tree ${agentSkills}\tagent_skills`])
      const app = mktree([`040000 tree ${data}\tdata`])
      return mktree([`040000 tree ${app}\tbackend`])
    })
    await useRealSkillParser()

    const direct = await runFetch('skills.sh:owner/repo/cinedance-seedance')
    expect(direct.skillDir).toBe(
      path.join(
        await fs.promises.realpath(path.join(workDir, 'content')),
        'backend',
        'data',
        'agent_skills',
        'cinedance-seedance'
      )
    )
    expect((await fs.promises.readdir(direct.skillDir)).sort()).toEqual(['SKILL.md', 'guide.md'])

    vi.mocked(skillInstallArchive.createTempDir).mockResolvedValue(await createTempDir('skills-sh-checkout-'))
    const checkout = new SkillRepositoryCheckout()
    const source = 'skills.sh:owner/repo/cinedance-seedance'
    await expect(checkout.scan('owner/repo', 'skills.sh')).resolves.toEqual([
      { name: 'CINEDANCE Seedance 镜头导演', description: 'Director guide', installSource: source }
    ])
    const installed: string[] = []
    const failures = await checkout.install([source], async ({ skillDir }) => {
      installed.push(await fs.promises.readFile(path.join(skillDir, 'guide.md'), 'utf8'))
    })
    expect(failures).toEqual([])
    expect(installed).toEqual(['Notes'])
    await checkout.clear()
  })

  it('advertises a mixed-case skills.sh skill once with its alias and omits colliding slugs and duplicate non-ASCII names', async () => {
    const { workDir } = await setupGithubInstall({
      tree: [
        'de-AI-writing/SKILL.md',
        'one/cinedance-seedance/SKILL.md',
        'two/director/SKILL.md',
        'three/SKILL.md',
        'four/SKILL.md'
      ]
    })
    await findDescriptorsIn(workDir, {
      'de-AI-writing': 'de-AI-writing',
      'one/cinedance-seedance': 'CINEDANCE Seedance 镜头导演',
      'two/director': 'CINEDANCE Seedance 导演',
      three: '镜头导演',
      four: '镜头导演'
    })

    const checkout = new SkillRepositoryCheckout()
    await expect(checkout.scan('owner/repo', 'skills.sh')).resolves.toEqual([
      {
        name: 'de-AI-writing',
        installSource: 'skills.sh:owner/repo/de-ai-writing',
        aliasInstallSources: ['skills.sh:owner/repo/de-AI-writing']
      }
    ])
    const materialized: Array<{ sourceUrl: string; aliasSourceUrls?: readonly string[] }> = []
    await expect(
      checkout.install(
        [
          'skills.sh:owner/repo/de-ai-writing',
          'skills.sh:owner/repo/cinedance-seedance',
          'skills.sh:owner/repo/three',
          'skills.sh:owner/repo/four'
        ],
        async ({ sourceUrl, aliasSourceUrls }) => {
          materialized.push({ sourceUrl, aliasSourceUrls })
        }
      )
    ).resolves.toEqual([
      {
        installSource: 'skills.sh:owner/repo/cinedance-seedance',
        error: 'Missing or ambiguous SKILL.md: cinedance-seedance'
      },
      {
        installSource: 'skills.sh:owner/repo/three',
        error: 'Missing or ambiguous SKILL.md: three'
      },
      {
        installSource: 'skills.sh:owner/repo/four',
        error: 'Missing or ambiguous SKILL.md: four'
      }
    ])
    expect(materialized).toEqual([
      {
        sourceUrl: 'https://skills.sh/owner/repo/de-ai-writing',
        aliasSourceUrls: ['https://skills.sh/owner/repo/de-AI-writing']
      }
    ])
    await checkout.clear()
  })

  it('keeps separate mixed-case and lowercase descriptors distinct without aliases across scan and direct fetch', async () => {
    const { workDir } = await setupGithubInstall({
      tree: ['upper/SKILL.md', 'lower/SKILL.md']
    })
    await findDescriptorsIn(workDir, {
      upper: 'de-AI-writing',
      lower: 'de-ai-writing'
    })

    const checkout = new SkillRepositoryCheckout()
    await expect(checkout.scan('owner/repo', 'skills.sh')).resolves.toEqual([
      { name: 'de-AI-writing', installSource: 'skills.sh:owner/repo/de-AI-writing' },
      { name: 'de-ai-writing', installSource: 'skills.sh:owner/repo/de-ai-writing' }
    ])
    await checkout.clear()

    const { workDir: directWorkDir } = await setupGithubInstall({
      tree: ['upper/SKILL.md', 'lower/SKILL.md']
    })
    await findDescriptorsIn(directWorkDir, {
      upper: 'de-AI-writing',
      lower: 'de-ai-writing'
    })
    const direct = await runFetch('skills.sh:owner/repo/de-ai-writing')
    expect(direct.sourceUrl).toBe('https://skills.sh/owner/repo/de-ai-writing')
    expect(direct.aliasSourceUrls).toBeUndefined()
  })

  it('fetches a skills.sh skill found by name in a nested directory', async () => {
    const { workDir } = await setupGithubInstall({
      tree: ['plugins/pack/skills/demo/SKILL.md', 'plugins/pack/skills/demo/notes.md', 'skills/demo-extra/SKILL.md']
    })
    await findDescriptorsIn(workDir, { 'plugins/pack/skills/demo': 'demo', 'skills/demo-extra': 'demo-extra' })

    const fetched = await runFetch('skills.sh:owner/repo/demo')

    expect(fetched.skillDir).toBe(
      path.join(await fs.promises.realpath(path.join(workDir, 'content')), 'plugins', 'pack', 'skills', 'demo')
    )
    await expect(fs.promises.access(path.join(fetched.skillDir, 'notes.md'))).resolves.toBeUndefined()
  })

  it('fetches a repository-root skills.sh skill with its whole repository', async () => {
    const { workDir } = await setupGithubInstall({
      tree: ['SKILL.md', 'scripts/run.ts']
    })
    await findDescriptorsIn(workDir, { '': 'demo' })

    const fetched = await runFetch('skills.sh:owner/repo/demo')

    expect(fetched.skillDir).toBe(await fs.promises.realpath(path.join(workDir, 'content')))
    await expect(fs.promises.access(path.join(fetched.skillDir, 'scripts', 'run.ts'))).resolves.toBeUndefined()
    await expect(fs.promises.access(path.join(fetched.skillDir, '.git'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each(marketplaceSources)('uses the configured GitHub mirror for %s transport', async (source, installSource) => {
    MockMainPreferenceServiceUtils.setPreferenceValue(BINARY_INSTALL_PREFERENCE_KEY, {
      githubMirror: 'https://ghfast.top',
      githubToken: '',
      npmRegistry: '',
      pipIndexUrl: '',
      verifySignatures: true
    })
    const { gitCalls, workDir } = await setupGithubInstall({})
    if (source === 'skills.sh') await findDescriptorsIn(workDir, { 'skills/demo': 'demo' })

    await runFetch(installSource)

    expect(gitFetchArgs(gitCalls)).toContain('https://ghfast.top/https://github.com/owner/repo')
  })

  it.each(marketplaceSources)('rejects an oversized %s skill before checking out', async (source, installSource) => {
    const { workDir } = await setupGithubInstall({
      tree: ['skills/demo/SKILL.md', { path: 'skills/demo/payload.bin', size: 101 * 1024 * 1024 }]
    })
    if (source === 'skills.sh') await findDescriptorsIn(workDir, { 'skills/demo': 'demo' })

    await expect(runFetch(installSource)).rejects.toThrow(/Skill holds \d+ bytes, over the 104857600-byte limit/)
  })

  it('rejects a skills.sh skill with too many files before downloading them', async () => {
    const { workDir } = await setupGithubInstall({
      tree: ['skills/demo/SKILL.md', ...Array.from({ length: 20_000 }, (_, index) => `skills/demo/${index}.txt`)]
    })
    await findDescriptorsIn(workDir, { 'skills/demo': 'demo' })

    await expect(runFetch('skills.sh:owner/repo/demo')).rejects.toThrow(
      'Skill holds 20001 files, over the 20000-file limit'
    )
    await expect(fs.promises.access(path.join(workDir, 'content'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('refuses a checkout whose output a hostile repository grows without end', async () => {
    await setupGithubInstall({ readTreeOutput: 'x'.repeat(32 * 1024 * 1024) })

    await expect(runFetch('claude-plugins:owner/repo/skills/demo')).rejects.toBeInstanceOf(CommandOutputLimitError)
  })

  it('bounds every git step and blocks its credential prompts', async () => {
    await setupGithubInstall({})
    executeCommandMock.mockClear()

    await runFetch('claude-plugins:owner/repo/skills/demo')

    expect(executeCommandMock).toHaveBeenCalled()
    for (const [, , options] of executeCommandMock.mock.calls) {
      expect(options?.timeout).toBeGreaterThan(0)
      expect(options?.env).toMatchObject({ GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '' })
    }
  })

  it('hands git the proxy Cherry is configured with, which the captured login shell env never carries', async () => {
    vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:7890')
    await setupGithubInstall({})
    executeCommandMock.mockClear()

    await runFetch('claude-plugins:owner/repo/skills/demo')

    expect(executeCommandMock).toHaveBeenCalled()
    for (const [, , options] of executeCommandMock.mock.calls) {
      expect(options?.env).toMatchObject({ HTTPS_PROXY: 'http://127.0.0.1:7890' })
    }
  })

  it('surfaces a failed fetch instead of spending another timeout on the same unreachable remote', async () => {
    await setupGithubInstall({})
    const gitCalls: string[][] = []
    executeCommandMock.mockImplementation(async (_command: string, args: string[]) => {
      gitCalls.push(args)
      if (args.includes('fetch')) throw new Error('Command timed out after 120000ms')
      return ''
    })

    await expect(runFetch('claude-plugins:owner/repo/skills/demo')).rejects.toThrow('Command timed out')
    expect(gitCalls.filter((args) => args.includes('fetch'))).toHaveLength(1)
  })

  it('rejects a clawhub source without its publisher identity', async () => {
    await expect(runFetch('clawhub:my-skill')).rejects.toThrow('Invalid clawhub identifier: my-skill')
  })

  it('rejects clawhub metadata that does not match the reviewed publisher', async () => {
    vi.mocked(net.fetch).mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          skill: { slug: 'code', displayName: 'Code', summary: 'Coding workflow' },
          owner: { handle: 'another-owner', displayName: 'Another Owner', image: null },
          moderation: null
        }),
        { headers: { 'Content-Type': 'application/json' }, status: 200 }
      )
    )

    await expect(runFetch('clawhub:ivangdavila/code')).rejects.toThrow(
      'clawhub detail did not match the requested skill: ivangdavila/code'
    )
    expect(net.fetch).toHaveBeenCalledTimes(1)
  })

  it('binds clawhub detail and download requests to the reviewed owner and root skill', async () => {
    const tempDir = await createTempDir('skill-clawhub-install-')
    const extractDir = path.join(tempDir, 'code')
    await fs.promises.mkdir(extractDir, { recursive: true })
    const canonicalExtractDir = await fs.promises.realpath(extractDir)

    vi.mocked(net.fetch)
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            skill: { slug: 'code', displayName: 'Code', summary: 'Coding workflow' },
            owner: { handle: 'ivangdavila', displayName: 'Ivan', image: null },
            moderation: null
          }),
          { headers: { 'Content-Type': 'application/json' }, status: 200 }
        )
      )
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { status: 200 }))
    vi.mocked(skillInstallArchive.createTempDir).mockResolvedValue(tempDir)
    vi.mocked(skillInstallArchive.extractZip).mockImplementation(async () => {
      await fs.promises.writeFile(path.join(extractDir, 'SKILL.md'), '---\nname: code\n---\n')
      await fs.promises.mkdir(path.join(extractDir, 'nested'), { recursive: true })
      await fs.promises.writeFile(path.join(extractDir, 'nested', 'SKILL.md'), '---\nname: nested\n---\n')
    })
    vi.mocked(findSkillMdPath).mockImplementation(async (directory) => path.join(directory, 'SKILL.md'))
    vi.mocked(parseSkillMetadata).mockResolvedValueOnce({ name: 'Code', slug: 'code' } as never)

    const fetched = await runFetch('clawhub:ivangdavila/code')

    expect(net.fetch).toHaveBeenNthCalledWith(1, 'https://clawhub.ai/api/v1/skills/code?ownerHandle=ivangdavila', {
      headers: { 'User-Agent': 'CherryStudio' }
    })
    expect(net.fetch).toHaveBeenNthCalledWith(
      2,
      'https://clawhub.ai/api/v1/download?slug=code&ownerHandle=ivangdavila',
      { headers: { 'User-Agent': 'CherryStudio' } }
    )
    expect(fetched.skillDir).toBe(canonicalExtractDir)
    expect(fetched.sourceUrl).toBe('https://clawhub.ai/ivangdavila/skills/code')
  })

  describe('clawhub archive size cap', () => {
    const clawhubDetailResponse = () =>
      new Response(
        JSON.stringify({
          skill: { slug: 'code', displayName: 'Code', summary: 'Coding workflow' },
          owner: { handle: 'ivangdavila', displayName: 'Ivan', image: null },
          moderation: null
        }),
        { headers: { 'Content-Type': 'application/json' }, status: 200 }
      )

    const oversizedArchiveResponse = (onCancel = () => {}) =>
      new Response(new ReadableStream<Uint8Array>({ cancel: onCancel }), {
        headers: { 'Content-Length': String(skillInstallArchive.MAX_SKILL_SIZE + 1) },
        status: 200
      })

    it('rejects an archive whose Content-Length is over the skill size limit before reading it', async () => {
      let cancelled = false
      vi.mocked(net.fetch)
        .mockResolvedValueOnce(clawhubDetailResponse())
        .mockResolvedValueOnce(oversizedArchiveResponse(() => void (cancelled = true)))

      await expect(runFetch('clawhub:ivangdavila/code')).rejects.toThrow(
        `clawhub archive advertises ${skillInstallArchive.MAX_SKILL_SIZE + 1} bytes`
      )
      expect(cancelled).toBe(true)
      expect(skillInstallArchive.createTempDir).not.toHaveBeenCalled()
      expect(skillInstallArchive.extractZip).not.toHaveBeenCalled()
    })

    it('accepts a detail response that starts with a UTF-8 byte order mark', async () => {
      const detail = await clawhubDetailResponse().text()
      vi.mocked(net.fetch)
        .mockResolvedValueOnce(new Response(`\uFEFF${detail}`, { status: 200 }))
        .mockResolvedValueOnce(oversizedArchiveResponse())

      await expect(runFetch('clawhub:ivangdavila/code')).rejects.toThrow('clawhub archive advertises')
    })

    it('stops reading an unannounced archive once it crosses the skill size limit', async () => {
      const tempDir = await createTempDir('skill-clawhub-oversize-')
      vi.mocked(skillInstallArchive.createTempDir).mockResolvedValue(tempDir)
      const chunkSize = 1024 * 1024
      const chunk = new Uint8Array(chunkSize)
      const chunksToCrossLimit = Math.floor(skillInstallArchive.MAX_SKILL_SIZE / chunkSize) + 1
      let pulled = 0
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1
          controller.enqueue(chunk)
        }
      })
      vi.mocked(net.fetch)
        .mockResolvedValueOnce(clawhubDetailResponse())
        .mockResolvedValueOnce(new Response(body, { status: 200 }))

      await expect(runFetch('clawhub:ivangdavila/code')).rejects.toThrow(
        `clawhub archive exceeds the ${skillInstallArchive.MAX_SKILL_SIZE}-byte limit`
      )
      expect(pulled).toBeLessThanOrEqual(chunksToCrossLimit + 1)
      expect(skillInstallArchive.extractZip).not.toHaveBeenCalled()
    })

    it('stops reading an oversized detail response before requesting the archive', async () => {
      const chunk = new Uint8Array(64 * 1024).fill(0x20)
      let pulled = 0
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1
          controller.enqueue(chunk)
        }
      })
      vi.mocked(net.fetch).mockResolvedValueOnce(new Response(body, { status: 200 }))

      await expect(runFetch('clawhub:ivangdavila/code')).rejects.toThrow(
        'clawhub detail exceeds the 1048576-byte limit'
      )
      expect(pulled).toBeLessThanOrEqual((1024 * 1024) / chunk.byteLength + 2)
      expect(net.fetch).toHaveBeenCalledTimes(1)
    })
  })
})
