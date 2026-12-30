import { execFileSync, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { parse } from 'yaml'

import { getExpectedReleaseArtifacts } from '../release/artifacts'
import { prepareBackport } from '../release/backport-patch'
import { composeReleaseBody } from '../release/compose-release-body'
import {
  extractHotfixReleaseNote,
  readBuilderReleaseNotes,
  updateHotfixReleaseMetadata
} from '../release/hotfix-release-notes'
import { syncReleaseHistory } from '../release/sync-release-history'
import { validatePreparedRelease } from '../release/validate-prepared-release'
import {
  validateBuildCompletion,
  validateBuildStart,
  validateDraftArtifacts,
  validateDraftUpload,
  validatePreparationState,
  validatePublishState
} from '../release/validate-release-state'

interface GitFixture {
  patchFile: string
  repo: string
  root: string
}

let roots: string[] = []
let isolatedGitConfigDir: string | undefined
const inheritedGitEnvironment = Object.entries(process.env).filter(
  (entry): entry is [string, string] => entry[0].startsWith('GIT_') && entry[1] !== undefined
)

function clearGitEnvironment(): void {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('GIT_')) delete process.env[key]
  }
}

beforeAll(() => {
  clearGitEnvironment()
  // Isolate from the developer's global git config with an empty file instead of
  // os.devNull: on Windows os.devNull is the device path '\\.\nul', which
  // Git for Windows cannot stat ("fatal: unable to access '\\.\nul'"), breaking
  // every git invocation in this file. An empty real file behaves identically
  // (no config entries) on every platform.
  isolatedGitConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-workflow-gitconfig-'))
  fs.writeFileSync(path.join(isolatedGitConfigDir, 'gitconfig'), '')
  process.env.GIT_CONFIG_GLOBAL = path.join(isolatedGitConfigDir, 'gitconfig')
  process.env.GIT_CONFIG_NOSYSTEM = '1'
})

afterAll(() => {
  clearGitEnvironment()
  for (const [key, value] of inheritedGitEnvironment) process.env[key] = value
  if (isolatedGitConfigDir) fs.rmSync(isolatedGitConfigDir, { recursive: true, force: true })
})

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function write(cwd: string, filePath: string, contents: string): void {
  const absolutePath = path.join(cwd, filePath)
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true })
  fs.writeFileSync(absolutePath, contents)
}

function commit(cwd: string, message: string): string {
  git(cwd, 'add', '.')
  git(cwd, 'commit', '-m', message)
  return git(cwd, 'rev-parse', 'HEAD')
}

function createGitFixture(baseContents = 'base\n'): GitFixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-workflow-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  roots.push(root)
  git(repo, 'init', '-b', 'main')
  git(repo, 'config', 'user.name', 'Release Test')
  git(repo, 'config', 'user.email', 'release-test@example.com')
  write(repo, 'app.txt', baseContents)
  commit(repo, 'base')
  return { patchFile: path.join(root, 'hotfix.patch'), repo, root }
}

function markOriginMain(repo: string, sha: string): void {
  git(repo, 'update-ref', 'refs/remotes/origin/main', sha)
}

function runBackport(
  fixture: GitFixture,
  mergeSha: string,
  prCommitCount: number,
  associated: Set<string> = new Set()
) {
  return prepareBackport({
    cwd: fixture.repo,
    mergeSha,
    prCommitCount,
    prNumber: 42,
    patchFile: fixture.patchFile,
    getAssociatedPullRequests: (sha: string) => (associated.has(sha) ? [42] : [])
  })
}

afterEach(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true })
  roots = []
})

describe('backport patch preparation', () => {
  it('applies the complete squash result without backporting unrelated main changes', () => {
    const fixture = createGitFixture()
    const base = git(fixture.repo, 'rev-parse', 'HEAD')
    git(fixture.repo, 'checkout', '-b', 'feature')
    write(fixture.repo, 'app.txt', 'first\n')
    commit(fixture.repo, 'first fix')
    write(fixture.repo, 'second.txt', 'second\n')
    commit(fixture.repo, 'second fix')
    git(fixture.repo, 'checkout', 'main')
    write(fixture.repo, 'main-only.txt', 'not part of the fix\n')
    const mainOnlySha = commit(fixture.repo, 'unrelated main work')
    git(fixture.repo, 'merge', '--squash', 'feature')
    const mergeSha = commit(fixture.repo, 'squashed hotfix')
    markOriginMain(fixture.repo, mergeSha)
    git(fixture.repo, 'checkout', '-b', 'release', base)

    expect(runBackport(fixture, mergeSha, 2)).toMatchObject({ hasChanges: true, patchBase: mainOnlySha })
    expect(fs.readFileSync(path.join(fixture.repo, 'app.txt'), 'utf8')).toBe('first\n')
    expect(fs.readFileSync(path.join(fixture.repo, 'second.txt'), 'utf8')).toBe('second\n')
    expect(fs.existsSync(path.join(fixture.repo, 'main-only.txt'))).toBe(false)
  })

  it('uses a merge commit first parent so main-only work is not backported', () => {
    const fixture = createGitFixture()
    const base = git(fixture.repo, 'rev-parse', 'HEAD')
    git(fixture.repo, 'checkout', '-b', 'feature')
    write(fixture.repo, 'app.txt', 'hotfix\n')
    commit(fixture.repo, 'hotfix')
    git(fixture.repo, 'checkout', 'main')
    write(fixture.repo, 'main-only.txt', 'not part of the fix\n')
    const firstParent = commit(fixture.repo, 'main work')
    git(fixture.repo, 'merge', '--no-ff', 'feature', '-m', 'merge hotfix')
    const mergeSha = git(fixture.repo, 'rev-parse', 'HEAD')
    markOriginMain(fixture.repo, mergeSha)
    git(fixture.repo, 'checkout', '-b', 'release', base)

    expect(runBackport(fixture, mergeSha, 1)).toMatchObject({ hasChanges: true, patchBase: firstParent })
    expect(fs.readFileSync(path.join(fixture.repo, 'app.txt'), 'utf8')).toBe('hotfix\n')
    expect(fs.existsSync(path.join(fixture.repo, 'main-only.txt'))).toBe(false)
  })

  it('walks all associated commits from a rebase merge', () => {
    const fixture = createGitFixture()
    const base = git(fixture.repo, 'rev-parse', 'HEAD')
    write(fixture.repo, 'app.txt', 'first\n')
    const firstCommit = commit(fixture.repo, 'first rebased fix')
    write(fixture.repo, 'second.txt', 'second\n')
    const mergeSha = commit(fixture.repo, 'second rebased fix')
    markOriginMain(fixture.repo, mergeSha)
    git(fixture.repo, 'checkout', '-b', 'release', base)

    expect(runBackport(fixture, mergeSha, 2, new Set([firstCommit]))).toMatchObject({
      hasChanges: true,
      patchBase: base
    })
    expect(fs.readFileSync(path.join(fixture.repo, 'app.txt'), 'utf8')).toBe('first\n')
    expect(fs.readFileSync(path.join(fixture.repo, 'second.txt'), 'utf8')).toBe('second\n')
  })

  it('rejects a partial rebase range when an intermediate commit is not associated with the source PR', () => {
    const fixture = createGitFixture()
    const base = git(fixture.repo, 'rev-parse', 'HEAD')
    write(fixture.repo, 'first.txt', 'first\n')
    commit(fixture.repo, 'first rebased fix')
    write(fixture.repo, 'second.txt', 'second\n')
    const secondCommit = commit(fixture.repo, 'second rebased fix')
    write(fixture.repo, 'third.txt', 'third\n')
    const mergeSha = commit(fixture.repo, 'third rebased fix')
    markOriginMain(fixture.repo, mergeSha)
    git(fixture.repo, 'checkout', '-b', 'release', base)

    expect(() => runBackport(fixture, mergeSha, 3, new Set([secondCommit]))).toThrow(
      'Cannot identify the complete 3-commit rebase result'
    )
    expect(git(fixture.repo, 'status', '--porcelain')).toBe('')
  })

  it('reports a patch already present without staging a duplicate', () => {
    const fixture = createGitFixture()
    const base = git(fixture.repo, 'rev-parse', 'HEAD')
    write(fixture.repo, 'app.txt', 'hotfix\n')
    const mergeSha = commit(fixture.repo, 'hotfix')
    markOriginMain(fixture.repo, mergeSha)
    git(fixture.repo, 'checkout', '-b', 'release', mergeSha)

    expect(runBackport(fixture, mergeSha, 1)).toMatchObject({ hasChanges: false, patchBase: base })
    expect(git(fixture.repo, 'diff', '--cached', '--name-only')).toBe('')
    expect(git(fixture.repo, 'diff', '--name-only')).toBe('')
    expect(git(fixture.repo, 'status', '--porcelain')).toBe('')
  })

  it('resets a conflicted three-way application to the release head', () => {
    const fixture = createGitFixture('setting=base\n')
    const base = git(fixture.repo, 'rev-parse', 'HEAD')
    write(fixture.repo, 'app.txt', 'setting=hotfix\n')
    const mergeSha = commit(fixture.repo, 'hotfix')
    markOriginMain(fixture.repo, mergeSha)
    git(fixture.repo, 'checkout', '-b', 'release', base)
    write(fixture.repo, 'app.txt', 'setting=release\n')
    commit(fixture.repo, 'release change')

    expect(() => runBackport(fixture, mergeSha, 1)).toThrow(
      /conflicts with the active release branch[\s\S]*Unmerged paths:\napp\.txt/
    )
    expect(fs.readFileSync(path.join(fixture.repo, 'app.txt'), 'utf8')).toBe('setting=release\n')
    expect(git(fixture.repo, 'status', '--porcelain')).toBe('')
  })

  it('rejects a symbolic link before release metadata can be updated', () => {
    const fixture = createGitFixture()
    const base = git(fixture.repo, 'rev-parse', 'HEAD')
    // Stage the symlink at the index level instead of fs.symlinkSync: creating a
    // real symlink on Windows requires developer mode, and Git for Windows only
    // records mode 120000 when core.symlinks was enabled at init time.
    const linkBlob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: fixture.repo,
      encoding: 'utf8',
      input: 'app.txt'
    }).trim()
    git(fixture.repo, 'update-index', '--add', '--cacheinfo', `120000,${linkBlob},linked.txt`)
    // No 'git add .' here: it would stage the missing worktree file as a deletion
    // and drop the cacheinfo entry before it reaches the tree.
    git(fixture.repo, 'commit', '-m', 'add linked file')
    const mergeSha = git(fixture.repo, 'rev-parse', 'HEAD')
    markOriginMain(fixture.repo, mergeSha)
    git(fixture.repo, 'checkout', '-b', 'release', base)

    expect(() => runBackport(fixture, mergeSha, 1)).toThrow('Cannot backport a symbolic link or gitlink')
    expect(fs.existsSync(path.join(fixture.repo, 'linked.txt'))).toBe(false)
    expect(git(fixture.repo, 'status', '--porcelain')).toBe('')
  })

  it('rejects an executable mode before release metadata can be updated', () => {
    const fixture = createGitFixture()
    const base = git(fixture.repo, 'rev-parse', 'HEAD')
    write(fixture.repo, 'script.sh', '#!/bin/sh\n')
    // fs.chmodSync alone cannot set the exec bit on Windows; flip it in the
    // index (the tree is what prepareBackport inspects) so the mode 100755
    // entry exists on every platform.
    fs.chmodSync(path.join(fixture.repo, 'script.sh'), 0o755)
    git(fixture.repo, 'add', 'script.sh')
    git(fixture.repo, 'update-index', '--chmod=+x', 'script.sh')
    git(fixture.repo, 'commit', '-m', 'add executable')
    const mergeSha = git(fixture.repo, 'rev-parse', 'HEAD')
    markOriginMain(fixture.repo, mergeSha)
    git(fixture.repo, 'checkout', '-b', 'release', base)

    expect(() => runBackport(fixture, mergeSha, 1)).toThrow('Cannot backport a file mode change')
    expect(fs.existsSync(path.join(fixture.repo, 'script.sh'))).toBe(false)
    expect(git(fixture.repo, 'status', '--porcelain')).toBe('')
  })

  it('rejects a gitlink before release metadata can be updated', () => {
    const fixture = createGitFixture()
    const base = git(fixture.repo, 'rev-parse', 'HEAD')
    git(fixture.repo, 'update-index', '--add', '--cacheinfo', `160000,${base},vendor`)
    git(fixture.repo, 'commit', '-m', 'add gitlink')
    const mergeSha = git(fixture.repo, 'rev-parse', 'HEAD')
    markOriginMain(fixture.repo, mergeSha)
    git(fixture.repo, 'checkout', '-b', 'release', base)

    expect(() => runBackport(fixture, mergeSha, 1)).toThrow('Cannot backport a symbolic link or gitlink')
    expect(git(fixture.repo, 'status', '--porcelain')).toBe('')
  })

  it('rejects an existing-file mode change before release metadata can be updated', () => {
    const fixture = createGitFixture()
    const base = git(fixture.repo, 'rev-parse', 'HEAD')
    git(fixture.repo, 'config', 'core.filemode', 'true')
    fs.chmodSync(path.join(fixture.repo, 'app.txt'), 0o755)
    git(fixture.repo, 'update-index', '--chmod=+x', 'app.txt')
    git(fixture.repo, 'commit', '-m', 'make app executable')
    const mergeSha = git(fixture.repo, 'rev-parse', 'HEAD')
    // The exec bit now lives in the committed tree, which is what prepareBackport
    // diffs. Relax core.filemode so the Windows worktree (fs.chmodSync is a no-op
    // there) does not look dirty and block the checkout below.
    git(fixture.repo, 'config', 'core.filemode', 'false')
    markOriginMain(fixture.repo, mergeSha)
    git(fixture.repo, 'checkout', '-b', 'release', base)

    expect(() => runBackport(fixture, mergeSha, 1)).toThrow('Cannot backport a file mode change')
    expect(git(fixture.repo, 'status', '--porcelain')).toBe('')
  })
})

