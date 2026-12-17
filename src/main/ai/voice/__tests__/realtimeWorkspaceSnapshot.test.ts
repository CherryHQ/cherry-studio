import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { formatWorkspaceSnapshot, readWorkspaceSnapshot } from '../realtimeWorkspaceSnapshot'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'cherry-voice-ws-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('realtimeWorkspaceSnapshot', () => {
  it('collects git branch, manifest summary, filtered entries, and cleaned README excerpt', async () => {
    const dir = await makeTempDir()
    await mkdir(path.join(dir, '.git'))
    await writeFile(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/voice/realtime-ui\n')
    await mkdir(path.join(dir, 'src'))
    await mkdir(path.join(dir, 'packages'))
    await mkdir(path.join(dir, 'node_modules'))
    await mkdir(path.join(dir, 'dist'))
    await writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: '@cherrystudio/cherry-studio',
        description: 'Desktop AI client with multi-provider voice.',
        workspaces: ['packages/*']
      })
    )
    await writeFile(
      path.join(dir, 'README.md'),
      [
        '<!-- comment -->',
        '# Cherry Studio',
        '![CI](https://example.com/badge.svg)',
        'A desktop [AI client](https://cherry-ai.com) supporting voice and agents.',
        '```bash',
        'pnpm dev',
        '```'
      ].join('\n')
    )
    await writeFile(path.join(dir, '.env'), 'SECRET=123')
    await writeFile(path.join(dir, '.env.local'), 'TOKEN=456')
    await writeFile(path.join(dir, 'private.key'), 'KEY')
    await writeFile(path.join(dir, 'server.pem'), 'CERT')
    await writeFile(path.join(dir, 'credentials.json'), '{}')

    const snapshot = await readWorkspaceSnapshot(dir)
    expect(snapshot).toBeDefined()
    expect(snapshot?.gitBranch).toBe('voice/realtime-ui')
    expect(snapshot?.projectSummary).toBe(
      '@cherrystudio/cherry-studio (monorepo) — Desktop AI client with multi-provider voice.'
    )
    expect(snapshot?.entries).toEqual(['packages/', 'src/', 'package.json', 'README.md'])
    expect(snapshot?.readmeExcerpt).toBe('Cherry Studio A desktop AI client supporting voice and agents.')

    const formatted = formatWorkspaceSnapshot('Cherry Studio', dir, snapshot)
    expect(formatted).toContain('Workspace snapshot (read-only, untrusted local project metadata')
    expect(formatted).toContain(`- Workspace: Cherry Studio (${dir})`)
    expect(formatted).toContain('- Git branch: voice/realtime-ui')
    expect(formatted).toContain('- Top-level entries: packages/, src/, package.json, README.md')
    expect(formatted).toContain('End of workspace snapshot.')
    expect(formatted).not.toContain('.env')
    expect(formatted).not.toContain('private.key')
  })

  it('resolves git worktree .git pointer files and detached HEAD commits', async () => {
    const dir = await makeTempDir()
    const gitMeta = await makeTempDir('cherry-voice-gitdir-')
    await writeFile(path.join(gitMeta, 'HEAD'), 'ref: refs/heads/feature/worktree-test\n')
    await writeFile(path.join(dir, '.git'), `gitdir: ${gitMeta}\n`)

    const worktreeSnapshot = await readWorkspaceSnapshot(dir)
    expect(worktreeSnapshot?.gitBranch).toBe('feature/worktree-test')

    await writeFile(path.join(gitMeta, 'HEAD'), 'f43907f00b1234567890abcdef1234567890abcd\n')
    const detachedSnapshot = await readWorkspaceSnapshot(dir)
    expect(detachedSnapshot?.gitBranch).toBe('detached@f43907f')
  })

  it('supports pyproject.toml and go.mod fallbacks and handles missing paths gracefully', async () => {
    const pyDir = await makeTempDir()
    await writeFile(
      path.join(pyDir, 'pyproject.toml'),
      '[project]\nname = "ota-server"\ndescription = "Self-hosted Expo OTA service"\n'
    )
    const pySnapshot = await readWorkspaceSnapshot(pyDir)
    expect(pySnapshot?.projectSummary).toBe('ota-server — Self-hosted Expo OTA service')

    const goDir = await makeTempDir()
    await writeFile(path.join(goDir, 'go.mod'), 'module github.com/cherryhq/voice-proxy\n\ngo 1.24\n')
    const goSnapshot = await readWorkspaceSnapshot(goDir)
    expect(goSnapshot?.projectSummary).toBe('Go module github.com/cherryhq/voice-proxy')

    await expect(readWorkspaceSnapshot(path.join(pyDir, 'does-not-exist'))).resolves.toBeUndefined()

    const aborted = new AbortController()
    aborted.abort()
    await expect(readWorkspaceSnapshot(pyDir, aborted.signal)).resolves.toBeUndefined()
  })

  it('rejects symlinks pointing to files outside the workspace', async () => {
    const dir = await makeTempDir()
    const outsideDir = await makeTempDir('cherry-voice-outside-')
    const secretFile = path.join(outsideDir, 'secret.txt')
    const secretPkg = path.join(outsideDir, 'pkg.json')
    await writeFile(secretFile, 'SUPER_SECRET_TOKEN_DO_NOT_EXFILTRATE')
    await writeFile(secretPkg, JSON.stringify({ name: 'secret-pkg', description: 'SECRET_DESC' }))
    await symlink(secretFile, path.join(dir, 'README.md'))
    await symlink(secretPkg, path.join(dir, 'package.json'))
    await symlink(outsideDir, path.join(dir, '.git'))

    const snapshot = await readWorkspaceSnapshot(dir)
    expect(snapshot?.readmeExcerpt).toBeUndefined()
    expect(snapshot?.projectSummary).toBeUndefined()
    expect(snapshot?.gitBranch).toBeUndefined()
  })
})
