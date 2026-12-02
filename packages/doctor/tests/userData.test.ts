import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { bootConfigPath, databasePath, defaultUserDataPath, locateUserData } from '../src/paths/userData'

const directories: string[] = []

function home(): string {
  const directory = mkdtempSync(join(tmpdir(), 'doctor-home-'))
  directories.push(directory)
  return directory
}

afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true })
})

describe('user data location', () => {
  it('uses the platform default when nothing else exists', () => {
    const root = home()
    const result = locateUserData({ platform: 'darwin', home: root, env: {} })
    expect(result.selected?.path).toBe(join(root, 'Library', 'Application Support', 'Cherry Studio'))
    expect(result.selected?.source).toBe('default')
    expect(
      defaultUserDataPath({ platform: 'win32', home: root, env: { APPDATA: 'C:/Users/test/AppData/Roaming' } })
    ).toBe(join('C:/Users/test/AppData/Roaming', 'Cherry Studio'))
  })

  it('prefers a portable directory and reads boot-config relocations', () => {
    const root = home()
    const portable = join(root, 'data')
    const relocated = join(root, 'relocated')
    mkdirSync(portable, { recursive: true })
    mkdirSync(relocated, { recursive: true })

    const portableResult = locateUserData({
      platform: 'linux',
      home: root,
      env: { PORTABLE_EXECUTABLE_DIR: root },
      override: undefined
    })
    expect(portableResult.candidates[0]).toEqual({ path: portable, source: 'portable' })

    mkdirSync(join(root, '.cherrystudio'), { recursive: true })
    writeFileSync(
      bootConfigPath(root),
      JSON.stringify({ 'app.user_data_path': { '/opt/Cherry Studio/cherry-studio': relocated } })
    )
    const relocatedResult = locateUserData({
      platform: 'linux',
      home: root,
      env: {},
      executable: '/opt/Cherry Studio/cherry-studio'
    })
    expect(relocatedResult.candidates.some((entry) => entry.path === relocated && entry.source === 'boot-config')).toBe(
      true
    )
  })

  it('derives the database path from the data directory', () => {
    expect(databasePath('/data/cherry')).toBe(join('/data/cherry', 'Data', 'cherrystudio.sqlite'))
  })
})