function hotfixBody(english: string, chinese: string): string {
  return `\`\`\`release-note
<!--LANG:en-->
${english}
<!--LANG:zh-CN-->
${chinese}
<!--LANG:END-->
\`\`\``
}

const HOTFIX_BODY = hotfixBody('[Chat] Fix messages disappearing after restart.', '[聊天] 修复重启后消息消失的问题。')

function releaseNotes(version: string, item: string): string {
  return `<!--LANG:en-->
Cherry Studio ${version} - Test Release

🐛 Bug Fixes
- [Chat] ${item}

<!--LANG:zh-CN-->
Cherry Studio ${version} - 测试版本

🐛 问题修复
- [聊天] ${item}
<!--LANG:END-->`
}

function builderYaml(notes: string, extra = ''): string {
  const indented = notes
    .split('\n')
    .map((line) => (line ? `    ${line}` : ''))
    .join('\n')
  return `appId: example.app\n${extra}releaseInfo:\n  releaseNotes: |\n${indented}\n`
}

describe('hotfix release notes', () => {
  it.each(['--check', ''])('warns and skips a single-language note during hotfix processing (%s)', (mode) => {
    const { repo } = createGitFixture()
    write(repo, 'package.json', JSON.stringify({ version: '1.0.0' }))
    const script = path.resolve(import.meta.dirname, '../release/hotfix-release-notes.js')
    const result = spawnSync(process.execPath, mode ? [script, mode] : [script], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, RUNNER_TEMP: repo, PR_BODY: '```release-note\nFix missing translations.\n```' }
    })

    expect(result.status).toBe(0)
    expect(result.stderr).toContain('::warning::Skipping hotfix release note')
    expect(fs.existsSync(path.join(repo, 'backport-failure-message'))).toBe(false)
  })

  it('accepts an optional bilingual note for an automatically backported hotfix', () => {
    expect(extractHotfixReleaseNote(HOTFIX_BODY)).toEqual({
      english: '[Chat] Fix messages disappearing after restart.',
      chinese: '[聊天] 修复重启后消息消失的问题。'
    })
    expect(extractHotfixReleaseNote('```release-note\nNONE\n```')).toBeNull()
    expect(extractHotfixReleaseNote('No release note for this internal fix.')).toBeNull()
    expect(() => extractHotfixReleaseNote(`${HOTFIX_BODY}\n\n${HOTFIX_BODY}`)).toThrow('at most one release-note block')
  })

  it('ignores an inline release-note opener inside a shell example', () => {
    const body = ['```sh', '# Example opener: ```release-note', '```'].join('\n')
    expect(extractHotfixReleaseNote(body)).toBeNull()
  })

  it.each(['\n', '\r\n'])('rejects an empty hotfix note fence with line ending %j', (newline) => {
    const body = ['```release-note', '```'].join(newline)
    expect(() => extractHotfixReleaseNote(body)).toThrow('exact English and Chinese language markers')
  })

  it('requires Chinese content in a provided Chinese description', () => {
    expect(() => extractHotfixReleaseNote(hotfixBody('[Chat] Fix the issue.', '[Chat] Fix the issue.'))).toThrow(
      'must contain Chinese content'
    )
  })

  it.each([
    HOTFIX_BODY.replace('<!--LANG:en-->', 'Unexpected preface\n<!--LANG:en-->'),
    HOTFIX_BODY.replace('<!--LANG:END-->', '<!--LANG:END-->\nUnexpected suffix')
  ])('rejects text outside the hotfix language-marker span', (body) => {
    expect(() => extractHotfixReleaseNote(body)).toThrow('exact English and Chinese language markers')
  })

  it.each([
    ['a missing component', 'Fix messages disappearing after restart.', '[聊天] 修复重启后消息消失的问题。'],
    [
      'multiple English lines',
      '[Chat] Fix messages disappearing after restart.\n[Chat] Fix another issue.',
      '[聊天] 修复重启后消息消失的问题。'
    ],
    ['a Markdown bullet prefix', '- [Chat] Fix messages disappearing.', '[聊天] 修复消息消失的问题。'],
    ['an empty component', '[] Fix messages disappearing.', '[聊天] 修复消息消失的问题。'],
    ['a missing Chinese component', '[Chat] Fix messages disappearing.', '修复消息消失的问题。'],
    [
      'multiple Chinese lines',
      '[Chat] Fix messages disappearing.',
      '[聊天] 修复消息消失的问题。\n[聊天] 修复另一个问题。'
    ],
    ['a Chinese Markdown bullet prefix', '[Chat] Fix messages disappearing.', '- [聊天] 修复消息消失的问题。'],
    ['an empty Chinese component', '[Chat] Fix messages disappearing.', '[] 修复消息消失的问题。']
  ])('rejects hotfix notes with %s', (_case, english, chinese) => {
    expect(() => extractHotfixReleaseNote(hotfixBody(english, chinese))).toThrow('one [Component] release-note line')
  })

  it.each(['\n', '', '\nextraMetadata:\n  cherryEdition: global\n'])(
    'adds hotfix notes idempotently while keeping valid YAML formatting (suffix %j)',
    (suffix) => {
      const fixture = createGitFixture()
      const notes = releaseNotes('1.0.0', 'Existing fix.')
      const builderPath = path.join(fixture.repo, 'electron-builder.yml')
      const historyPath = path.join(fixture.repo, 'release-history.json')
      write(fixture.repo, 'electron-builder.yml', builderYaml(notes).trimEnd() + suffix)
      write(
        fixture.repo,
        'release-history.json',
        `${JSON.stringify([{ version: '1.0.0', releaseNotes: notes }], null, 2)}\n`
      )

      updateHotfixReleaseMetadata({ builderPath, historyPath, prBody: HOTFIX_BODY, version: '1.0.0' })
      const firstUpdate = fs.readFileSync(builderPath, 'utf8')
      expect(firstUpdate.endsWith('\n')).toBe(true)
      if (suffix.includes('extraMetadata')) {
        expect(parse(firstUpdate).extraMetadata).toEqual({ cherryEdition: 'global' })
      }
      updateHotfixReleaseMetadata({ builderPath, historyPath, prBody: HOTFIX_BODY, version: '1.0.0' })
      expect(fs.readFileSync(builderPath, 'utf8')).toBe(firstUpdate)

      const updatedNotes = readBuilderReleaseNotes(fs.readFileSync(builderPath, 'utf8')).releaseNotes
      expect(updatedNotes.match(/Fix messages disappearing/g)).toHaveLength(1)
      expect(updatedNotes.match(/修复重启后消息消失/g)).toHaveLength(1)
      expect(JSON.parse(fs.readFileSync(historyPath, 'utf8'))[0].releaseNotes).toBe(updatedNotes)
    }
  )

  it.each(['```release-note\nNONE\n```', 'No release note block.'])(
    'leaves release metadata unchanged when no hotfix note is provided',
    (prBody) => {
      const fixture = createGitFixture()
      const notes = releaseNotes('1.0.0', 'Existing fix.')
      const builderPath = path.join(fixture.repo, 'electron-builder.yml')
      const historyPath = path.join(fixture.repo, 'release-history.json')
      const builder = builderYaml(notes)
      const history = `${JSON.stringify([{ version: '1.0.0', releaseNotes: notes }], null, 2)}\n`
      write(fixture.repo, 'electron-builder.yml', builder)
      write(fixture.repo, 'release-history.json', history)

      expect(updateHotfixReleaseMetadata({ builderPath, historyPath, prBody, version: '1.0.0' })).toBeNull()
      expect(fs.readFileSync(builderPath, 'utf8')).toBe(builder)
      expect(fs.readFileSync(historyPath, 'utf8')).toBe(history)
    }
  )

  it('inserts a missing bug-fix category before later release-note categories', () => {
    const fixture = createGitFixture()
    const notes = releaseNotes('1.0.0', 'Existing fix.')
      .replace('🐛 Bug Fixes\n- [Chat] Existing fix.', '💄 Improvements\n- [Chat] Existing improvement.')
      .replace('🐛 问题修复\n- [聊天] Existing fix.', '💄 改进\n- [聊天] 现有改进。')
    const builderPath = path.join(fixture.repo, 'electron-builder.yml')
    const historyPath = path.join(fixture.repo, 'release-history.json')
    write(fixture.repo, 'electron-builder.yml', builderYaml(notes))
    write(
      fixture.repo,
      'release-history.json',
      `${JSON.stringify([{ version: '1.0.0', releaseNotes: notes }], null, 2)}\n`
    )

    updateHotfixReleaseMetadata({ builderPath, historyPath, prBody: HOTFIX_BODY, version: '1.0.0' })

    const updatedNotes = readBuilderReleaseNotes(fs.readFileSync(builderPath, 'utf8')).releaseNotes
    expect(updatedNotes.indexOf('🐛 Bug Fixes')).toBeLessThan(updatedNotes.indexOf('💄 Improvements'))
    expect(updatedNotes.indexOf('🐛 问题修复')).toBeLessThan(updatedNotes.indexOf('💄 改进'))
  })
})

function createPreparedReleaseFixture(targetVersion = '1.1.0', baseVersion = '1.0.0'): GitFixture {
  const fixture = createGitFixture()
  const oldNotes = releaseNotes(baseVersion, 'Old fix.')
  write(fixture.repo, 'package.json', `${JSON.stringify({ name: 'release-test', version: baseVersion }, null, 2)}\n`)
  write(fixture.repo, 'electron-builder.yml', builderYaml(oldNotes))
  write(
    fixture.repo,
    'resources/cherry-studio/release-history.json',
    `${JSON.stringify([{ version: baseVersion, releaseNotes: oldNotes }], null, 2)}\n`
  )
  commit(fixture.repo, 'release metadata baseline')

  const newNotes = releaseNotes(targetVersion, 'New fix.')
  write(fixture.repo, 'package.json', `${JSON.stringify({ name: 'release-test', version: targetVersion }, null, 2)}\n`)
  write(fixture.repo, 'electron-builder.yml', builderYaml(newNotes))
  if (!targetVersion.includes('-')) {
    write(
      fixture.repo,
      'resources/cherry-studio/release-history.json',
      `${JSON.stringify(
        [
          { version: targetVersion, releaseNotes: newNotes },
          { version: baseVersion, releaseNotes: oldNotes }
        ],
        null,
        2
      )}\n`
    )
  }
  return fixture
}

