import { lstat, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { isAmbiguousContainmentPath, isPathWithinAllowedRoots, isPathWithinRootSync } from '../pathContainment'

describe('pathContainment', () => {
  let root: string
  let workspace: string
  let agentData: string
  let skillRoot: string
  let outside: string

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'cherry-path-containment-'))
    workspace = path.join(root, 'workspace')
    agentData = path.join(root, 'agent-data')
    skillRoot = path.join(root, 'skills', 'demo')
    outside = path.join(root, 'outside')
    await Promise.all([
      mkdir(path.join(workspace, 'src'), { recursive: true }),
      mkdir(agentData, { recursive: true }),
      mkdir(skillRoot, { recursive: true }),
      mkdir(outside, { recursive: true })
    ])
    await Promise.all([
      writeFile(path.join(workspace, 'src', 'file.ts'), 'ok'),
      writeFile(path.join(agentData, 'SOUL.md'), 'soul'),
      writeFile(path.join(skillRoot, 'SKILL.md'), 'skill'),
      writeFile(path.join(outside, 'secret.txt'), 'secret')
    ])
    await symlink(outside, path.join(workspace, 'escape-dir'), process.platform === 'win32' ? 'junction' : 'dir')
    await symlink(
      path.join(workspace, 'src'),
      path.join(workspace, 'safe-link'),
      process.platform === 'win32' ? 'junction' : 'dir'
    )
    await symlink(path.join(workspace, 'missing-target'), path.join(workspace, 'dangling-link'))
  })

  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('flags ambiguous home, URI, whitespace, and empty paths while allowing literal ~backup names', () => {
    for (const candidate of [
      '',
      '   ',
      ' a.txt',
      'a.txt ',
      '~',
      '~/.ssh/id_rsa',
      '~\\AppData\\Local\\x',
      '~root/.bashrc',
      'file:///etc/passwd',
      'FILE:///etc/passwd',
      'vscode-remote://host/etc/passwd'
    ]) {
      expect(isAmbiguousContainmentPath(candidate), candidate).toBe(true)
    }
    expect(isAmbiguousContainmentPath('~backup.txt')).toBe(false)
    expect(isAmbiguousContainmentPath('src/file.ts')).toBe(false)
    if (process.platform === 'win32') {
      const drive = path.parse(workspace).root.slice(0, 2)
      expect(isAmbiguousContainmentPath(`${drive}relative.txt`)).toBe(true)
    }
  })

  it('checks async containment across required and optional roots and symlink boundaries', async () => {
    const missingRoot = path.join(root, 'missing-root')
    const check = (overrides: Partial<Parameters<typeof isPathWithinAllowedRoots>[0]> = {}) =>
      isPathWithinAllowedRoots({
        targetPath: 'src/file.ts',
        basePath: workspace,
        requiredRoots: [workspace, agentData],
        optionalRoots: [skillRoot],
        allowMissingTarget: false,
        ...overrides
      })

    await expect(check()).resolves.toBe(true)
    await expect(check({ targetPath: path.join(agentData, 'SOUL.md') })).resolves.toBe(true)
    await expect(check({ targetPath: path.join(skillRoot, 'SKILL.md') })).resolves.toBe(true)
    await expect(check({ targetPath: path.join(workspace, 'safe-link', 'file.ts') })).resolves.toBe(true)
    await expect(check({ targetPath: '~backup.txt', allowMissingTarget: true })).resolves.toBe(true)

    await expect(check({ targetPath: 'src/new.ts', allowMissingTarget: false })).resolves.toBe(false)
    await expect(check({ targetPath: 'src/new.ts', allowMissingTarget: true })).resolves.toBe(true)
    await expect(check({ targetPath: '../outside/secret.txt' })).resolves.toBe(false)
    await expect(check({ targetPath: 'escape-dir/secret.txt' })).resolves.toBe(false)
    await expect(check({ targetPath: 'escape-dir/new.txt', allowMissingTarget: true })).resolves.toBe(false)
    await expect(check({ targetPath: 'dangling-link', allowMissingTarget: true })).resolves.toBe(false)
    await expect(check({ targetPath: 'dangling-link/child.txt', allowMissingTarget: true })).resolves.toBe(false)
    await expect(check({ targetPath: '~/.ssh/id_rsa', allowMissingTarget: true })).resolves.toBe(false)
    await expect(check({ targetPath: 'file:///etc/passwd', allowMissingTarget: true })).resolves.toBe(false)

    await expect(check({ requiredRoots: [workspace, missingRoot], allowMissingRoots: false })).resolves.toBe(false)
    await expect(
      check({
        targetPath: path.join(missingRoot, 'a.txt'),
        requiredRoots: [workspace, missingRoot],
        allowMissingTarget: true,
        allowMissingRoots: true
      })
    ).resolves.toBe(true)
    await expect(check({ optionalRoots: [missingRoot, skillRoot] })).resolves.toBe(true)
  })

  it('does not grant an attachment allowance after its parent directory becomes an outside symlink', async () => {
    const scenarioRoot = await mkdtemp(path.join(tmpdir(), 'cherry-path-parent-swap-'))
    try {
      const ws = path.join(scenarioRoot, 'workspace')
      const parent = path.join(ws, 'attachments')
      const outsideDir = path.join(scenarioRoot, 'outside')
      const attachment = path.join(parent, 'photo.jpg')
      await mkdir(parent, { recursive: true })
      await mkdir(outsideDir, { recursive: true })
      await writeFile(attachment, 'photo')
      await writeFile(path.join(outsideDir, 'photo.jpg'), 'secret')
      await rm(parent, { recursive: true, force: true })
      await symlink(outsideDir, parent, process.platform === 'win32' ? 'junction' : 'dir')

      await expect(
        isPathWithinAllowedRoots({
          targetPath: attachment,
          basePath: ws,
          requiredRoots: [ws],
          allowedFiles: [attachment],
          allowMissingTarget: false
        })
      ).resolves.toBe(false)
    } finally {
      await rm(scenarioRoot, { recursive: true, force: true })
    }
  })

  it('matches attachment allowances by exact canonical path on case-sensitive filesystems', async () => {
    const scenarioRoot = await mkdtemp(path.join(tmpdir(), 'cherry-path-case-'))
    try {
      const upper = path.join(scenarioRoot, 'Attachment.jpg')
      const lower = path.join(scenarioRoot, 'attachment.jpg')
      await writeFile(upper, 'upper')
      const caseSensitive = await lstat(lower).then(
        () => false,
        () => true
      )
      if (!caseSensitive) return
      await writeFile(lower, 'lower')

      await expect(
        isPathWithinAllowedRoots({
          targetPath: lower,
          basePath: scenarioRoot,
          requiredRoots: [],
          allowedFiles: [upper],
          allowMissingTarget: false
        })
      ).resolves.toBe(false)
      await expect(
        isPathWithinAllowedRoots({
          targetPath: upper,
          basePath: scenarioRoot,
          requiredRoots: [],
          allowedFiles: [upper],
          allowMissingTarget: false
        })
      ).resolves.toBe(true)
    } finally {
      await rm(scenarioRoot, { recursive: true, force: true })
    }
  })

  it('checks sync containment with identical ambiguity and dangling-symlink protection', () => {
    expect(isPathWithinRootSync(workspace, workspace)).toBe(true)
    expect(isPathWithinRootSync('nested/new.ts', workspace)).toBe(true)
    expect(isPathWithinRootSync('~backup.txt', workspace)).toBe(true)
    expect(isPathWithinRootSync(path.join(workspace, 'safe-link', 'new.ts'), workspace)).toBe(true)

    expect(isPathWithinRootSync('../outside/secret.txt', workspace)).toBe(false)
    expect(isPathWithinRootSync('escape-dir/secret.txt', workspace)).toBe(false)
    expect(isPathWithinRootSync('dangling-link', workspace)).toBe(false)
    expect(isPathWithinRootSync('dangling-link/child.txt', workspace)).toBe(false)
    expect(isPathWithinRootSync('~root/.bashrc', workspace)).toBe(false)
    expect(isPathWithinRootSync('file:///etc/passwd', workspace)).toBe(false)
    expect(isPathWithinRootSync(' src/file.ts', workspace)).toBe(false)
  })
})
