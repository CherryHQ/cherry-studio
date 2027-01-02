import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { application } from '@application'

import ObsidianVaultService from '../ObsidianVaultService'

vi.mock('@main/core/platform', () => ({ isMac: false, isWin: false }))

let home: string

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'cherry-obsidian-'))
  vi.stubEnv('XDG_CONFIG_HOME', path.join(home, 'config'))
  vi.spyOn(application, 'getPath').mockImplementation((key) => {
    if (key === 'sys.home') return home
    throw new Error(`Unexpected app path: ${key}`)
  })
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true })
})

it.each(['snap/obsidian/current/.config', '.var/app/md.obsidian.Obsidian/config'])(
  'discovers a vault initialized under %s after the first empty lookup',
  async (configRoot) => {
    const service = new ObsidianVaultService()
    expect(service.getVaults()).toEqual([])

    const vaultPath = path.join(home, 'Notes')
    const configDir = path.join(home, configRoot, 'obsidian')
    await mkdir(vaultPath)
    await mkdir(configDir, { recursive: true })
    await writeFile(path.join(vaultPath, 'Welcome.md'), '# Welcome')
    await writeFile(
      path.join(configDir, 'obsidian.json'),
      JSON.stringify({ vaults: { personal: { path: vaultPath } } })
    )

    expect(service.getVaults()).toEqual([{ id: 'personal', name: 'Notes', path: vaultPath }])
    expect(await service.getFilesByVaultId('personal')).toEqual([
      { name: 'Welcome.md', path: 'Welcome.md', type: 'markdown' }
    ])
  }
)