describe('release history synchronization', () => {
  function syncFixture(targetVersion: string): GitFixture {
    const fixture = createPreparedReleaseFixture(targetVersion)
    const historyPath = path.join(fixture.repo, 'resources/cherry-studio/release-history.json')
    git(fixture.repo, 'checkout', '--', 'resources/cherry-studio/release-history.json')
    syncReleaseHistory({
      builderPath: path.join(fixture.repo, 'electron-builder.yml'),
      historyPath,
      version: targetVersion
    })
    return fixture
  }

  it('derives a stable history entry that satisfies the byte-exact validator', () => {
    const fixture = syncFixture('1.1.0')
    expect(() => validatePreparedRelease({ cwd: fixture.repo, targetVersion: '1.1.0' })).not.toThrow()
    const history = JSON.parse(
      fs.readFileSync(path.join(fixture.repo, 'resources/cherry-studio/release-history.json'), 'utf8')
    )
    expect(history.map((entry: { version: string }) => entry.version)).toEqual(['1.1.0', '1.0.0'])
  })

  it('replaces an existing entry for the same version instead of duplicating it', () => {
    const fixture = syncFixture('1.1.0')
    const historyPath = path.join(fixture.repo, 'resources/cherry-studio/release-history.json')
    const before = fs.readFileSync(historyPath, 'utf8')
    syncReleaseHistory({ builderPath: path.join(fixture.repo, 'electron-builder.yml'), historyPath, version: '1.1.0' })
    expect(fs.readFileSync(historyPath, 'utf8')).toBe(before)
  })

  it('leaves release history untouched for a prerelease', () => {
    const fixture = syncFixture('1.1.0-rc.1')
    expect(() => validatePreparedRelease({ cwd: fixture.repo, targetVersion: '1.1.0-rc.1' })).not.toThrow()
  })
})

describe('prepared release validation', () => {
  it('accepts only a version bump, bilingual notes, and the matching stable history entry', () => {
    const fixture = createPreparedReleaseFixture()
    expect(() => validatePreparedRelease({ cwd: fixture.repo, targetVersion: '1.1.0' })).not.toThrow()
  })

  it('rejects unrelated package and electron-builder changes inside the allowed paths', () => {
    const fixture = createPreparedReleaseFixture()
    const manifest = JSON.parse(fs.readFileSync(path.join(fixture.repo, 'package.json'), 'utf8'))
    manifest.name = 'altered'
    write(fixture.repo, 'package.json', `${JSON.stringify(manifest, null, 2)}\n`)
    expect(() => validatePreparedRelease({ cwd: fixture.repo, targetVersion: '1.1.0' })).toThrow(
      'package.json may change only the version field'
    )

    const secondFixture = createPreparedReleaseFixture()
    const builderPath = path.join(secondFixture.repo, 'electron-builder.yml')
    fs.writeFileSync(
      builderPath,
      fs.readFileSync(builderPath, 'utf8').replace('appId: example.app', 'appId: changed.app')
    )
    expect(() => validatePreparedRelease({ cwd: secondFixture.repo, targetVersion: '1.1.0' })).toThrow(
      'electron-builder.yml may change only releaseInfo.releaseNotes'
    )
  })

  it('rejects invalid, non-incrementing, and mismatched package versions', () => {
    const invalidFixture = createPreparedReleaseFixture()
    expect(() => validatePreparedRelease({ cwd: invalidFixture.repo, targetVersion: 'invalid' })).toThrow(
      'Invalid target version'
    )

    const downgradeFixture = createPreparedReleaseFixture()
    expect(() => validatePreparedRelease({ cwd: downgradeFixture.repo, targetVersion: '1.0.0' })).toThrow(
      'must be greater than 1.0.0'
    )

    const mismatchFixture = createPreparedReleaseFixture()
    const packagePath = path.join(mismatchFixture.repo, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(packagePath, 'utf8'))
    manifest.version = '1.2.0'
    write(mismatchFixture.repo, 'package.json', `${JSON.stringify(manifest, null, 2)}\n`)
    expect(() => validatePreparedRelease({ cwd: mismatchFixture.repo, targetVersion: '1.1.0' })).toThrow(
      'does not match 1.1.0'
    )
  })

  it('uses semantic rather than lexical version ordering', () => {
    const upgradeFixture = createPreparedReleaseFixture('1.10.0', '1.9.0')
    expect(() => validatePreparedRelease({ cwd: upgradeFixture.repo, targetVersion: '1.10.0' })).not.toThrow()

    const downgradeFixture = createPreparedReleaseFixture('1.9.0', '1.10.0')
    expect(() => validatePreparedRelease({ cwd: downgradeFixture.repo, targetVersion: '1.9.0' })).toThrow(
      'must be greater than 1.10.0'
    )
  })

  it('rejects missing or duplicate language markers', () => {
    const missingMarkerFixture = createPreparedReleaseFixture()
    const missingMarkerBuilder = path.join(missingMarkerFixture.repo, 'electron-builder.yml')
    fs.writeFileSync(
      missingMarkerBuilder,
      fs.readFileSync(missingMarkerBuilder, 'utf8').replace('<!--LANG:zh-CN-->', '<!--LANG:missing-->')
    )
    expect(() => validatePreparedRelease({ cwd: missingMarkerFixture.repo, targetVersion: '1.1.0' })).toThrow(
      'one ordered set of bilingual markers'
    )

    const duplicateMarkerFixture = createPreparedReleaseFixture()
    const duplicateMarkerBuilder = path.join(duplicateMarkerFixture.repo, 'electron-builder.yml')
    fs.writeFileSync(
      duplicateMarkerBuilder,
      fs
        .readFileSync(duplicateMarkerBuilder, 'utf8')
        .replace('<!--LANG:zh-CN-->', '<!--LANG:en-->\n    <!--LANG:zh-CN-->')
    )
    expect(() => validatePreparedRelease({ cwd: duplicateMarkerFixture.repo, targetVersion: '1.1.0' })).toThrow(
      'one ordered set of bilingual markers'
    )
  })

  it('accepts release-note presentation variations while requiring both language sections', () => {
    const flexibleFixture = createPreparedReleaseFixture()
    const flexibleNotes = `Release announcement\n${releaseNotes('1.0.0', 'New fix.')}\nRead more on the website.`
    write(flexibleFixture.repo, 'electron-builder.yml', builderYaml(flexibleNotes))
    const historyPath = path.join(flexibleFixture.repo, 'resources/cherry-studio/release-history.json')
    const history = JSON.parse(fs.readFileSync(historyPath, 'utf8'))
    history[0].releaseNotes = flexibleNotes
    write(flexibleFixture.repo, 'resources/cherry-studio/release-history.json', `${JSON.stringify(history, null, 2)}\n`)

    expect(() => validatePreparedRelease({ cwd: flexibleFixture.repo, targetVersion: '1.1.0' })).not.toThrow()

    const emptySectionFixture = createPreparedReleaseFixture()
    write(
      emptySectionFixture.repo,
      'electron-builder.yml',
      builderYaml('<!--LANG:en-->\n\n<!--LANG:zh-CN-->\n中文说明\n<!--LANG:END-->')
    )
    expect(() => validatePreparedRelease({ cwd: emptySectionFixture.repo, targetVersion: '1.1.0' })).toThrow(
      'non-empty English and Chinese sections'
    )
  })

  it('rejects mismatched or discarded stable release history', () => {
    const mismatchedNotesFixture = createPreparedReleaseFixture()
    const mismatchedHistoryPath = path.join(mismatchedNotesFixture.repo, 'resources/cherry-studio/release-history.json')
    const mismatchedHistory = JSON.parse(fs.readFileSync(mismatchedHistoryPath, 'utf8'))
    mismatchedHistory[0].releaseNotes = 'different notes'
    fs.writeFileSync(mismatchedHistoryPath, `${JSON.stringify(mismatchedHistory, null, 2)}\n`)
    expect(() => validatePreparedRelease({ cwd: mismatchedNotesFixture.repo, targetVersion: '1.1.0' })).toThrow(
      'must exactly match electron-builder.yml'
    )

    const discardedHistoryFixture = createPreparedReleaseFixture()
    const discardedHistoryPath = path.join(discardedHistoryFixture.repo, 'resources/cherry-studio/release-history.json')
    const discardedHistory = JSON.parse(fs.readFileSync(discardedHistoryPath, 'utf8'))
    fs.writeFileSync(discardedHistoryPath, `${JSON.stringify([discardedHistory[0]], null, 2)}\n`)
    expect(() => validatePreparedRelease({ cwd: discardedHistoryFixture.repo, targetVersion: '1.1.0' })).toThrow(
      'must preserve existing release history entries'
    )
  })

  it('rejects release-history changes for prereleases', () => {
    const fixture = createPreparedReleaseFixture('1.1.0-rc.1')
    const historyPath = path.join(fixture.repo, 'resources/cherry-studio/release-history.json')
    const history = JSON.parse(fs.readFileSync(historyPath, 'utf8'))
    history.unshift({ version: '1.1.0-rc.1', releaseNotes: 'unexpected' })
    write(fixture.repo, 'resources/cherry-studio/release-history.json', `${JSON.stringify(history, null, 2)}\n`)

    expect(() => validatePreparedRelease({ cwd: fixture.repo, targetVersion: '1.1.0-rc.1' })).toThrow(
      'unexpected set of source files'
    )
  })

  it('accepts prerelease preparation when release history stays unchanged', () => {
    const fixture = createPreparedReleaseFixture('1.1.0-rc.1')
    expect(() => validatePreparedRelease({ cwd: fixture.repo, targetVersion: '1.1.0-rc.1' })).not.toThrow()
  })

  it('revalidates prepared metadata after the trusted product manifest is generated', () => {
    const fixture = createPreparedReleaseFixture()
    write(fixture.repo, 'resources/builtin-agents/cherry-assistant/product-manifest.json', '{"version":"1.1.0"}\n')

    expect(() =>
      validatePreparedRelease({ cwd: fixture.repo, includeGeneratedManifest: true, targetVersion: '1.1.0' })
    ).not.toThrow()
  })
})

