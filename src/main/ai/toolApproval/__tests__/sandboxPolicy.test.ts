import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { trustedSandboxPath } from '../sandboxPolicy'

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
