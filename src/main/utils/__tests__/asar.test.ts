import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { app } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { toAsarUnpackedPath } from '../asar'

vi.mock('electron', () => ({ app: { isPackaged: true, getAppPath: vi.fn() } }))

describe('toAsarUnpackedPath', () => {
  let root: string
  let resources: string
  let archive: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cherry-asar-'))
    resources = join(root, 'resources')
    mkdirSync(resources)
    archive = join(resources, 'app.asar')
    writeFileSync(archive, '')
    vi.mocked(app.getAppPath).mockReturnValue(archive)
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('maps a resolved native extension when the app was launched through a directory link', () => {
    const link = join(root, 'linked-resources')
    symlinkSync(resources, link, 'junction')
    vi.mocked(app.getAppPath).mockReturnValue(join(link, 'app.asar'))

    const extension = join('node_modules', '@aiany', 'sqlite-vec-windows-x64', 'vec0.dll')
    const realArchive = realpathSync(archive)
    expect(toAsarUnpackedPath(join(realArchive, extension))).toBe(join(realArchive + '.unpacked', extension))
  })

  it('still maps the launch path itself and its children', () => {
    expect(toAsarUnpackedPath(archive)).toBe(archive + '.unpacked')
    expect(toAsarUnpackedPath(join(archive, 'bin', 'git'))).toBe(join(archive + '.unpacked', 'bin', 'git'))
  })

  it('leaves unrelated archives and already unpacked files alone', () => {
    const other = join(root, 'other', 'app.asar', 'vec0.dll')
    const unpacked = join(archive + '.unpacked', 'vec0.dll')
    expect(toAsarUnpackedPath(other)).toBe(other)
    expect(toAsarUnpackedPath(unpacked)).toBe(unpacked)
  })

  it('leaves the input alone if the launch archive cannot be resolved', () => {
    vi.mocked(app.getAppPath).mockReturnValue(join(root, 'missing', 'app.asar'))
    const extension = join(archive, 'vec0.dll')
    expect(toAsarUnpackedPath(extension)).toBe(extension)
  })
})