describe('release preparation state', () => {
  it('rejects an existing target release without blocking unrelated drafts', () => {
    const unrelatedDraft = { draft: true, tag_name: 'v1.1.0' }

    expect(() => validatePreparationState({ releasePages: [[unrelatedDraft]], tag: 'v1.2.0' })).not.toThrow()
    expect(() =>
      validatePreparationState({ releasePages: [[unrelatedDraft, { draft: true, tag_name: 'v1.2.0' }]], tag: 'v1.2.0' })
    ).toThrow('Release v1.2.0 already exists')
  })

  it('reads the release list from stdin instead of the process environment', () => {
    const validatorPath = path.resolve(import.meta.dirname, '../release/validate-release-state.js')
    const result = spawnSync(process.execPath, [validatorPath, 'prepare'], {
      encoding: 'utf8',
      env: { ...process.env, RELEASE_PAGES_JSON: '', TAG: 'v1.2.0' },
      input: JSON.stringify([[{ draft: true, tag_name: 'v1.1.0' }]])
    })

    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
  })

  it.each([
    { tag: 'v1.2.0', status: 0, stderr: '' },
    { tag: 'v1.1.0', status: 1, stderr: 'Release v1.1.0 already exists' }
  ])('validates $tag after short pipe reads followed by a large write', ({ tag, status, stderr }) => {
    const validatorPath = path.resolve(import.meta.dirname, '../release/validate-release-state.js')
    const result = spawnSync(
      process.execPath,
      [
        '-e',
        `
          const { spawn } = require('node:child_process')
          const child = spawn(process.execPath, [process.argv[1], 'prepare'], {
            stdio: ['pipe', 'inherit', 'inherit']
          })
          child.on('exit', (code) => { process.exitCode = code ?? 1 })
          child.stdin.on('error', () => { process.exitCode = 1 })
          let writes = 0
          const timer = setInterval(() => {
            child.stdin.write(' '.repeat(4000))
            if (++writes === 24) {
              clearInterval(timer)
              child.stdin.end(' '.repeat(400000) + JSON.stringify([[{ tag_name: 'v1.1.0' }]]))
            }
          }, 5)
        `,
        validatorPath
      ],
      { encoding: 'utf8', env: { ...process.env, TAG: tag }, timeout: 5000 }
    )

    expect(result.error).toBeUndefined()
    expect(result.signal).toBeNull()
    expect(result.status).toBe(status)
    if (stderr) expect(result.stderr).toContain(stderr)
    else expect(result.stderr).toBe('')
  })
})

describe('incremental release draft', () => {
  const sha = 'a'.repeat(40)
  const release = { draft: true, tag_name: 'v2.2.2', target_commitish: sha, assets: [] }

  it.each(['missing', 'draft', 'published'])('initializes only an unpublished %s release', (state) => {
    const workflow = parse(
      fs.readFileSync(path.resolve(import.meta.dirname, '../../.github/workflows/release.yml'), 'utf8')
    )
    const step = workflow.jobs.prepare.steps.find((entry: { id?: string }) => entry.id === 'draft')
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-draft-'))
    roots.push(root)
    const result = spawnSync(
      'bash',
      [
        '-e',
        '-o',
        'pipefail',
        '-c',
        `
      gh() {
        case "$*" in
          *--paginate*) printf '%s' "$RELEASE_PAGES" ;;
          *) cp draft.json mutation.json; printf '{"id":7}' ;;
        esac
      }
      python() { touch claimed; }
      ${step.run}
    `
      ],
      {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          TAG: 'v2.2.2',
          RELEASE_SHA: sha,
          RUNNER_TEMP: '.',
          GITHUB_OUTPUT: 'output',
          GITHUB_REPOSITORY: 'test/release',
          RELEASE_PAGES: JSON.stringify([
            state === 'missing' ? [] : [{ ...release, id: 7, draft: state !== 'published' }]
          ])
        }
      }
    )
    expect(result.status === 0, result.stderr).toBe(state !== 'published')
    expect(fs.existsSync(path.join(root, 'claimed'))).toBe(state !== 'published')
    if (state === 'published') {
      expect(fs.existsSync(path.join(root, 'mutation.json'))).toBe(false)
    } else {
      expect(JSON.parse(fs.readFileSync(path.join(root, 'mutation.json'), 'utf8'))).toMatchObject({
        tag_name: 'v2.2.2',
        target_commitish: sha,
        draft: true,
        prerelease: false
      })
      expect(fs.readFileSync(path.join(root, 'output'), 'utf8')).toBe('id=7\n')
    }
  })

  it('accepts an empty owned draft for target uploads, but not as a complete build', () => {
    const state = { release, branchSha: sha, tag: 'v2.2.2', workflowSha: sha }
    expect(() => validateDraftUpload(state)).not.toThrow()
    expect(() => validateBuildCompletion(state)).toThrow('has no artifacts')
    expect(() => validateDraftUpload({ ...state, release: { ...release, draft: false } })).toThrow('published')
    expect(() => validateDraftUpload({ ...state, branchSha: 'b'.repeat(40) })).toThrow('moved away')
    expect(() => validateDraftUpload({ ...state, release: { ...release, target_commitish: 'b'.repeat(40) } })).toThrow(
      'does not target'
    )
  })

  it('requires exactly the complete Global inventory and shared history before draft readiness', () => {
    const files = {
      'global/windows/app.exe': { size: 42 },
      'global/mac/app.dmg': { size: 12 },
      'common/release-history.json': { size: 7 },
      'cn/windows/CN.exe': { size: 30 }
    }
    const assets = [
      { name: 'app.exe', size: 42 },
      { name: 'app.dmg', size: 12 },
      { name: 'release-history.json', size: 7 }
    ]
    expect(() => validateDraftArtifacts({ release: { assets }, files })).not.toThrow()
    expect(() =>
      validateDraftArtifacts({
        release: { assets },
        files: { ...files, 'global/linux/app.exe': { size: 42 } }
      })
    ).toThrow('do not match')
    for (const incomplete of [
      assets.slice(1),
      [...assets, { name: 'CN.exe', size: 30 }],
      [{ name: 'app.exe', size: 41 }, ...assets.slice(1)],
      [assets[0], assets[0], assets[2]]
    ]) {
      expect(() => validateDraftArtifacts({ release: { assets: incomplete }, files })).toThrow('do not match')
    }
  })

  it('rejects dual-package sources before building either release or preview bundles', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'single-package-source-'))
    roots.push(root)
    const bundleScript = path.resolve('scripts/release/js-bundle.js')
    for (const source of ['release-source', 'preview-source']) {
      const check = () =>
        execFileSync(process.execPath, [bundleScript, 'check-source', source], { cwd: root, stdio: 'pipe' })
      write(root, `${source}/package.json`, JSON.stringify({ scripts: { 'build:release': 'build' } }))
      expect(check).not.toThrow()
      write(
        root,
        `${source}/package.json`,
        JSON.stringify({ scripts: { 'build:release': 'build', 'build:release:cn': 'build-cn' } })
      )
      expect(check).toThrow('Release source must support single-package desktop builds')
    }
  })

  it('starts platform packaging from the single validated source bundle', () => {
    const workflow = parse(
      fs.readFileSync(path.resolve(import.meta.dirname, '../../.github/workflows/release.yml'), 'utf8')
    )
    expect(workflow.jobs.release.needs).toEqual(['prepare', 'bundle'])
    expect(workflow.jobs.release.strategy.matrix).toHaveProperty('target')
    expect(workflow.jobs.release.strategy.matrix).not.toHaveProperty('edition')
    expect(workflow.jobs).not.toHaveProperty('release-cn')
    const target = parse(
      fs.readFileSync(path.resolve(import.meta.dirname, '../../.github/workflows/release-target.yml'), 'utf8')
    )
    expect(target.jobs.package.permissions.contents).toBe('read')
    expect(target.jobs['upload-draft'].needs).toBe('package')
    expect(target.jobs['upload-draft'].permissions.contents).toBe('write')
    expect(target.jobs['upload-draft'].concurrency).toEqual({
      group: 'release-state',
      'cancel-in-progress': false,
      queue: 'max'
    })
  })
})

