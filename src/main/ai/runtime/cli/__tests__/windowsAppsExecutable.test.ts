import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resolveUpdatedWindowsAppsExecutable, type WindowsAppsRegistryReader } from '../windowsAppsExecutable'

const APP_MODEL_REPO =
  'Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository'

describe('resolveUpdatedWindowsAppsExecutable', () => {
  let tempRoot: string

  beforeEach(async () => {
    tempRoot = await mkdtemp(path.join(tmpdir(), 'windows-apps-exec-'))
  })

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true })
  })

  it('selects the highest 4-segment version in the same package family and architecture via readdir', async () => {
    const windowsAppsDir = path.join(tempRoot, 'Program Files', 'WindowsApps')
    const stalePath = path.join(
      windowsAppsDir,
      'OpenAI.Codex_26.1212.4238.0_x64__2p2nqsd0c76g0',
      'app',
      'resources',
      'codex.exe'
    )
    const olderVersion = path.join(
      windowsAppsDir,
      'OpenAI.Codex_26.1215.4371.2_x64__2p2nqsd0c76g0',
      'app',
      'resources',
      'codex.exe'
    )
    const highestNumericVersion = path.join(
      windowsAppsDir,
      'OpenAI.Codex_26.1215.4371.10_x64__2p2nqsd0c76g0',
      'app',
      'resources',
      'codex.exe'
    )
    const missingSubpathHigherDir = path.join(
      windowsAppsDir,
      'OpenAI.Codex_26.1299.0.0_x64__2p2nqsd0c76g0',
      'app',
      'other.exe'
    )
    for (const file of [olderVersion, highestNumericVersion, missingSubpathHigherDir]) {
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, 'binary')
    }

    const resolved = await resolveUpdatedWindowsAppsExecutable(stalePath, { isWindows: true })
    expect(resolved).toBe(highestNumericVersion)
  })

  it('falls back to HKCU AppModel Repository registry when WindowsApps readdir fails with EACCES', async () => {
    const staleWinPath =
      'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1212.4238.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe'
    const updatedPackageFullName = 'OpenAI.Codex_26.1215.4371.0_x64__2p2nqsd0c76g0'
    const updatedRoot = `C:\\Program Files\\WindowsApps\\${updatedPackageFullName}`
    const expectedWinPath = `${updatedRoot}\\app\\resources\\codex.exe`

    const readdir = vi.fn(async () => {
      throw Object.assign(new Error('EACCES: permission denied, scandir'), { code: 'EACCES' })
    })
    const existingFiles = new Set([expectedWinPath])
    const stat = vi.fn(async (filePath: string) => {
      if (!existingFiles.has(filePath)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return { isFile: () => true }
    })
    const access = vi.fn(async (filePath: string) => {
      if (!existingFiles.has(filePath)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    })
    const registry: WindowsAppsRegistryReader = {
      enumerateKeys(subkey) {
        if (subkey === `${APP_MODEL_REPO}\\Families\\OpenAI.Codex_2p2nqsd0c76g0`) {
          return [
            'OpenAI.Codex_26.1212.4238.0_x64__2p2nqsd0c76g0',
            updatedPackageFullName,
            'OpenAI.Codex_99.0.0.0_x64__3q3prte1d87h1'
          ]
        }
        return []
      },
      enumerateStringValues(subkey) {
        if (subkey === `${APP_MODEL_REPO}\\Packages\\${updatedPackageFullName}`) {
          return [{ name: 'PackageRootFolder', data: `${updatedRoot}\0` }]
        }
        return []
      }
    }

    const resolved = await resolveUpdatedWindowsAppsExecutable(staleWinPath, {
      isWindows: true,
      readdir,
      stat,
      access,
      readRegistry: async () => registry
    })

    expect(readdir).toHaveBeenCalledWith('C:\\Program Files\\WindowsApps')
    expect(resolved).toBe(expectedWinPath)
  })

  it('falls back to Get-AppxPackage when readdir fails and HKCU registry has no matching entry', async () => {
    const staleWinPath =
      'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1212.4238.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe'
    const updatedRoot = 'D:\\WindowsApps\\OpenAI.Codex_26.1215.4371.0_x64__2p2nqsd0c76g0'
    const expectedWinPath = `${updatedRoot}\\app\\resources\\codex.exe`

    const queryAppxPackages = vi.fn(async () => [
      {
        PackageFullName: 'OpenAI.Codex_99.0.0.0_x64__3q3prte1d87h1',
        InstallLocation: 'D:\\WindowsApps\\OpenAI.Codex_99.0.0.0_x64__3q3prte1d87h1'
      },
      {
        PackageFullName: 'OpenAI.Codex_26.1215.4371.0_x64__2p2nqsd0c76g0',
        InstallLocation: updatedRoot
      }
    ])

    const resolved = await resolveUpdatedWindowsAppsExecutable(staleWinPath, {
      isWindows: true,
      readdir: async () => {
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
      },
      stat: async (filePath) => {
        if (filePath === expectedWinPath) return { isFile: () => true }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      },
      access: async (filePath) => {
        if (filePath !== expectedWinPath) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      },
      readRegistry: async () => ({ enumerateKeys: () => [], enumerateStringValues: () => [] }),
      queryAppxPackages
    })

    expect(queryAppxPackages).toHaveBeenCalledWith('OpenAI.Codex')
    expect(resolved).toBe(expectedWinPath)
  })

  it('rejects different PublisherId, different PackageName, non-WindowsApps paths, and non-Windows platforms', async () => {
    const windowsAppsDir = path.join(tempRoot, 'Program Files', 'WindowsApps')
    const stalePath = path.join(
      windowsAppsDir,
      'OpenAI.Codex_26.1212.4238.0_x64__2p2nqsd0c76g0',
      'app',
      'resources',
      'codex.exe'
    )
    const differentPublisher = path.join(
      windowsAppsDir,
      'OpenAI.Codex_26.1215.4371.0_x64__3q3prte1d87h1',
      'app',
      'resources',
      'codex.exe'
    )
    const differentPackage = path.join(
      windowsAppsDir,
      'Contoso.Codex_26.1215.4371.0_x64__2p2nqsd0c76g0',
      'app',
      'resources',
      'codex.exe'
    )
    const differentArch = path.join(
      windowsAppsDir,
      'OpenAI.Codex_26.1215.4371.0_arm64__2p2nqsd0c76g0',
      'app',
      'resources',
      'codex.exe'
    )
    for (const file of [differentPublisher, differentPackage, differentArch]) {
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, 'binary')
    }

    await expect(resolveUpdatedWindowsAppsExecutable(stalePath, { isWindows: true })).resolves.toBeUndefined()
    await expect(
      resolveUpdatedWindowsAppsExecutable(path.join(tempRoot, 'custom', 'codex.exe'), { isWindows: true })
    ).resolves.toBeUndefined()
    await expect(
      resolveUpdatedWindowsAppsExecutable('C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps\\codex.exe', {
        isWindows: true
      })
    ).resolves.toBeUndefined()

    const validSameFamily = path.join(
      windowsAppsDir,
      'OpenAI.Codex_26.1215.4371.0_x64__2p2nqsd0c76g0',
      'app',
      'resources',
      'codex.exe'
    )
    await mkdir(path.dirname(validSameFamily), { recursive: true })
    await writeFile(validSameFamily, 'binary')
    await expect(resolveUpdatedWindowsAppsExecutable(stalePath, { isWindows: false })).resolves.toBeUndefined()
  })
})
