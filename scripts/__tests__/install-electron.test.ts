import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  buildInstallElectronEnv,
  readElectronDownloadConfig,
  syncElectronDistMarker,
  writeElectronDistMarker
} from '../install-electron.mjs'

describe('install-electron script', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads the custom CherryHQ/electron mirror and customDir from electron-builder.yml', () => {
    const repoRoot = path.resolve(__dirname, '../..')
    const config = readElectronDownloadConfig(repoRoot)
    expect(config).toEqual({
      mirror: 'https://github.com/CherryHQ/electron/releases/download/',
      customDir: 'v45.2.2-20261217'
    })
  })

  it('sets ELECTRON_MIRROR, ELECTRON_CUSTOM_DIR, and lowercase electron_use_remote_checksums while clearing stale npm overrides', () => {
    const env = buildInstallElectronEnv(
      {
        PATH: '/usr/bin',
        npm_config_electron_mirror: 'https://npmmirror.com/mirrors/electron/',
        NPM_CONFIG_ELECTRON_MIRROR: 'https://npmmirror.com/mirrors/electron/',
        ELECTRON_MIRROR: 'https://npmmirror.com/mirrors/electron/'
      },
      {
        mirror: 'https://github.com/CherryHQ/electron/releases/download/',
        customDir: 'v45.2.2-20261217'
      }
    )

    expect(env.ELECTRON_MIRROR).toBe('https://github.com/CherryHQ/electron/releases/download/')
    expect(env.ELECTRON_CUSTOM_DIR).toBe('v45.2.2-20261217')
    expect(env.electron_use_remote_checksums).toBe('1')
    expect(env.npm_config_electron_mirror).toBeUndefined()
    expect(env.NPM_CONFIG_ELECTRON_MIRROR).toBeUndefined()
  })

  it('preserves explicit caller override only when both ELECTRON_MIRROR and ELECTRON_CUSTOM_DIR are provided', () => {
    const env = buildInstallElectronEnv(
      {
        ELECTRON_MIRROR: 'https://mirror.example.com/electron/',
        ELECTRON_CUSTOM_DIR: 'v45.2.2-custom'
      },
      {
        mirror: 'https://github.com/CherryHQ/electron/releases/download/',
        customDir: 'v45.2.2-20261217'
      }
    )

    expect(env.ELECTRON_MIRROR).toBe('https://mirror.example.com/electron/')
    expect(env.ELECTRON_CUSTOM_DIR).toBe('v45.2.2-custom')
    expect(env.electron_use_remote_checksums).toBe('1')
  })

  it('removes stale upstream dist directory when the customDir marker is missing or mismatched', () => {
    const pkgDir = mkdtempSync(path.join(os.tmpdir(), 'install-electron-test-'))
    tempDirs.push(pkgDir)

    mkdirSync(path.join(pkgDir, 'dist'), { recursive: true })
    writeFileSync(path.join(pkgDir, 'dist', 'version'), '45.2.2', 'utf8')
    writeFileSync(path.join(pkgDir, 'path.txt'), 'Electron.app/Contents/MacOS/Electron', 'utf8')

    const first = syncElectronDistMarker(pkgDir, 'v45.2.2-20261217')
    expect(first.cleared).toBe(true)
    expect(existsSync(path.join(pkgDir, 'dist'))).toBe(false)
    expect(existsSync(path.join(pkgDir, 'path.txt'))).toBe(false)

    mkdirSync(path.join(pkgDir, 'dist'), { recursive: true })
    writeElectronDistMarker(first.markerPath, 'v45.2.2-20261217')

    const second = syncElectronDistMarker(pkgDir, 'v45.2.2-20261217')
    expect(second.cleared).toBe(false)
    expect(existsSync(path.join(pkgDir, 'dist'))).toBe(true)
    expect(readFileSync(first.markerPath, 'utf8').trim()).toBe('v45.2.2-20261217')
  })
})
