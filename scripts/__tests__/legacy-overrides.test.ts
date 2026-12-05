import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { Arch } from 'electron-builder'
import { afterEach, describe, expect, it } from 'vitest'

import afterPack from '../packaging/after-pack'
import { prepareLegacyNativeAddons } from '../packaging/before-pack'
import {
  backupAddonBeforeReplace,
  getBackupRoot,
  getLegacyOverrideSpec,
  LEGACY_OVERRIDES,
  resolveLegacyTargetKey,
  restoreLegacyNativeAddons
} from '../packaging/legacy-overrides'

const tempRoots: string[] = []

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function makeTempProject() {
  const root = mkdtempSync(path.join(tmpdir(), 'legacy-overrides-test-'))
  tempRoots.push(root)
  mkdirSync(path.join(root, 'node_modules'), { recursive: true })
  return root
}

describe('legacy-overrides configuration', () => {
  it('declares valid target specs and returns empty overrides for modern builds', () => {
    expect(resolveLegacyTargetKey('win7', 'x64')).toBe('win7-x64')
    expect(resolveLegacyTargetKey(null, 'x64')).toBeNull()
    expect(getLegacyOverrideSpec(null, 'x64')).toEqual({ replace: [], strip: [] })

    for (const targetKey of Object.keys(LEGACY_OVERRIDES.targets)) {
      const [legacyTarget, arch] = targetKey.split('-')
      const spec = getLegacyOverrideSpec(legacyTarget, arch)
      for (const addon of spec.replace) {
        expect(addon.packageName, `${targetKey} missing packageName`).toBeTruthy()
        expect(addon.binaryFile, `${targetKey}/${addon.packageName} missing binaryFile`).toBeTruthy()
        expect(addon.sha256, `${targetKey}/${addon.packageName} invalid sha256`).toMatch(/^[0-9a-f]{64}$/)
        expect(addon.tarballUrl, `${targetKey}/${addon.packageName} invalid URL`).toMatch(/^https:\/\//)
      }
      expect(Array.isArray(spec.strip)).toBe(true)
    }

    const mac12ArmSpec = getLegacyOverrideSpec('mac12', 'arm64')
    expect(mac12ArmSpec.replace).toHaveLength(1)
    expect(mac12ArmSpec.replace[0]).toMatchObject({
      packageName: 'sqlite-vec-amalgamation',
      targetPackageName: '@aiany/sqlite-vec-darwin-arm64',
      version: '0.1.6',
      binaryFile: 'vec0.dylib',
      compile: {
        sourceFile: 'sqlite-vec.c',
        includePackage: 'better-sqlite3',
        includeSubdir: 'deps/sqlite3',
        arch: 'arm64',
        minMacosVersion: '12.0',
        defines: ['SQLITE_VEC_ENABLE_NEON']
      }
    })
  })
})

describe('legacy-overrides node_modules backup and restore', () => {
  it('restores single-file native binary replacements cleanly and removes the backup directory', () => {
    const root = makeTempProject()
    const pkgDir = path.join(root, 'node_modules/@node-rs/xxhash-win32-x64-msvc')
    mkdirSync(pkgDir, { recursive: true })
    const binaryPath = path.join(pkgDir, 'xxhash.win32-x64-msvc.node')
    writeFileSync(binaryPath, 'modern-1.7.6-binary')

    const addon = { packageName: '@node-rs/xxhash-win32-x64-msvc', binaryFile: 'xxhash.win32-x64-msvc.node' }
    backupAddonBeforeReplace(root, addon, pkgDir)
    writeFileSync(binaryPath, 'win7-1.7.0-binary')

    // A repeated backup call while already patched must keep the original modern snapshot.
    backupAddonBeforeReplace(root, addon, pkgDir)

    expect(restoreLegacyNativeAddons(root)).toBe(true)
    expect(readFileSync(binaryPath, 'utf8')).toBe('modern-1.7.6-binary')
    expect(existsSync(getBackupRoot(root))).toBe(false)
    expect(restoreLegacyNativeAddons(root)).toBe(false)
  })

  it('restores full replacePackage directories and deletes legacy-only files', () => {
    const root = makeTempProject()
    const sharpDir = path.join(root, 'node_modules/@img/sharp-win32-x64')
    mkdirSync(path.join(sharpDir, 'lib'), { recursive: true })
    writeFileSync(path.join(sharpDir, 'index.cjs'), 'modern-0.35.5-entry')
    writeFileSync(path.join(sharpDir, 'lib/libvips-cpp-8.18.7.dll'), 'modern-cpp-dll')
    writeFileSync(path.join(sharpDir, 'lib/sharp-win32-x64-0.35.5.node'), 'modern-sharp-node')

    const addon = {
      packageName: '@img/sharp-win32-x64',
      binaryFile: 'lib/sharp-win32-x64.node',
      replacePackage: true
    }
    backupAddonBeforeReplace(root, addon, sharpDir)

    // Simulate Win7 0.33.0 replacement deleting 0.35.5 files and adding 0.33.0 filenames.
    rmSync(path.join(sharpDir, 'index.cjs'))
    rmSync(path.join(sharpDir, 'lib/libvips-cpp-8.18.7.dll'))
    rmSync(path.join(sharpDir, 'lib/sharp-win32-x64-0.35.5.node'))
    writeFileSync(path.join(sharpDir, 'lib/libvips-cpp.dll'), 'win7-0.33.0-cpp-dll')
    writeFileSync(path.join(sharpDir, 'lib/sharp-win32-x64.node'), 'win7-0.33.0-node')

    expect(restoreLegacyNativeAddons(root)).toBe(true)
    expect(readFileSync(path.join(sharpDir, 'index.cjs'), 'utf8')).toBe('modern-0.35.5-entry')
    expect(readFileSync(path.join(sharpDir, 'lib/libvips-cpp-8.18.7.dll'), 'utf8')).toBe('modern-cpp-dll')
    expect(readFileSync(path.join(sharpDir, 'lib/sharp-win32-x64-0.35.5.node'), 'utf8')).toBe('modern-sharp-node')
    expect(existsSync(path.join(sharpDir, 'lib/libvips-cpp.dll'))).toBe(false)
    expect(existsSync(path.join(sharpDir, 'lib/sharp-win32-x64.node'))).toBe(false)
    expect(existsSync(getBackupRoot(root))).toBe(false)
  })

  it('heals leftover legacy backups when prepareLegacyNativeAddons starts a modern build', async () => {
    const root = makeTempProject()
    const pkgDir = path.join(root, 'node_modules/@node-rs/xxhash-win32-x64-msvc')
    mkdirSync(pkgDir, { recursive: true })
    const binaryPath = path.join(pkgDir, 'xxhash.win32-x64-msvc.node')
    writeFileSync(binaryPath, 'modern-binary')

    backupAddonBeforeReplace(
      root,
      { packageName: '@node-rs/xxhash-win32-x64-msvc', binaryFile: 'xxhash.win32-x64-msvc.node' },
      pkgDir
    )
    writeFileSync(binaryPath, 'stale-win7-binary')

    await prepareLegacyNativeAddons({
      arch: Arch.x64,
      packager: {
        projectDir: root,
        platform: { name: 'windows' },
        config: { electronVersion: '45.2.2' }
      }
    })

    expect(readFileSync(binaryPath, 'utf8')).toBe('modern-binary')
    expect(existsSync(getBackupRoot(root))).toBe(false)
  })

  it('restores legacy addon backups in afterPack finally even when packing stops', async () => {
    const root = makeTempProject()
    const pkgDir = path.join(root, 'node_modules/@node-rs/xxhash-win32-x64-msvc')
    mkdirSync(pkgDir, { recursive: true })
    const binaryPath = path.join(pkgDir, 'xxhash.win32-x64-msvc.node')
    writeFileSync(binaryPath, 'modern-binary')

    backupAddonBeforeReplace(
      root,
      { packageName: '@node-rs/xxhash-win32-x64-msvc', binaryFile: 'xxhash.win32-x64-msvc.node' },
      pkgDir
    )
    writeFileSync(binaryPath, 'win7-binary')

    const appOutDir = path.join(root, 'out')
    const resourcesDir = path.join(appOutDir, 'resources')
    mkdirSync(resourcesDir, { recursive: true })

    await expect(
      afterPack({
        arch: Arch.x64,
        electronPlatformName: 'win32',
        appOutDir,
        packager: {
          projectDir: root,
          platform: { name: 'windows' },
          config: {
            electronVersion: '44.11.6',
            electronDownload: { mirror: 'https://github.com/Alex313031/electron-legacy/releases/download/' }
          },
          getResourcesDir: () => {
            throw new Error('simulated afterPack failure')
          }
        }
      })
    ).rejects.toThrow('simulated afterPack failure')

    expect(readFileSync(binaryPath, 'utf8')).toBe('modern-binary')
    expect(existsSync(getBackupRoot(root))).toBe(false)
  })
})