describe('release publication state', () => {
  const workflowSha = 'a'.repeat(40)
  const controlSha = 'c'.repeat(40)
  const expectedBuildTitle = `Release build all release/v1.2.0 @ ${workflowSha}`
  const successfulBuild = {
    conclusion: null,
    display_title: expectedBuildTitle,
    event: 'workflow_dispatch',
    head_sha: controlSha,
    head_branch: 'main',
    path: '.github/workflows/release.yml',
    status: 'in_progress'
  }
  const successfulJobs = Object.fromEntries(
    parse(
      fs.readFileSync(path.resolve(import.meta.dirname, '../../.github/workflows/release.yml'), 'utf8')
    ).jobs.publish.needs.map((job: string) => [job, { result: 'success' }])
  )
  const draftRelease = {
    assets: [{ id: 1 }],
    body: 'Release notes',
    draft: true,
    tag_name: 'v1.2.0',
    target_commitish: workflowSha
  }

  it('builds a compact release page with user downloads and generated changes', () => {
    const builderContent = [
      'releaseInfo:',
      '  releaseNotes: |',
      '    <!--LANG:en-->',
      '    English notes',
      '    <!--LANG:zh-CN-->',
      '    中文说明',
      '    <!--LANG:END-->',
      ''
    ].join('\n')

    const body = composeReleaseBody({
      builderContent,
      generatedNotes: "## What's Changed\n- Fix one\n\n## New Contributors\n- @new",
      productName: 'Cherry Studio',
      repository: 'CherryHQ/cherry-studio',
      tag: 'v1.2.0'
    })

    expect(body).toContain('## Downloads (v1.2.0)')
    expect(body.match(/^\| (Windows|macOS|Linux) \|/gm)).toHaveLength(6)
    expect(body.match(/https:\/\/github\.com\/CherryHQ\/cherry-studio\/releases\/download\/v1\.2\.0\//g)).toHaveLength(
      14
    )
    expect(body).toContain(
      '[Installer](https://github.com/CherryHQ/cherry-studio/releases/download/v1.2.0/Cherry-Studio-1.2.0-win-x64-setup.exe)'
    )
    expect(body).toContain(
      '[RPM](https://github.com/CherryHQ/cherry-studio/releases/download/v1.2.0/Cherry-Studio-1.2.0-linux-arm64.rpm)'
    )
    expect(body).not.toMatch(/\.(?:blockmap|ya?ml|json)\)/)
    expect(body).toContain('<summary>Release Notes</summary>\n\nEnglish notes\n\n</details>')
    expect(body).toContain('| Platform | Architecture | Download |\n| --- | --- | --- |')
    expect(body).not.toMatch(/下载|发布说明|简体中文|中文说明|China Edition|Cherry-Studio-CN-/)
    expect(body.indexOf('| macOS | Apple silicon (arm64) |')).toBeLessThan(body.indexOf('| macOS | Intel (x64) |'))
    expect(body).not.toContain('<!--LANG:')
    expect(body).not.toContain('## Release Notes')
    expect(body.match(/<summary>/g)).toHaveLength(1)
    expect(body).toContain("</details>\n\n## What's Changed")
    expect(body.indexOf('<summary>Release Notes</summary>')).toBeLessThan(body.indexOf("## What's Changed"))
    expect(body).toContain("## What's Changed\n- Fix one\n\n## New Contributors\n- @new\n")

    const bodyWithoutChanges = composeReleaseBody({
      builderContent,
      generatedNotes: '',
      productName: 'Cherry Studio',
      repository: 'CherryHQ/cherry-studio',
      tag: 'v1.2.0'
    })
    expect(bodyWithoutChanges.trim()).toBe(body.split("\n\n## What's Changed")[0])
    expect(bodyWithoutChanges).not.toContain("## What's Changed")
    expect(bodyWithoutChanges).toContain('<summary>Release Notes</summary>\n\nEnglish notes\n\n</details>')
  })

  it('keeps downloads, curated notes and contributor credits when generated changes overflow the draft', () => {
    const contributors = '## New Contributors\n* @new made their first contribution'
    const link = '**Full Changelog**: https://github.com/CherryHQ/cherry-studio/compare/v1.1.0...v1.2.0'
    const body = composeReleaseBody({
      previousTag: 'v1.1.0',
      builderContent: builderYaml(releaseNotes('1.2.0', 'Curated fix')),
      generatedNotes: `## What's Changed\n${'* Fix by @author\n'.repeat(8000)}\n${contributors}\n\n${link}`,
      productName: 'Cherry Studio',
      repository: 'CherryHQ/cherry-studio',
      tag: 'v1.2.0'
    })

    expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThanOrEqual(64 * 1024)
    expect(body).toContain('## Downloads (v1.2.0)')
    expect(body).toContain('Curated fix')
    expect(body).toContain(contributors)
    expect(body).toContain(link)
  })

  it('links the selected release range when contributor credits alone exceed the byte budget', () => {
    const body = composeReleaseBody({
      builderContent: builderYaml(releaseNotes('1.2.0', 'Curated fix')),
      generatedNotes: `## New Contributors\n${'贡献者'.repeat(8000)}`,
      productName: 'Cherry Studio',
      repository: 'CherryHQ/cherry-studio',
      previousTag: 'v1.1.0',
      tag: 'v1.2.0'
    })

    expect(body).not.toContain('## New Contributors')
    expect(body).toContain('https://github.com/CherryHQ/cherry-studio/compare/v1.1.0...v1.2.0')
  })

  it.each([
    ['a missing Chinese marker', '<!--LANG:en-->\nEnglish notes\n<!--LANG:END-->', 'bilingual markers'],
    [
      'an empty English section',
      '<!--LANG:en-->\n\n<!--LANG:zh-CN-->\n中文说明\n<!--LANG:END-->',
      'non-empty English and Chinese sections'
    ]
  ])('rejects a release body with %s', (_case, notes, error) => {
    expect(() =>
      composeReleaseBody({
        builderContent: builderYaml(notes),
        generatedNotes: '',
        productName: 'Cherry Studio',
        repository: 'CherryHQ/cherry-studio',
        tag: 'v1.2.0'
      })
    ).toThrow(error)
  })

  it('accepts only an exact-head all-platform build with artifacts and no open release pull request', () => {
    expect(() =>
      validatePublishState({
        controlSha,
        branchSha: workflowSha,
        buildRun: successfulBuild,
        expectedBuildTitle,
        jobResults: successfulJobs,
        openReleasePullRequests: '',
        pendingHotfixes: '',
        release: draftRelease,
        tag: 'v1.2.0',
        tagSha: workflowSha,
        workflowSha
      })
    ).not.toThrow()
  })

  it.each([
    ['a missing release', null, workflowSha, workflowSha, '', '', successfulBuild, 'must exist and still be a draft'],
    [
      'a published release',
      { ...draftRelease, draft: false },
      workflowSha,
      workflowSha,
      '',
      '',
      successfulBuild,
      'must exist and still be a draft'
    ],
    [
      'a mismatched tag',
      draftRelease,
      'b'.repeat(40),
      workflowSha,
      '',
      '',
      successfulBuild,
      'Tag, release branch, and selected workflow commit must be identical'
    ],
    [
      'a mismatched release target',
      { ...draftRelease, target_commitish: 'b'.repeat(40) },
      workflowSha,
      workflowSha,
      '',
      '',
      successfulBuild,
      'does not target'
    ],
    [
      'a mismatched branch',
      draftRelease,
      workflowSha,
      'b'.repeat(40),
      '',
      '',
      successfulBuild,
      'Tag, release branch, and selected workflow commit must be identical'
    ],
    [
      'an open release pull request',
      draftRelease,
      workflowSha,
      workflowSha,
      'https://example.test/pr',
      '',
      successfulBuild,
      'Release branch still has open pull requests'
    ],
    [
      'a pending merged hotfix',
      draftRelease,
      workflowSha,
      workflowSha,
      '',
      'https://example.test/hotfix',
      successfulBuild,
      'Merged hotfix pull requests are still waiting for this release'
    ],
    [
      'a missing build',
      draftRelease,
      workflowSha,
      workflowSha,
      '',
      '',
      null,
      'No successful all-platform Release build exists'
    ],
    [
      'a wrong build title',
      draftRelease,
      workflowSha,
      workflowSha,
      '',
      '',
      { ...successfulBuild, display_title: 'wrong' },
      'No successful all-platform Release build exists'
    ],
    [
      'a release-branch-controlled build',
      draftRelease,
      workflowSha,
      workflowSha,
      '',
      '',
      { ...successfulBuild, head_branch: 'release/v1.2.0' },
      'No successful all-platform Release build exists'
    ],
    [
      'a stale build',
      draftRelease,
      workflowSha,
      workflowSha,
      '',
      '',
      { ...successfulBuild, head_sha: 'b'.repeat(40) },
      'No successful all-platform Release build exists'
    ],
    [
      'a non-dispatch build',
      draftRelease,
      workflowSha,
      workflowSha,
      '',
      '',
      { ...successfulBuild, event: 'push' },
      'No successful all-platform Release build exists'
    ],
    [
      'a draft without artifacts',
      { ...draftRelease, assets: [] },
      workflowSha,
      workflowSha,
      '',
      '',
      successfulBuild,
      'has no artifacts'
    ],
    [
      'a draft without release notes',
      { ...draftRelease, body: '' },
      workflowSha,
      workflowSha,
      '',
      '',
      successfulBuild,
      'has no release notes'
    ]
  ])(
    'rejects publication with %s',
    (_case, release, tagSha, branchSha, openReleasePullRequests, pendingHotfixes, buildRun, expectedError) => {
      expect(() =>
        validatePublishState({
          controlSha,
          branchSha,
          buildRun,
          expectedBuildTitle,
          jobResults: successfulJobs,
          openReleasePullRequests,
          pendingHotfixes,
          release,
          tag: 'v1.2.0',
          tagSha,
          workflowSha
        })
      ).toThrow(expectedError)
    }
  )

  it.each(['prepare', 'finalize-build', 'approve'])('requires successful %s before publication', (job) => {
    for (const result of ['failure', 'cancelled', 'skipped', undefined]) {
      expect(() =>
        validatePublishState({
          controlSha,
          branchSha: workflowSha,
          buildRun: successfulBuild,
          expectedBuildTitle,
          jobResults: { ...successfulJobs, [job]: { result } },
          openReleasePullRequests: '',
          pendingHotfixes: '',
          release: draftRelease,
          tag: 'v1.2.0',
          tagSha: workflowSha,
          workflowSha
        })
      ).toThrow('No successful all-platform Release build exists')
    }
  })

  it('allows all-platform draft movement but restricts single-platform retries to the existing tag', () => {
    expect(() =>
      validateBuildStart({
        branchSha: workflowSha,
        platform: 'all',
        release: null,
        remoteTagSha: '',
        tag: 'v1.2.0',
        workflowSha
      })
    ).not.toThrow()
    expect(() =>
      validateBuildStart({
        branchSha: workflowSha,
        platform: 'all',
        release: draftRelease,
        remoteTagSha: 'b'.repeat(40),
        tag: 'v1.2.0',
        workflowSha
      })
    ).not.toThrow()
    expect(() =>
      validateBuildStart({
        branchSha: workflowSha,
        platform: 'mac',
        release: draftRelease,
        remoteTagSha: workflowSha,
        tag: 'v1.2.0',
        workflowSha
      })
    ).not.toThrow()
    expect(() =>
      validateBuildStart({
        branchSha: workflowSha,
        platform: 'all',
        release: null,
        remoteTagSha: 'b'.repeat(40),
        tag: 'v1.2.0',
        workflowSha
      })
    ).toThrow('exists without a draft release')
    expect(() =>
      validateBuildStart({
        branchSha: workflowSha,
        platform: 'all',
        release: { ...draftRelease, draft: false },
        remoteTagSha: workflowSha,
        tag: 'v1.2.0',
        workflowSha
      })
    ).toThrow('already published')
    expect(() =>
      validateBuildStart({
        branchSha: workflowSha,
        platform: 'linux',
        release: draftRelease,
        remoteTagSha: 'b'.repeat(40),
        tag: 'v1.2.0',
        workflowSha
      })
    ).toThrow('requires an existing draft whose tag already points')
    expect(() =>
      validateBuildStart({
        branchSha: workflowSha,
        platform: 'windows',
        release: null,
        remoteTagSha: workflowSha,
        tag: 'v1.2.0',
        workflowSha
      })
    ).toThrow('requires an existing draft whose tag already points')
    expect(() =>
      validateBuildStart({
        branchSha: 'b'.repeat(40),
        platform: 'all',
        release: draftRelease,
        remoteTagSha: workflowSha,
        tag: 'v1.2.0',
        workflowSha
      })
    ).toThrow('Release branch moved away from selected workflow commit')
    expect(() =>
      validateBuildCompletion({
        branchSha: workflowSha,
        release: { draft: false },
        tag: 'v1.2.0',
        workflowSha
      })
    ).toThrow('refusing any post-publication tag mutation')
    expect(() =>
      validateBuildCompletion({
        branchSha: 'b'.repeat(40),
        release: draftRelease,
        tag: 'v1.2.0',
        workflowSha
      })
    ).toThrow('Release branch moved away from selected workflow commit')
  })
})

