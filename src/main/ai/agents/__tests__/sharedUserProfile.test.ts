import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { readSharedUserProfileSource, resolveSharedUserProfile } from '../sharedUserProfile'

const profile = (marker: string) =>
  `Name: Vincent\nPreferred address: Vincent\nTimezone: UTC+8\nLanguage: English\nMarker: ${marker}\nUses agents for coding and research.`

describe('resolveSharedUserProfile', () => {
  let root = ''

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'shared-user-profile-'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  async function writeSibling(agentId: string, content: string, mtime: string, fileName = 'USER.md') {
    const dir = path.join(root, agentId)
    await mkdir(dir, { recursive: true })
    const userPath = path.join(dir, fileName)
    await writeFile(userPath, content)
    const date = new Date(mtime)
    await utimes(userPath, date, date)
    return userPath
  }

  it('returns the newest substantive sibling profile', async () => {
    await writeSibling('older-agent', profile('older'), '2026-01-01T00:00:00Z')
    const newestPath = await writeSibling('newer-agent', profile('newer'), '2026-06-01T00:00:00Z')

    const result = await resolveSharedUserProfile(root)

    expect(result?.agentId).toBe('newer-agent')
    expect(result?.userPath).toBe(newestPath)
    expect(result?.content).toContain('Marker: newer')
  })

  it('resolves USER.md case-insensitively', async () => {
    await writeSibling('mixed-case', profile('mixed'), '2026-01-01T00:00:00Z', 'User.md')

    const result = await resolveSharedUserProfile(root)

    expect(result?.agentId).toBe('mixed-case')
  })

  it('skips empty and template-only profiles even when newest', async () => {
    await writeSibling('real-profile', profile('real'), '2026-01-01T00:00:00Z')
    await writeSibling('empty-profile', '', '2026-07-01T00:00:00Z')
    await writeSibling('template-profile', '# User\n\n## Name\n\nTodo: fill this in.', '2026-08-01T00:00:00Z')

    const result = await resolveSharedUserProfile(root)

    expect(result?.agentId).toBe('real-profile')
  })

  it('excludes non-agent directories and excluded ids', async () => {
    await writeSibling('system', profile('system'), '2026-09-01T00:00:00Z')
    await writeSibling('.claude', profile('runtime-home'), '2026-09-01T00:00:00Z')
    await writeSibling('builtin-ish', profile('builtin'), '2026-08-01T00:00:00Z')
    await writeSibling('user-agent', profile('mine'), '2026-01-01T00:00:00Z')

    const result = await resolveSharedUserProfile(root, {
      excludeAgentIds: ['builtin-ish', 'brand-new-agent']
    })

    expect(result?.agentId).toBe('user-agent')
  })

  it('skips oversized profiles even when newest', async () => {
    await writeSibling('real-profile', profile('real'), '2026-01-01T00:00:00Z')
    await writeSibling('oversized-profile', `${profile('oversized')}\n${'x'.repeat(1_000_001)}`, '2026-09-01T00:00:00Z')

    const result = await resolveSharedUserProfile(root)

    expect(result?.agentId).toBe('real-profile')
  })

  it('only considers eligible (still-active) agents when an allowlist is given', async () => {
    // A trashed/deleted Agent leaves its directory behind; its profile must
    // never be copied into a new Agent once it is off the active allowlist.
    await writeSibling('deleted-agent', profile('deleted'), '2026-09-01T00:00:00Z')
    await writeSibling('active-agent', profile('active'), '2026-01-01T00:00:00Z')

    const result = await resolveSharedUserProfile(root, { eligibleAgentIds: ['active-agent'] })

    expect(result?.agentId).toBe('active-agent')
    await expect(resolveSharedUserProfile(root, { eligibleAgentIds: [] })).resolves.toBeUndefined()
  })

  it('reads one recorded source by id for deferred desktop presentation', async () => {
    await writeSibling('source-agent', profile('deferred'), '2026-01-01T00:00:00Z')
    await writeSibling('template-agent', '# User\n\n## Name\n\nTodo: fill this in.', '2026-06-01T00:00:00Z')

    const source = await readSharedUserProfileSource(root, 'source-agent')

    expect(source?.agentId).toBe('source-agent')
    expect(source?.content).toContain('Marker: deferred')
    // Template-only, missing, and malformed ids never present as a profile.
    await expect(readSharedUserProfileSource(root, 'template-agent')).resolves.toBeUndefined()
    await expect(readSharedUserProfileSource(root, 'missing-agent')).resolves.toBeUndefined()
    await expect(readSharedUserProfileSource(root, '../outside')).resolves.toBeUndefined()
  })

  it('returns undefined when the root does not exist', async () => {
    await expect(resolveSharedUserProfile(path.join(root, 'missing'))).resolves.toBeUndefined()
  })

  it('returns undefined when no sibling qualifies', async () => {
    await writeSibling('only-empty', 'short', '2026-01-01T00:00:00Z')

    await expect(resolveSharedUserProfile(root)).resolves.toBeUndefined()
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- The fixture creates a POSIX symbolic link.
  it.skipIf(process.platform === 'win32')('never follows a symlinked USER.md', async () => {
    const outside = path.join(root, 'outside.md')
    await writeFile(outside, profile('outside'))
    const dir = path.join(root, 'linked-agent')
    await mkdir(dir, { recursive: true })
    await symlink(outside, path.join(dir, 'USER.md'))
    await writeSibling('real-agent', profile('real'), '2026-01-01T00:00:00Z')

    const result = await resolveSharedUserProfile(root)

    expect(result?.agentId).toBe('real-agent')
  })

  it('never follows a symlinked source agent directory for a recorded source', async () => {
    const outsideDir = path.join(root, 'outside-agent')
    await mkdir(outsideDir, { recursive: true })
    await writeFile(path.join(outsideDir, 'USER.md'), profile('outside'))
    await symlink(outsideDir, path.join(root, 'linked-agent'), process.platform === 'win32' ? 'junction' : 'dir')

    await expect(readSharedUserProfileSource(root, 'linked-agent')).resolves.toBeUndefined()
  })

  it('returns undefined for a symlinked agents root', async () => {
    const realRoot = path.join(root, 'real-agents')
    await mkdir(realRoot)
    await writeSiblingAt(realRoot, 'agent-a', profile('linked-root'), '2026-01-01T00:00:00Z')
    const linkedRoot = path.join(root, 'linked-agents')
    await symlink(realRoot, linkedRoot, process.platform === 'win32' ? 'junction' : 'dir')

    await expect(resolveSharedUserProfile(linkedRoot)).resolves.toBeUndefined()
  })

  async function writeSiblingAt(atRoot: string, agentId: string, content: string, mtime: string) {
    const dir = path.join(atRoot, agentId)
    await mkdir(dir, { recursive: true })
    const userPath = path.join(dir, 'USER.md')
    await writeFile(userPath, content)
    const date = new Date(mtime)
    await utimes(userPath, date, date)
  }
})
