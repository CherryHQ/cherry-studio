import { existsSync, mkdtempSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { PathMap } from '@main/core/paths/pathRegistry'

vi.unmock('@application')

import { Application } from '@main/core/application/Application'

function createPathMap(root: string) {
  return {
    'sys.temp': join(root, 'temp'),
    'app.temp': join(root, 'temp', 'CherryStudio'),
    'feature.browser.import.temp': join(root, 'temp', 'CherryStudio', 'browser-import'),
    'feature.files.data': join(root, 'userData', 'Data', 'Files'),
    'feature.notes.data': join(root, 'userData', 'Data', 'Notes'),
    'feature.agents.system_workspaces': join(root, 'userData', 'Data', 'Agents', 'system'),
    'cherry.bin': join(root, 'home', '.cherrystudio', 'bin'),
    'feature.copilot.token_file': join(root, 'home', '.cherrystudio', 'config', '.copilot_token'),
    'app.database.file': join(root, 'userData', 'Data', 'cherrystudio.sqlite'),
    'app.exe_file': join(root, 'install', 'CherryStudio.exe'),
    'app.extra_resources': join(root, 'resources'),
    'external.openclaw.config': join(root, 'home', '.openclaw'),
    'sys.home': join(root, 'home')
  } satisfies Partial<PathMap>
}

describe('Application.getPath', () => {
  const app = Application.getInstance()
  let root: string
  let paths: ReturnType<typeof createPathMap>

  beforeEach(({ onTestFinished }) => {
    root = mkdtempSync(join(tmpdir(), 'cherry-application-paths-'))
    onTestFinished(() => {
      app.__setPathMapForTesting(null)
      rmSync(root, { recursive: true, force: true })
    })
    paths = createPathMap(root)
    app.__setPathMapForTesting(paths as PathMap)
  })

  it('returns the registered path and creates its directory on first access', () => {
    const expected = paths['feature.files.data']
    expect(existsSync(expected)).toBe(false)
    expect(app.getPath('feature.files.data')).toBe(expected)
    expect(statSync(expected).isDirectory()).toBe(true)
  })

  it.each(['app.temp', 'feature.browser.import.temp'] as const)(
    'recovers %s after cleanup without restarting',
    (key) => {
      rmdirSync(app.getPath(key))

      const scratch = mkdtempSync(app.getPath(key, 'job-'))
      expect(dirname(scratch)).toBe(paths[key])
    }
  )

  it('returns a filename under the registered directory without creating the file', () => {
    const base = paths['feature.files.data']
    const file = app.getPath('feature.files.data', 'valid.txt')
    expect(file).toBe(join(base, 'valid.txt'))
    expect(statSync(base).isDirectory()).toBe(true)
    expect(existsSync(file)).toBe(false)
  })

  it('returns the resolved path for a parent segment or a nested filename', () => {
    const base = paths['feature.files.data']
    expect(app.getPath('feature.files.data', '..' + sep + 'escape')).toBe(join(dirname(base), 'escape'))
    expect(app.getPath('feature.files.data', 'sub' + sep + 'file.txt')).toBe(join(base, 'sub', 'file.txt'))
  })

  it('allows an absolute filename without throwing', () => {
    expect(() => app.getPath('feature.files.data', join(root, 'outside.txt'))).not.toThrow()
  })

  it('throws a clear error before the path registry is initialized', () => {
    app.__setPathMapForTesting(null)
    expect(() => app.getPath('feature.files.data')).toThrowError(/called before application\.initPathRegistry\(\) ran/)
  })

  it.each(['feature.copilot.token_file', 'app.database.file'] as const)(
    'creates the parent directory for %s without creating the file',
    (key) => {
      const file = paths[key]
      expect(app.getPath(key)).toBe(file)
      expect(statSync(dirname(file)).isDirectory()).toBe(true)
      expect(existsSync(file)).toBe(false)
    }
  )

  it.each([
    'app.exe_file',
    'app.extra_resources',
    'feature.agents.system_workspaces',
    'external.openclaw.config',
    'sys.temp',
    'sys.home'
  ] as const)('resolves %s without creating it or its parent', (key) => {
    const expected = paths[key]
    expect(app.getPath(key)).toBe(expected)
    expect(existsSync(expected)).toBe(false)
    if (dirname(expected) !== root) expect(existsSync(dirname(expected))).toBe(false)
  })

  it('creates separate Cherry-owned directories for distinct keys', () => {
    const notes = app.getPath('feature.notes.data')
    const bin = app.getPath('cherry.bin')
    expect(statSync(notes).isDirectory()).toBe(true)
    expect(statSync(bin).isDirectory()).toBe(true)
  })

  it('returns the path after a filesystem failure and avoids retrying mkdir on the next lookup', () => {
    const files = paths['feature.files.data']
    const userData = join(root, 'userData')
    writeFileSync(userData, 'a file blocks creation of the directory tree')

    expect(app.getPath('feature.files.data')).toBe(files)
    rmSync(userData)
    expect(app.getPath('feature.files.data')).toBe(files)
    expect(existsSync(files)).toBe(false)
  })
})