describe('release workflow gates', () => {
  const workflowRoot = path.resolve(import.meta.dirname, '../..', '.github/workflows')

  it.skipIf(spawnSync('jq', ['--version']).status !== 0).each([
    ['release/v2.2.2', 0],
    ['main', 1]
  ])('checks the release branch even when %s has a successful run at the same SHA', (branch, status) => {
    const workflow = parse(fs.readFileSync(path.join(workflowRoot, 'release.yml'), 'utf8'))
    const step = workflow.jobs.prepare.steps.find(
      (entry: { name?: string }) => entry.name === 'Verify release commit passed CI'
    )
    const sha = 'a'.repeat(40)
    const result = spawnSync(
      'bash',
      [
        '-e',
        '-o',
        'pipefail',
        '-c',
        `gh() {
          [[ " $* " == *" branch=$RELEASE_BRANCH "* ]] || return 2
          printf '%s' "$CI_RUN"
        }
        ${step.run}`
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          GITHUB_REPOSITORY: 'test/release',
          RELEASE_BRANCH: 'release/v2.2.2',
          RELEASE_SHA: sha,
          CI_RUN: JSON.stringify({
            head_branch: branch,
            head_sha: sha,
            event: 'push',
            status: 'completed',
            conclusion: 'success'
          })
        }
      }
    )
    expect(result.status, result.stderr).toBe(status)
    if (status) expect(result.stderr).toContain('CI result did not match the exact release commit')
  })

  it('publishes npm packages without creating remote tags or GitHub releases', () => {
    const workflow = parse(fs.readFileSync(path.join(workflowRoot, 'release-packages.yml'), 'utf8'))
    const changesets = workflow.jobs.release.steps.find((step: { id?: string }) => step.id === 'changesets')
    const summary = workflow.jobs.release.steps.find((step: { name?: string }) => step.name === 'Publish Summary')
    const manifest = JSON.parse(fs.readFileSync(path.join(workflowRoot, '../../package.json'), 'utf8'))

    expect(changesets.uses).toBe('changesets/action@v2')
    expect(changesets.with).toMatchObject({
      'create-github-releases': false,
      'push-git-tags': false,
      'publish-script': 'pnpm changeset:publish',
      'version-script': 'pnpm changeset:version'
    })
    // Action v2 derives published outputs from CLI git-tag events; --no-git-tag suppresses them.
    expect(manifest.scripts['changeset:publish']).toBe('changeset publish')
    expect(summary.if).toBe("steps.changesets.outputs.published == 'true'")
    expect(summary.env.PUBLISHED_PACKAGES).toBe('${{ steps.changesets.outputs.published-packages }}')
  })

  it('keeps snapshot npm releases independent of Git tags', () => {
    const workflow = parse(fs.readFileSync(path.join(workflowRoot, 'snapshot.yml'), 'utf8'))
    const publish = workflow.jobs.snapshot.steps.find((step: { name?: string }) => step.name === 'Publish Snapshot')

    expect(publish.run).toBe('pnpm changeset publish --tag snapshot --no-git-tag')
  })

  it('resumes only a failed main release with a validated all-platform draft for this commit', () => {
    const { jobs } = parse(fs.readFileSync(path.join(workflowRoot, 'release.yml'), 'utf8'))
    const finalizer = jobs['finalize-build']
    const gate = jobs.prepare.steps.find((step: { name?: string }) => step.name === 'Verify failed all-platform upload')
    const sha = 'a'.repeat(40)
    const run = {
      path: '.github/workflows/release.yml',
      event: 'workflow_dispatch',
      head_branch: 'main',
      display_title: `Release build all release/v1.2.0 @ ${sha}`,
      conclusion: 'failure'
    }
    const check = (source = run, validation = 'success', platform = 'all') =>
      spawnSync(
        'bash',
        [
          '-eo',
          'pipefail',
          '-c',
          `
        gh() {
          case "$*" in
            *runs/200/jobs*) echo "$JOBS" ;;
            *runs/200) echo "$RUN" ;;
            *) return 1 ;;
          esac
        }
        ${gate.run}`
        ],
        {
          env: {
            ...process.env,
            SOURCE_RUN_ID: '200',
            PLATFORM: platform,
            RELEASE_BRANCH: 'release/v1.2.0',
            RELEASE_SHA: sha,
            RUN: JSON.stringify(source),
            JOBS: JSON.stringify({
              jobs: [
                {
                  name: 'Update draft release',
                  conclusion: 'failure',
                  steps: [{ name: 'Validate complete draft inventory', conclusion: validation }]
                }
              ]
            })
          }
        }
      ).status

    expect(check()).toBe(0)
    expect(check({ ...run, head_branch: 'feature' })).not.toBe(0)
    expect(check({ ...run, display_title: run.display_title.replace(sha, 'b'.repeat(40)) })).not.toBe(0)
    expect(check(run, 'failure')).not.toBe(0)
    expect(check(run, 'success', 'mac')).not.toBe(0)
    for (const job of [
      jobs.bundle,
      jobs.release,
      jobs.prepare.steps.find((step: { id?: string }) => step.id === 'draft'),
      finalizer.steps.find((step: { id?: string }) => step.id === 'draft-release')
    ]) {
      expect(job.if).toBe("inputs.mode != 'finalize-only'")
    }
    expect(finalizer.if).toContain("needs.prepare.result == 'success'")
    expect(finalizer.if).toContain("inputs.mode == 'finalize-only' && needs.release.result == 'skipped'")
  })

  it('refuses to reuse a draft after its tag moved or disappeared', () => {
    const { jobs } = parse(fs.readFileSync(path.join(workflowRoot, 'release.yml'), 'utf8'))
    const gate = jobs['finalize-build'].steps.find((step: { id?: string }) => step.id === 'current-draft')
    const sha = 'a'.repeat(40)
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-draft-'))
    roots.push(root)
    const output = path.join(root, 'output')
    const check = (tagSha: string) =>
      spawnSync(
        'bash',
        [
          '-eo',
          'pipefail',
          '-c',
          `
      gh() {
        case "$*" in
          *releases*) echo '[[{"id":42,"draft":true,"tag_name":"v1.2.0"}]]' ;;
          *) echo "$RELEASE_SHA" ;;
        esac
      }
      git() { echo "$TAG_SHA"; }
      python() { test "$2" = check-build; }
      ${gate.run.replace('${{ inputs.platform }}', 'all')}`
        ],
        {
          env: {
            ...process.env,
            SOURCE_RUN_ID: '200',
            TAG_SHA: tagSha,
            RELEASE_SHA: sha,
            TAG: 'v1.2.0',
            GITHUB_OUTPUT: output
          },
          encoding: 'utf8'
        }
      )
    expect(check(sha).status).toBe(0)
    expect(fs.readFileSync(output, 'utf8').trim()).toBe('id=42')
    expect(check('b'.repeat(40)).status).not.toBe(0)
    expect(check('').status).not.toBe(0)
  })

  it('accepts the release-notes publication script as valid shell syntax', () => {
    const workflow = parse(fs.readFileSync(path.join(workflowRoot, 'release.yml'), 'utf8'))
    const notesStep = workflow.jobs['finalize-build'].steps.find(
      (step: { name?: string }) => step.name === 'Add generated changes to release notes'
    )
    const notesSyntax = spawnSync('bash', ['-n'], { encoding: 'utf8', input: notesStep.run })
    expect(notesSyntax.status, notesSyntax.stderr).toBe(0)
  })

  it('requires environment approval before validating and publishing the exact build', () => {
    const workflow = parse(fs.readFileSync(path.join(workflowRoot, 'release.yml'), 'utf8'))
    const publishSteps = workflow.jobs.publish.steps
    const publishStep = publishSteps.find(
      (step: { name?: string }) => step.name === 'Validate and publish current draft'
    )

    expect(workflow).not.toHaveProperty('concurrency')
    expect(workflow.jobs.approve.needs).toContain('finalize-build')
    expect(workflow.jobs.approve.if).toContain("inputs.platform == 'all'")
    expect(workflow.jobs.approve.if).toContain("needs.finalize-build.result == 'success'")
    expect(workflow.jobs.publish.if).toContain("needs.approve.result == 'success'")
    expect(workflow.jobs.approve.environment).toBe('release')
    expect(workflow.jobs.publish.needs).toContain('approve')
    expect(publishStep.env.RELEASE_JOB_RESULTS).toBe('${{ toJSON(needs) }}')
    expect(workflow.jobs.publish.concurrency.group).toBe('release-state')
    expect(workflow.jobs.approve).not.toHaveProperty('concurrency')
    expect(workflow.jobs.publish.steps[0].with.ref).toBe('${{ github.workflow_sha }}')
    expect(publishStep.run.match(/validate-release-state\.js publish/g)).toHaveLength(1)
    expect(publishStep.run.indexOf('HOTFIX_CUTOFF_SHA=')).toBeLessThan(
      publishStep.run.indexOf('validate-release-state.js publish')
    )
    expect(publishStep.run.indexOf('validate-release-state.js publish')).toBeLessThan(
      publishStep.run.indexOf('gh api --method PATCH')
    )
    expect(publishStep.run).toContain('repos/$REPO/actions/runs/$BUILD_RUN_ID')
    expect(publishStep.run).toContain('releases?per_page=100')
    expect(publishStep.run).not.toContain('releases/tags/')
  })

  it('dispatches one all-platform build only for the current successful release head', () => {
    const workflow = parse(fs.readFileSync(path.join(workflowRoot, 'auto-release-build.yml'), 'utf8'))
    const dispatchStep = workflow.jobs.dispatch.steps.find(
      (step: { name?: string }) => step.name === 'Revalidate and dispatch release build'
    )
    const releaseWorkflow = parse(fs.readFileSync(path.join(workflowRoot, 'release.yml'), 'utf8'))
    const selection = releaseWorkflow.jobs.prepare.steps.find(
      (step: { name?: string }) => step.name === 'Validate release selection'
    )
    expect(workflow.on.workflow_run.workflows).toEqual(['CI'])
    expect(workflow.jobs.dispatch.if).toContain("github.event.workflow_run.event == 'push'")
    expect(workflow.jobs.dispatch.if).toContain(
      'github.event.workflow_run.head_repository.full_name == github.repository'
    )
    expect(dispatchStep.run).toContain('Release build all $BRANCH @ $CI_SHA')
    expect(dispatchStep.run).toContain('-f platform=all')
    expect(dispatchStep.run).toContain('if [ "$BRANCH_SHA" != "$CI_SHA" ]')
    expect(dispatchStep.run).toContain('--ref main')
    expect(dispatchStep.run).toContain('-f tag="$TAG"')
    expect(dispatchStep.run).toContain('-f expected_sha="$CI_SHA"')
    expect(dispatchStep.run).not.toContain('runs?head_sha=$CI_SHA')
    expect(releaseWorkflow.jobs.prepare.if).toContain("github.ref == 'refs/heads/main'")
    expect(releaseWorkflow.jobs['sync-to-gitcode'].if).toContain("github.ref == 'refs/heads/main'")
    expect(selection.run).toContain('if [ "$BRANCH_SHA" != "$RELEASE_SHA" ]')
    const targetWorkflow = parse(fs.readFileSync(path.join(workflowRoot, 'release-target.yml'), 'utf8'))
    expect(releaseWorkflow.jobs.release.with['source-sha']).toBe('${{ inputs.expected_sha }}')
    expect(targetWorkflow.jobs.package.steps[0].with.ref).toBe('${{ inputs.source-sha }}')
    expect(targetWorkflow.jobs.package.permissions.contents).toBe('read')
    expect(releaseWorkflow.jobs['finalize-build'].steps[0].with.ref).toBe('${{ github.workflow_sha }}')
  })

  it('builds previews without environment approval while retaining signing and service credentials', () => {
    const workflow = parse(fs.readFileSync(path.join(workflowRoot, 'preview-release.yml'), 'utf8'))
    const buildJob = workflow.jobs.build
    const checkoutStep = buildJob.steps.find((step: { name?: string }) => step.name === 'Check out preview commit')
    const macBuildStep = buildJob.steps.find((step: { name?: string }) => step.name === 'Build Mac')

    for (const job of Object.values(workflow.jobs)) {
      expect(job).not.toHaveProperty('environment')
    }
    expect(checkoutStep.with['persist-credentials']).toBe(false)
    expect(macBuildStep.env).toMatchObject({
      APPLE_ID: '${{ secrets.APPLE_ID }}',
      CSC_LINK: '${{ secrets.CSC_LINK }}'
    })
    const bundleStep = workflow.jobs.bundle.steps.find((step: { name?: string }) => step.name === 'Build JS bundle')
    expect(bundleStep.env.MAIN_VITE_CHERRYAI_CLIENT_SECRET).toBe('${{ secrets.MAIN_VITE_CHERRYAI_CLIENT_SECRET }}')
  })

  it('keeps preview packages in Actions artifacts without GitHub release publishing', () => {
    const workflow = parse(fs.readFileSync(path.join(workflowRoot, 'preview-release.yml'), 'utf8'))

    expect(workflow.permissions).toEqual({ contents: 'read' })
    for (const job of Object.values<{
      permissions?: { contents?: string }
      steps: { name?: string; uses?: string; run?: string; env?: Record<string, string> }[]
    }>(workflow.jobs)) {
      expect(job.permissions?.contents).not.toBe('write')
      for (const step of job.steps) {
        expect(step.uses ?? '').not.toMatch(/release-action|action-gh-release/)
        if (['Build Linux', 'Build Mac', 'Build Windows'].includes(step.name ?? '')) {
          expect(step.run).toContain('--publish never')
          expect(step.env).not.toHaveProperty('GH_TOKEN')
        }
      }
    }
  })

  it.each([
    ['mac', 'x64'],
    ['mac', 'arm64'],
    ['linux', 'x64'],
    ['linux', 'arm64'],
    ['windows', 'x64'],
    ['windows', 'arm64'],
    ['windows', 'all']
  ])('validates only the selected preview target %s-%s and rejects missing output', (platform, architecture) => {
    const workflow = parse(fs.readFileSync(path.join(workflowRoot, 'preview-release.yml'), 'utf8'))
    const validation = workflow.jobs.build.steps.find(
      (step: { name?: string }) => step.name === 'Validate preview artifacts'
    )
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-validation-'))
    roots.push(root)
    fs.mkdirSync(path.join(root, 'scripts'))
    fs.symlinkSync(path.resolve('scripts/release'), path.join(root, 'scripts/release'), 'junction')
    const version = '2.0.14-preview-1234567'
    write(root, 'package.json', JSON.stringify({ version }))
    const expected = getExpectedReleaseArtifacts({
      platform,
      architecture: architecture === 'all' ? undefined : architecture,
      productName: 'Cherry Studio',
      version,
      previewOnly: true
    })
    fs.rmSync(path.join(root, 'dist'), { recursive: true, force: true })
    for (const file of expected.files) write(root, `dist/${file}`, 'installer')
    for (const manifest of expected.manifests) {
      write(root, `dist/${manifest.file}`, JSON.stringify({ version, files: manifest.urls.map((url) => ({ url })) }))
    }
    const env = { ...process.env, PLATFORM: platform, ARCH: architecture }
    execFileSync('bash', ['-e', '-c', validation.run], { cwd: root, env, stdio: 'pipe' })
    fs.rmSync(path.join(root, 'dist', expected.files[0]))
    expect(() => execFileSync('bash', ['-e', '-c', validation.run], { cwd: root, env, stdio: 'pipe' })).toThrow()
  })

  it('uploads directly downloadable installers and Windows portable builds per preview architecture', () => {
    const workflow = parse(fs.readFileSync(path.join(workflowRoot, 'preview-release.yml'), 'utf8'))
    const uploads = workflow.jobs.build.steps.filter((step: { uses?: string }) =>
      step.uses?.startsWith('actions/upload-artifact@')
    )

    expect(uploads).toHaveLength(4)
    const installerUploads = uploads.slice(0, 2)
    const portableUploads = uploads.slice(2, 4)

    for (const [index, arch] of ['x64', 'arm64'].entries()) {
      const options = installerUploads[index].with
      expect(options.archive).toBe(false)
      expect(options['if-no-files-found']).toBe('error')
      const patterns = options.path.trim().split('\n')
      for (const [platform, suffix] of [
        ['windows', '-setup.exe'],
        ['mac', '.dmg'],
        ['linux', '.AppImage']
      ]) {
        const artifacts = getExpectedReleaseArtifacts({
          platform,
          productName: 'Cherry Studio',
          version: '2.0.14-preview-1234567'
        })
        const files = [...artifacts.files, ...artifacts.manifests.map((manifest) => manifest.file)]
        const selected = files.filter((file) =>
          patterns.some((pattern: string) => path.matchesGlob(`dist/${file}`, pattern))
        )
        expect(selected).toHaveLength(1)
        expect(selected[0]).toContain('Cherry-Studio-2.')
        expect(selected[0].endsWith(`-${arch}${suffix}`)).toBe(true)
      }

      const portableStep = portableUploads[index]
      expect(portableStep.if).toContain("matrix.target.platform == 'windows'")
      expect(portableStep.if).toContain("steps.build-windows.outputs.has_portable == 'true'")
      expect(portableStep.with.archive).toBe(false)
      expect(portableStep.with['if-no-files-found']).toBe('error')
      expect(portableStep.with.path.trim()).toBe(`dist/*-${arch}-portable.exe`)
    }
  })

  it.each([false, true])('summarizes available preview downloads when artifacts are empty: %s', async (empty) => {
    const workflow = parse(fs.readFileSync(path.join(workflowRoot, 'preview-release.yml'), 'utf8'))
    const job = workflow.jobs.summary
    expect(job.needs).toContain('build')
    expect(job.if).toContain('always()')
    expect(job.permissions.actions).toBe('read')
    const artifacts = [
      { id: 101, name: 'Cherry-Studio-2.0.14-preview-1234567-win-x64-setup.exe', size_in_bytes: 1048576 },
      { id: 102, name: 'Cherry-Studio-2.0.14-preview-1234567-mac-arm64.dmg', size_in_bytes: 2621440 },
      { id: 103, name: 'Cherry-Studio-2.0.14-preview-1234567-linux-arm64.AppImage', size_in_bytes: 3145728 },
      { id: 104, name: 'Cherry-Studio-2.0.14-preview-1234567-win-arm64-setup.exe', expired: true },
      { id: 105, name: 'unrelated.zip' },
      { id: 106, name: 'Cherry-Studio-CN-2.0.14-preview-1234567-mac-arm64.dmg' },
      { id: 107, name: 'Cherry-Studio-2.0.14-preview-1234567-win-x64-portable.exe', size_in_bytes: 1572864 }
    ]
    let output = ''
    const github = {
      rest: { actions: { listWorkflowRunArtifacts: 'listWorkflowRunArtifacts' } },
      paginate: async (_endpoint: unknown, params: { owner: string; repo: string; run_id: number }) => {
        expect(params).toMatchObject({ owner: 'CherryHQ', repo: 'cherry-studio', run_id: 42 })
        return empty ? [] : artifacts
      }
    }
    const core = {
      summary: {
        addRaw(markdown: string) {
          output += markdown
          return this
        },
        async write() {}
      }
    }
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor
    await new AsyncFunction('github', 'context', 'core', job.steps[0].with.script)(
      github,
      { repo: { owner: 'CherryHQ', repo: 'cherry-studio' }, runId: 42, serverUrl: 'https://github.com' },
      core
    )

    expect(output).toContain('3 days')
    if (empty) {
      expect(output).toContain('No preview installers are available')
      expect(output).not.toContain('[Download]')
    } else {
      expect(output).toContain('| Windows | x64 | 2.0.14-preview-1234567 | 1.0 MiB |')
      expect(output).toContain('| Windows (Portable) | x64 | 2.0.14-preview-1234567 | 1.5 MiB |')
      expect(output).toContain('| macOS | arm64 | 2.0.14-preview-1234567 | 2.5 MiB |')
      expect(output).toContain('| Linux | arm64 | 2.0.14-preview-1234567 | 3.0 MiB |')
      for (const id of [101, 102, 103, 107]) {
        expect(output).toContain(
          `[Download](https://github.com/CherryHQ/cherry-studio/actions/runs/42/artifacts/${id})`
        )
      }
      expect(output).not.toContain('/artifacts/104')
      expect(output).not.toContain('/artifacts/106')
      expect(output).not.toContain('unrelated.zip')
    }
  })

  it.each([
    ['windows', 'windows-2022', 'win', '-setup.exe'],
    ['mac', 'macos-latest', 'mac', '.dmg'],
    ['linux', 'ubuntu-latest', 'linux', '.AppImage']
  ])('uploads only separate nightly installers for %s', (platform, runner, filePlatform, suffix) => {
    const workflow = parse(fs.readFileSync(path.join(workflowRoot, 'nightly-build.yml'), 'utf8'))
    const steps = workflow.jobs['nightly-build'].steps
    const renameStep = steps.find((step: { name?: string }) => step.name === 'Rename artifacts with nightly format')
    const uploads = steps.filter((step: { uses?: string }) => step.uses?.startsWith('actions/upload-artifact@'))
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nightly-installers-'))
    roots.push(root)
    const expected = getExpectedReleaseArtifacts({
      platform,
      productName: 'Cherry Studio',
      version: '2.1.6'
    })
    for (const file of [...expected.files, ...expected.manifests.map((manifest) => manifest.file)]) {
      write(root, `dist/${file}`, file)
    }
    execFileSync(
      'bash',
      [
        '-e',
        '-c',
        renameStep.run.replaceAll('${{ matrix.os }}', runner).replaceAll('${{ steps.date.outputs.date }}', '20261015')
      ],
      { cwd: root }
    )

    const stagedFiles = fs.readdirSync(path.join(root, 'renamed-artifacts')).sort()
    expect(stagedFiles).toEqual([
      `cherry-studio-nightly-20261015-${filePlatform}-arm64${suffix}`,
      `cherry-studio-nightly-20261015-${filePlatform}-x64${suffix}`
    ])
    const selectedFiles: string[] = []
    for (const upload of uploads) {
      const options = upload.with
      expect(options.archive).toBe(false)
      expect(options['if-no-files-found']).toBe('error')
      expect(options['retention-days']).toBe(3)
      const patterns = options.path.trim().split('\n')
      const selected = stagedFiles.filter((file) =>
        patterns.some((pattern: string) => path.matchesGlob(`renamed-artifacts/${file}`, pattern))
      )
      expect(selected).toHaveLength(1)
      const file = selected[0]
      const arch = file.includes('-arm64') ? 'arm64' : 'x64'
      expect(fs.readFileSync(path.join(root, 'renamed-artifacts', file), 'utf8')).toBe(
        `Cherry-Studio-2.1.6-${filePlatform}-${arch}${suffix}`
      )
      selectedFiles.push(...selected)
    }
    expect(selectedFiles.sort()).toEqual(stagedFiles)
  })

  it.each(['all', 'partial', 'empty', 'unavailable'])(
    'summarizes nightly downloads with %s uploads',
    async (scenario) => {
      const workflow = parse(fs.readFileSync(path.join(workflowRoot, 'nightly-build.yml'), 'utf8'))
      const job = workflow.jobs['Build-Summary']
      expect(job.needs).toContain('nightly-build')
      expect(job.if).toContain('always()')
      expect(job.permissions.actions).toBe('read')
      expect(job.steps.some((step: { uses?: string }) => step.uses?.startsWith('actions/download-artifact@'))).toBe(
        false
      )
      const installers = [
        {
          id: 101,
          name: 'cherry-studio-nightly-20261015-win-x64-setup.exe',
          size_in_bytes: 1048576,
          row: '| Windows | x64 | 2026-10-15 | 1.0 MiB |'
        },
        {
          id: 102,
          name: 'cherry-studio-nightly-20261015-win-arm64-setup.exe',
          size_in_bytes: 2621440,
          row: '| Windows | arm64 | 2026-10-15 | 2.5 MiB |'
        },
        {
          id: 103,
          name: 'cherry-studio-nightly-20261014-mac-x64.dmg',
          size_in_bytes: 3145728,
          row: '| macOS | x64 | 2026-10-14 | 3.0 MiB |'
        },
        {
          id: 104,
          name: 'cherry-studio-nightly-20261014-mac-arm64.dmg',
          size_in_bytes: 4194304,
          row: '| macOS | arm64 | 2026-10-14 | 4.0 MiB |'
        },
        {
          id: 105,
          name: 'cherry-studio-nightly-20261014-linux-x64.AppImage',
          size_in_bytes: 5242880,
          row: '| Linux | x64 | 2026-10-14 | 5.0 MiB |'
        },
        {
          id: 106,
          name: 'cherry-studio-nightly-20261014-linux-arm64.AppImage',
          size_in_bytes: 6291456,
          row: '| Linux | arm64 | 2026-10-14 | 6.0 MiB |'
        }
      ]
      const excluded = [
        { id: 201, name: 'cherry-studio-nightly-20261013-win-x64-setup.exe', expired: true },
        { id: 202, name: 'cherry-studio-nightly-20261015-windows-2022' },
        { id: 203, name: 'cherry-studio-nightly-20261015-win-x64-portable.exe' },
        { id: 204, name: 'cherry-studio-nightly-20261014-mac-arm64.zip' },
        { id: 205, name: 'cherry-studio-nightly-20261014-linux-x64.deb' },
        { id: 206, name: 'cherry-studio-nightly-20261014-linux-arm64.rpm' },
        { id: 207, name: 'SHA256SUMS.txt' },
        { id: 208, name: 'latest.yml' },
        { id: 209, name: 'unrelated.zip' }
      ]
      const available = scenario === 'all' ? installers : scenario === 'partial' ? installers.slice(0, 2) : []
      let output = ''
      const github = {
        rest: { actions: { listWorkflowRunArtifacts: 'listWorkflowRunArtifacts' } },
        paginate: async (
          _endpoint: unknown,
          params: { owner: string; repo: string; run_id: number; per_page: number }
        ) => {
          expect(params).toMatchObject({ owner: 'CherryHQ', repo: 'cherry-studio', run_id: 42, per_page: 100 })
          return scenario === 'empty' ? [] : [...excluded, ...available].reverse()
        }
      }
      const core = {
        summary: {
          addRaw(markdown: string) {
            output += markdown
            return this
          },
          async write() {}
        }
      }
      const summaryStep = job.steps.find((step: { uses?: string }) => step.uses?.startsWith('actions/github-script@'))
      const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor
      await new AsyncFunction('github', 'context', 'core', summaryStep.with.script)(
        github,
        { repo: { owner: 'CherryHQ', repo: 'cherry-studio' }, runId: 42, serverUrl: 'https://github.com' },
        core
      )

      expect(output).toContain('## Nightly downloads')
      expect(output).toContain('3 days')
      expect(output).toContain('Sign in to GitHub')
      expect(output).toContain('警告：这是每日构建版本')
      expect(output).toContain('Warning: This is a nightly build version')
      expect(output).toContain('安装此版本前请务必备份数据')
      expect(output).toContain('Please backup your data before installing this version')
      expect(output.match(/\[Download\]/g) ?? []).toHaveLength(available.length)
      for (const installer of available) {
        expect(output).toContain(
          `${installer.row} [Download](https://github.com/CherryHQ/cherry-studio/actions/runs/42/artifacts/${installer.id}) |`
        )
      }
      for (const artifact of excluded) {
        expect(output).not.toContain(`/artifacts/${artifact.id}`)
      }
      if (!available.length)
        expect(output).toContain('No nightly installers are available. Check the build jobs for details.')
    }
  )

  // The workflow step under test is a bash script authored for GitHub-hosted
  // ubuntu runners. On Windows `bash` resolves to WSL or Git Bash, neither of
  // which can consume the Windows-style RUNNER_TEMP path this test passes in.
  // oxlint-disable-next-line native-platform/explicit-tags -- The fixture feeds POSIX paths to Bash.
  it.skipIf(process.platform === 'win32')(
    'restores the frozen release head and keeps only prepared metadata changes',
    () => {
      const workflow = parse(fs.readFileSync(path.join(workflowRoot, 'prepare-release.yml'), 'utf8'))
      const prepareSteps = workflow.jobs.prepare.steps
      const retainStep = prepareSteps.find(
        (step: { name?: string }) => step.name === 'Retain prepared release metadata'
      )
      const fixture = createGitFixture()
      write(fixture.repo, 'package.json', '{"version":"1.0.0"}\n')
      write(fixture.repo, 'electron-builder.yml', 'releaseInfo:\n  releaseNotes: old\n')
      write(fixture.repo, 'resources/cherry-studio/release-history.json', '[]\n')
      const releaseHead = commit(fixture.repo, 'release metadata')

      write(fixture.repo, 'package.json', '{"version":"1.1.0"}\n')
      write(fixture.repo, 'electron-builder.yml', 'releaseInfo:\n  releaseNotes: new\n')
      write(fixture.repo, 'resources/cherry-studio/release-history.json', '[{"version":"1.1.0"}]\n')
      write(fixture.repo, 'app.txt', 'unexpected tracked change\n')
      write(fixture.repo, '.release-prep/prepare.js', 'temporary helper\n')
      commit(fixture.repo, 'temporary local release preparation')

      const runnerTemp = path.join(fixture.root, 'runner-temp')
      fs.mkdirSync(runnerTemp)
      execFileSync('bash', ['-e', '-o', 'pipefail', '-c', retainStep.run], {
        cwd: fixture.repo,
        env: { ...process.env, RELEASE_HEAD: releaseHead, RUNNER_TEMP: runnerTemp }
      })

      expect(git(fixture.repo, 'rev-parse', 'HEAD')).toBe(releaseHead)
      expect(fs.readFileSync(path.join(fixture.repo, 'package.json'), 'utf8')).toBe('{"version":"1.1.0"}\n')
      expect(fs.readFileSync(path.join(fixture.repo, 'electron-builder.yml'), 'utf8')).toContain('releaseNotes: new')
      expect(fs.readFileSync(path.join(fixture.repo, 'app.txt'), 'utf8')).toBe('base\n')
      expect(fs.existsSync(path.join(fixture.repo, '.release-prep'))).toBe(false)
      expect(fs.readFileSync(path.join(fixture.repo, 'resources/cherry-studio/release-history.json'), 'utf8')).toBe(
        '[]\n'
      )
      expect(git(fixture.repo, 'diff', '--name-only').split('\n').sort()).toEqual([
        'electron-builder.yml',
        'package.json'
      ])
    }
  )

  it.each([
    ['release-target.yml', 'package'],
    ['nightly-build.yml', 'nightly-build'],
    ['preview-release.yml', 'build']
  ])('runs apt-get update before apt-get install in %s Build Linux step', (workflowFile, jobName) => {
    const workflow = parse(fs.readFileSync(path.join(workflowRoot, workflowFile), 'utf8'))
    const buildLinuxStep = workflow.jobs[jobName].steps.find((step: { name?: string }) => step.name === 'Build Linux')

    expect(buildLinuxStep?.run).toBeDefined()
    const updateIndex = buildLinuxStep.run.indexOf('apt-get update')
    const installIndex = buildLinuxStep.run.indexOf('apt-get install')
    expect(updateIndex).toBeGreaterThanOrEqual(0)
    expect(installIndex).toBeGreaterThan(updateIndex)
  })

  it('restores and saves unit JS bundle caches in release workflow and gates pnpm install on full hit', () => {
    const workflow = parse(fs.readFileSync(path.join(workflowRoot, 'release.yml'), 'utf8'))
    expect(workflow.on.workflow_dispatch.inputs.rebuild_bundle).toMatchObject({
      type: 'boolean',
      default: false
    })

    const bundleSteps = workflow.jobs.bundle.steps as Array<{
      id?: string
      name?: string
      if?: string
      uses?: string
      run?: string
      with?: Record<string, unknown>
      env?: Record<string, string>
    }>

    const trustedToolsStep = bundleSteps.find((step) => step.name === 'Check out trusted cache scripts')
    expect(trustedToolsStep?.with).toMatchObject({
      ref: '${{ github.workflow_sha }}',
      path: 'release-tools',
      'sparse-checkout': 'scripts/release'
    })

    const restoreStep = bundleSteps.find((step) => step.id === 'js-cache')
    expect(restoreStep?.env?.CHERRY_BUNDLE_CACHE_HELPER).toBe('release-tools/scripts/release/release-cos.py')
    expect(restoreStep?.env?.CHERRY_REBUILD_BUNDLE).toBe('${{ inputs.rebuild_bundle }}')
    expect(restoreStep?.run).toContain('restore-cache')

    const installStep = bundleSteps.find((step) => step.name === 'Install Dependencies')
    expect(installStep?.if).toBe("steps.js-cache.outputs.all-hit != 'true'")

    const agentCacheStep = bundleSteps.find((step) => step.id === 'agent-runtimes-cache')
    expect(agentCacheStep?.if).toBe(
      "steps.js-cache.outputs.all-hit != 'true' && steps.js-cache.outputs.needs-agent-runtimes == 'true'"
    )

    const saveStep = bundleSteps.find((step) => step.name === 'Save JS bundle unit caches')
    expect(saveStep?.if).toBe("steps.js-cache.outputs.all-hit != 'true'")
    expect(saveStep?.run).toContain('save-cache')
  })

  it('caches ui-icons and passes CHERRY_SKIP_UI_ICONS in preview-release workflow', () => {
    const workflow = parse(fs.readFileSync(path.join(workflowRoot, 'preview-release.yml'), 'utf8'))
    const bundleSteps = workflow.jobs.bundle.steps as Array<{
      id?: string
      name?: string
      uses?: string
      with?: Record<string, unknown>
      env?: Record<string, string>
    }>

    const uiIconsCache = bundleSteps.find((step) => step.id === 'ui-icons-cache')
    expect(uiIconsCache?.uses).toBe('actions/cache@v6')
    expect(uiIconsCache?.with?.path).toBe('out/ui-icons')

    const buildStep = bundleSteps.find((step) => step.name === 'Build JS bundle')
    expect(buildStep?.env?.CHERRY_SKIP_UI_ICONS).toBe(
      "${{ steps.ui-icons-cache.outputs.cache-hit == 'true' && 'true' || 'false' }}"
    )
  })

  it('uses sparse script checkouts, shared macOS pnpm store, Electron caches, and single-target previews', () => {
    const releaseWorkflow = parse(fs.readFileSync(path.join(workflowRoot, 'release.yml'), 'utf8'))
    const prepareTools = releaseWorkflow.jobs.prepare.steps.find(
      (step: { name?: string }) => step.name === 'Check out workflow scripts'
    )
    expect(prepareTools.with['sparse-checkout']).toBe('scripts/release')
    const finalizeTools = releaseWorkflow.jobs['finalize-build'].steps.find(
      (step: { name?: string }) => step.name === 'Check out trusted workflow scripts'
    )
    expect(finalizeTools.with['sparse-checkout']).toBe('scripts/release')
    const publishTools = releaseWorkflow.jobs.publish.steps.find(
      (step: { name?: string }) => step.name === 'Check out trusted publication code without credentials'
    )
    expect(publishTools.with['sparse-checkout']).toBe('scripts/release')
    expect(publishTools.with['fetch-depth']).toBe(0)

    const targetWorkflow = parse(fs.readFileSync(path.join(workflowRoot, 'release-target.yml'), 'utf8'))
    const targetCacheLabel = targetWorkflow.jobs.package.steps.find((step: { name?: string }) =>
      step.name?.startsWith('Dependency cache: ')
    )
    const targetInstall = targetWorkflow.jobs.package.steps.find(
      (step: { name?: string }) => step.name === 'Install Dependencies'
    )
    expect(targetCacheLabel?.name).toContain('restore-key-hit')
    expect(targetCacheLabel?.name).toContain('miss')
    expect(targetInstall?.run).toContain('pnpm install --frozen-lockfile --ignore-scripts')
    expect(targetInstall?.run).toContain('@cherrystudio/sandbox...')
    const savePnpm = targetWorkflow.jobs.package.steps.find(
      (step: { name?: string }) => step.name === 'Save pnpm dependencies'
    )
    expect(savePnpm.if).toContain("arch == 'arm64'")
    const electronCache = targetWorkflow.jobs.package.steps.find(
      (step: { id?: string }) => step.id === 'electron-cache'
    )
    expect(electronCache?.uses).toBe('actions/cache/restore@v6')

    const previewWorkflow = parse(fs.readFileSync(path.join(workflowRoot, 'preview-release.yml'), 'utf8'))
    const previewCacheLabel = previewWorkflow.jobs.build.steps.find((step: { name?: string }) =>
      step.name?.startsWith('Dependency cache: ')
    )
    const previewInstall = previewWorkflow.jobs.build.steps.find(
      (step: { name?: string }) => step.name === 'Install dependencies'
    )
    expect(previewCacheLabel?.name).toContain('restore-key-hit')
    expect(previewCacheLabel?.name).toContain('miss')
    expect(previewInstall?.run).toContain('pnpm install --frozen-lockfile --ignore-scripts')
    expect(previewInstall?.run).toContain('@cherrystudio/agent-runtime-pi-durable...')
    const selectTargets = previewWorkflow.jobs.resolve.steps.find(
      (step: { name?: string }) => step.name === 'Select preview targets'
    )
    const restoreElectron = previewWorkflow.jobs.build.steps.find(
      (step: { id?: string }) => step.id === 'electron-cache'
    )
    const cacheNative = previewWorkflow.jobs.build.steps.find(
      (step: { name?: string }) => step.name === 'Cache Electron native artifacts'
    )
    const buildLinux = previewWorkflow.jobs.build.steps.find((step: { name?: string }) => step.name === 'Build Linux')
    const buildMac = previewWorkflow.jobs.build.steps.find((step: { name?: string }) => step.name === 'Build Mac')
    const buildWin = previewWorkflow.jobs.build.steps.find((step: { name?: string }) => step.name === 'Build Windows')
    expect(selectTargets.run).toContain('--preview')
    expect(restoreElectron.if).toBeUndefined()
    expect(restoreElectron.with.path).toContain('AppData/Local/electron')
    expect(cacheNative.if).toContain("matrix.target.platform == 'windows'")
    expect(buildLinux.run).toContain('electron-builder --linux AppImage')
    expect(buildMac.run).toContain('electron-builder --mac dmg')
    expect(buildWin.run).toContain('electron-builder --win dir --${{ matrix.target.arch }}')
    expect(buildWin.run).toContain('build-win-rust-installer.js')
    expect(buildWin.env.CHERRY_ELECTRON_NATIVE_CACHE).toBe('${{ github.workspace }}/.cache/electron-native')
    expect(buildLinux.env.ELECTRON_BUILDER_COMPRESSION_LEVEL).toBe('5')
  })
})
