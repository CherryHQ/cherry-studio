import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { resolveSandbox, trustedSandboxPath } from '../sandboxPolicy'

describe('trustedSandboxPath', () => {
  let root: string
  beforeAll(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'cherry-sandbox-path-')))
    await mkdir(path.join(root, 'workspace', 'bin'), { recursive: true })
    await symlink(path.join(root, 'workspace'), path.join(root, 'linked'))
    await mkdir(path.join(root, 'outside-bin'))
    await symlink(path.join(root, 'outside-bin'), path.join(root, 'workspace', 'outward'))
  })
  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  // Catches a PATH entry the session can repoint, or one it can plant into, surviving the filter.
  it('drops empty, relative and workspace entries, including links into or out of it and ones not created yet', async () => {
    const workspace = path.join(root, 'workspace')
    const entries = [
      '',
      '.',
      'node_modules/.bin',
      path.join(workspace, 'bin'),
      path.join(root, 'linked', 'bin'),
      path.join(root, 'linked', 'later', 'bin'),
      path.join(workspace, 'outward'),
      '/usr/local/bin',
      '/usr/bin'
    ]

    await expect(trustedSandboxPath(entries.join(path.delimiter), [workspace])).resolves.toBe(
      ['/usr/local/bin', '/usr/bin'].join(path.delimiter)
    )
  })

  it('keeps a sibling whose name only starts with a root', async () => {
    const sibling = path.join(root, 'workspace-tools')

    await expect(trustedSandboxPath(sibling, [path.join(root, 'workspace')])).resolves.toBe(sibling)
  })
})

describe('resolveSandbox', () => {
  const home = '/Users/probe'
  const session = { homeDir: home, sessionPaths: [`${home}/work`], logsDir: `${home}/logs`, path: '/usr/bin' }

  it('gives no sandbox to an Agent without an overlay', async () => {
    await expect(resolveSandbox(undefined, session)).resolves.toBeUndefined()
  })

  it('reads the session paths, logs, trusted PATH entries and git config, without the PATH entries a session can plant into', async () => {
    const resolved = await resolveSandbox(
      { writablePaths: ['~/cache'] },
      { ...session, path: [`${home}/work/node_modules/.bin`, `${home}/.local/bin`, '/usr/bin'].join(path.delimiter) }
    )

    expect(resolved?.trustedPath).toBe([`${home}/.local/bin`, '/usr/bin'].join(path.delimiter))
    expect(resolved?.policy.readablePaths).toEqual([
      `${home}/work`,
      `${home}/cache`,
      `${home}/logs`,
      `${home}/.local/bin`,
      '/usr/bin',
      `${home}/.gitconfig`,
      `${home}/.config/git/config`,
      `${home}/.config/git/ignore`,
      `${home}/.config/git/attributes`
    ])
  })

  it('keeps a PATH entry naming home or an ancestor searchable but never readable', async () => {
    const resolved = await resolveSandbox(
      {},
      { ...session, path: [`${home}/`, '/Users', '/', `${home}/.local/bin`, '/usr/bin'].join(path.delimiter) }
    )

    expect(resolved?.trustedPath).toBe(
      [`${home}/`, '/Users', '/', `${home}/.local/bin`, '/usr/bin'].join(path.delimiter)
    )
    expect(resolved?.policy.readablePaths).toContain(`${home}/.local/bin`)
    expect(resolved?.policy.readablePaths).not.toEqual(expect.arrayContaining([home]))
    expect(resolved?.policy.readablePaths).not.toContain('/Users')
    expect(resolved?.policy.readablePaths).not.toContain('/')
  })

  it.each([
    ['the home directory', '~'],
    ['the home directory by absolute path', '/Users/probe/'],
    ['an ancestor of home', '/Users'],
    ['the filesystem root', '/'],
    ['a relative path', 'docs']
  ])('drops an overlay readable path that is %s', async (_label, entry) => {
    const resolved = await resolveSandbox({ readablePaths: [entry, '~/docs'] }, session)

    expect(resolved?.policy.readablePaths).toContain(`${home}/docs`)
    expect(resolved?.policy.readablePaths).not.toContain(entry)
    expect(resolved?.policy.readablePaths.filter((readable) => home.startsWith(readable))).toEqual([])
  })
})
