/**
 * Guards the prebuilt-package check in before-pack.js. CI never runs electron-builder,
 * so this is the only place the check is exercised: it fails here if `pnpm install`
 * stopped materialising both CPU architectures for the host OS — the packaging bug that
 * shipped a macOS x64 build without `@img/sharp-darwin-x64`.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { Arch } from 'electron-builder'
import { create as createTarball } from 'tar'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parse } from 'yaml'

// CJS build script — vitest interops the module.exports fine.
import {
  assertPrebuiltPackages,
  defaultInstallWin7Addon,
  getNativeModuleFilters,
  isMac12Packaging,
  isWin7Packaging,
  keepPackages,
  MAC12_PREBUILT_ADDONS,
  prepareLegacyNativeAddons,
  prepareNativeModulesForElectron,
  prepareSystemSpeechHelper,
  prepareWin7NativeAddons,
  resolveBuildTargetContext,
  resolveElectronHeaderUrl,
  WIN7_PREBUILT_ADDONS
} from '../packaging/before-pack'
import { restoreLegacyNativeAddons } from '../packaging/legacy-overrides'

const require = createRequire(import.meta.url)

const hostPlatform = process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'win32' : 'linux'
const foreignPlatform = hostPlatform === 'darwin' ? 'win32' : 'darwin'

describe('prepareSystemSpeechHelper', () => {
  it('ships the x64 helper once and removes it before an ARM64 packaging pass', () => {
    const config = parse(readFileSync('electron-builder.yml', 'utf8'))
    const originalResources = [...config.win.extraResources]
    const context = { arch: Arch.x64, packager: { platform: { name: 'windows' }, config } }
    const build = vi.fn()

    prepareSystemSpeechHelper(context, build)
    prepareSystemSpeechHelper(context, build)
    expect(config.win.extraResources).toEqual([
      ...originalResources,
      {
        from: 'native/system-speech/dist/native/win32-x64/cherry-system-speech.exe',
        to: 'system-speech/cherry-system-speech.exe'
      }
    ])

    context.arch = Arch.arm64
    prepareSystemSpeechHelper(context, () => {
      throw new Error('ARM64 must not build an x64 helper')
    })
    expect(config.win.extraResources).toEqual(originalResources)
    expect(config.win.signtoolOptions.sign).toBe('scripts/packaging/win-sign.js')
  })

  it('fails an x64 package when native compilation fails', () => {
    const config = parse(readFileSync('electron-builder.yml', 'utf8'))
    const context = { arch: Arch.x64, packager: { platform: { name: 'windows' }, config } }
    expect(() =>
      prepareSystemSpeechHelper(context, () => {
        throw new Error('native compilation failed')
      })
    ).toThrow('native compilation failed')
    expect(config.win.extraResources.some((resource: { to: string }) => resource.to.startsWith('system-speech/'))).toBe(
      false
    )
  })
})

describe('assertPrebuiltPackages', () => {
  it.each(['arm64', 'x64'])('passes for the host platform on %s', (arch) => {
    expect(() => assertPrebuiltPackages(hostPlatform, arch)).not.toThrow()
  })

  it('keeps the target DataChannel binding and rejects a missing target package', () => {
    const targetName =
      hostPlatform === 'linux'
        ? '@node-datachannel/linux-x64-gnu'
        : hostPlatform === 'win32'
          ? '@node-datachannel/win32-x64-msvc'
          : '@node-datachannel/darwin-x64'
    const foreignName =
      foreignPlatform === 'darwin' ? '@node-datachannel/darwin-x64' : '@node-datachannel/win32-x64-msvc'
    const filters = getNativeModuleFilters(hostPlatform, 'x64')

    expect(filters).not.toContain(`!**/node_modules/${targetName}/**`)
    expect(filters).toContain(`!**/node_modules/${foreignName}/**`)
    expect(() => assertPrebuiltPackages(foreignPlatform, 'x64')).toThrow(foreignName)
  })

  it('reports the missing packages by name', () => {
    // Only the host OS's binaries are installed (supportedArchitectures.os is `current`),
    // so another platform stands in for an install that skipped an architecture.
    expect(() => assertPrebuiltPackages(foreignPlatform, 'x64')).toThrow(
      /Missing prebuilt packages for .+-x64: .*@img\/sharp-/
    )
  })
})

describe('prepareNativeModulesForElectron', () => {
  it.each([
    ['mac', Arch.arm64, 'darwin-arm64'],
    ['windows', Arch.x64, 'win32-x64']
  ])('replaces the preferred %s prebuild with the source output', async (platformName, arch, target) => {
    const projectDir = mkdtempSync(path.join(tmpdir(), 'sqlite-rebuild-'))
    const moduleDir = path.join(projectDir, 'node_modules/better-sqlite3')
    const previous = process.env.npm_package_config_node_gyp_force_build
    mkdirSync(path.join(moduleDir, 'prebuilds'), { recursive: true })
    writeFileSync(path.join(moduleDir, 'package.json'), '{"name":"better-sqlite3"}')
    writeFileSync(path.join(moduleDir, `prebuilds/${target}.node`), 'bundled')
    writeFileSync(path.join(moduleDir, 'prebuilds/linux-x64.node'), 'other-target')
    const context = {
      arch,
      packager: { projectDir, platform: { name: platformName }, config: { electronVersion: '45.2.2' } }
    }
    try {
      await prepareNativeModulesForElectron(context, async () => {
        if (process.env.npm_package_config_node_gyp_force_build !== '1') return
        mkdirSync(path.join(moduleDir, 'build/Release'), { recursive: true })
        writeFileSync(path.join(moduleDir, 'build/Release/better_sqlite3.node'), 'compiled')
      })
      expect(readFileSync(path.join(moduleDir, `prebuilds/${target}.node`), 'utf8')).toBe('compiled')
      expect(readFileSync(path.join(moduleDir, 'prebuilds/linux-x64.node'), 'utf8')).toBe('other-target')
      expect(process.env.npm_package_config_node_gyp_force_build).toBe(previous)

      await expect(
        prepareNativeModulesForElectron(context, async () => {
          throw new Error('compiler failed')
        })
      ).rejects.toThrow('compiler failed')
      expect(process.env.npm_package_config_node_gyp_force_build).toBe(previous)
      expect(readFileSync(path.join(moduleDir, `prebuilds/${target}.node`), 'utf8')).toBe('compiled')
      await expect(prepareNativeModulesForElectron(context, async () => {})).rejects.toThrow('ENOENT')
      expect(process.env.npm_package_config_node_gyp_force_build).toBe(previous)
    } finally {
      rmSync(projectDir, { recursive: true, force: true })
    }
  })

  it.each([
    [Arch.arm64, 'arm64'],
    [Arch.x64, 'x64']
  ])('uses the pinned Linux artifact for %s without rebuilding', async (arch, archName) => {
    const rebuild = vi.fn(async () => {})
    const ensureLinuxArtifact = vi.fn(() => ({
      cached: true,
      inspection: { sha256: 'sha256' }
    }))

    await prepareNativeModulesForElectron(
      {
        arch,
        packager: {
          projectDir: path.resolve(import.meta.dirname, '../..'),
          platform: { name: 'linux' },
          config: { electronVersion: '41.8.0' }
        }
      },
      rebuild,
      ensureLinuxArtifact
    )

    expect(ensureLinuxArtifact).toHaveBeenCalledWith({
      projectRoot: path.resolve(import.meta.dirname, '../..'),
      arch: archName
    })
    expect(rebuild).not.toHaveBeenCalled()
  })

  it('passes electron-legacy headerURL when packaging win7 and omits it for mac12', async () => {
    const win7Config = require('../../electron-builder.win7.config.cjs')
    const mac12Config = require('../../electron-builder.mac12.config.cjs')
    const projectDir = mkdtempSync(path.join(tmpdir(), 'sqlite-legacy-rebuild-'))
    const moduleDir = path.join(projectDir, 'node_modules/better-sqlite3')
    mkdirSync(path.join(moduleDir, 'prebuilds'), { recursive: true })
    writeFileSync(path.join(moduleDir, 'package.json'), '{"name":"better-sqlite3"}')

    try {
      const win7Rebuild = vi.fn(async () => {
        mkdirSync(path.join(moduleDir, 'build/Release'), { recursive: true })
        writeFileSync(path.join(moduleDir, 'build/Release/better_sqlite3.node'), 'win7-compiled')
      })
      await prepareNativeModulesForElectron(
        {
          arch: Arch.x64,
          packager: { projectDir, platform: { name: 'windows' }, config: win7Config }
        },
        win7Rebuild
      )
      expect(win7Rebuild).toHaveBeenCalledWith(
        expect.objectContaining({
          electronVersion: win7Config.electronVersion,
          platform: 'win32',
          arch: 'x64',
          headerURL: 'https://thorium.rocks/electron-legacy/headers'
        })
      )

      const mac12Rebuild = vi.fn(async () => {
        mkdirSync(path.join(moduleDir, 'build/Release'), { recursive: true })
        writeFileSync(path.join(moduleDir, 'build/Release/better_sqlite3.node'), 'mac12-compiled')
      })
      await prepareNativeModulesForElectron(
        {
          arch: Arch.arm64,
          packager: { projectDir, platform: { name: 'mac' }, config: mac12Config }
        },
        mac12Rebuild
      )
      expect(mac12Rebuild).toHaveBeenCalledWith(
        expect.not.objectContaining({
          headerURL: expect.anything()
        })
      )
      expect(mac12Rebuild).toHaveBeenCalledWith(
        expect.objectContaining({
          electronVersion: mac12Config.electronVersion,
          platform: 'darwin',
          arch: 'arm64'
        })
      )
    } finally {
      rmSync(projectDir, { recursive: true, force: true })
    }
  })
})

describe('legacy electron-builder configs and header resolution', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('prefers CHERRY_ELECTRON_HEADER_URL over mirror auto-detection', () => {
    const win7Config = require('../../electron-builder.win7.config.cjs')
    const mac12Config = require('../../electron-builder.mac12.config.cjs')

    expect(resolveElectronHeaderUrl({ packager: { platform: { name: 'windows' }, config: win7Config } })).toBe(
      'https://thorium.rocks/electron-legacy/headers'
    )
    expect(resolveElectronHeaderUrl({ packager: { platform: { name: 'mac' }, config: mac12Config } })).toBeUndefined()

    vi.stubEnv('CHERRY_ELECTRON_HEADER_URL', 'https://headers.example.test/electron')
    expect(resolveElectronHeaderUrl({ packager: { platform: { name: 'mac' }, config: mac12Config } })).toBe(
      'https://headers.example.test/electron'
    )
  })

  it('exposes valid win7 and mac12 packaging configs', () => {
    const win7Config = require('../../electron-builder.win7.config.cjs')
    const mac12Config = require('../../electron-builder.mac12.config.cjs')

    expect(win7Config).toMatchObject({
      extends: './electron-builder.yml',
      electronVersion: '44.11.6',
      npmRebuild: false,
      electronDownload: {
        mirror: 'https://github.com/Alex313031/electron-legacy/releases/download/',
        customDir: 'v44.11.6'
      },
      nsis: {
        include: 'build/nsis-installer-win7.nsh'
      }
    })

    expect(mac12Config).toMatchObject({
      extends: './electron-builder.yml',
      electronVersion: '43.8.13',
      npmRebuild: false,
      mac: {
        minimumSystemVersion: '12.0.0'
      }
    })
  })

  it('substitutes Win7-compatible pre-Rust-1.78 native addons and CLI tools only during Win7 x64 packaging', async () => {
    const win7Config = require('../../electron-builder.win7.config.cjs')
    const mac12Config = require('../../electron-builder.mac12.config.cjs')
    const { resolveToolsForTarget, TOOLS, WIN7_TOOL_OVERRIDES } = require('../download-binaries')

    const win7Context = {
      arch: Arch.x64,
      packager: { projectDir: '/repo', platform: { name: 'windows' }, config: win7Config }
    }
    const mac12Context = {
      arch: Arch.arm64,
      packager: { projectDir: '/repo', platform: { name: 'mac' }, config: mac12Config }
    }

    expect(isWin7Packaging(win7Context)).toBe(true)
    expect(isWin7Packaging(mac12Context)).toBe(false)

    const installedAddons: string[] = []
    await prepareWin7NativeAddons(win7Context, async (addon: { packageName: string; version: string }) => {
      installedAddons.push(`${addon.packageName}@${addon.version}`)
    })
    expect(installedAddons).toEqual([
      '@node-rs/xxhash-win32-x64-msvc@1.7.0',
      'node-screenshots-win32-x64-msvc@0.2.0',
      '@napi-rs/canvas-win32-x64-msvc@0.1.52',
      '@img/sharp-win32-x64@0.33.0'
    ])
    expect(WIN7_PREBUILT_ADDONS).toHaveLength(4)

    const macAddons: string[] = []
    await prepareWin7NativeAddons(mac12Context, async (addon: { packageName: string }) => {
      macAddons.push(addon.packageName)
    })
    expect(macAddons).toEqual([])

    expect(isMac12Packaging(mac12Context)).toBe(true)
    expect(resolveBuildTargetContext(mac12Context)).toMatchObject({
      platform: 'darwin',
      arch: 'arm64',
      electronVersion: '43.8.13',
      legacyTarget: 'mac12'
    })

    const mac12X64Context = {
      arch: Arch.x64,
      packager: { projectDir: '/repo', platform: { name: 'mac' }, config: mac12Config }
    }
    const mac12Installed: string[] = []
    await prepareLegacyNativeAddons(
      mac12X64Context,
      async (addon: { packageName: string; targetPackageName?: string; version: string }) => {
        mac12Installed.push(`${addon.packageName}@${addon.version}->${addon.targetPackageName}`)
      }
    )
    expect(mac12Installed).toEqual(['sqlite-vec-darwin-x64@0.1.6->@aiany/sqlite-vec-darwin-x64'])
    expect(MAC12_PREBUILT_ADDONS).toHaveLength(1)

    const win7Filters = getNativeModuleFilters('win32', 'x64', { legacyTarget: 'win7' })
    expect(win7Filters).toEqual(
      expect.arrayContaining([
        '!**/node_modules/@cursor/sdk-win32-x64/**',
        '!**/node_modules/@firecrawl/anydoc-win32-x64-msvc/**',
        '!**/node_modules/@napi-rs/system-ocr-win32-x64-msvc/**',
        '!**/node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/**',
        '!**/node_modules/@microsoft/mxc-sdk/**'
      ])
    )
    const mac12ArmFilters = getNativeModuleFilters('darwin', 'arm64', { legacyTarget: 'mac12' })
    expect(mac12ArmFilters).toEqual(
      expect.arrayContaining([
        '!**/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/**',
        '!**/node_modules/@microsoft/mxc-sdk/bin/x64/**'
      ])
    )
    expect(mac12ArmFilters).not.toContain('!**/node_modules/@microsoft/mxc-sdk/**')

    const mac12X64Filters = getNativeModuleFilters('darwin', 'x64', { legacyTarget: 'mac12' })
    expect(mac12X64Filters).toEqual(
      expect.arrayContaining([
        '!**/node_modules/@anthropic-ai/claude-agent-sdk-darwin-x64/**',
        '!**/node_modules/@microsoft/mxc-sdk/**'
      ])
    )

    const defaultTools = resolveToolsForTarget({ win7: false })
    expect(defaultTools).toBe(TOOLS)

    const win7Tools = resolveToolsForTarget({ win7: true })
    expect(win7Tools.map((t: { name: string }) => t.name)).toEqual(['rg', 'mingit'])
    const win7Rg = win7Tools.find((t: { name: string }) => t.name === 'rg')
    const win7Mingit = win7Tools.find((t: { name: string }) => t.name === 'mingit')
    expect(win7Rg.version).toBe(WIN7_TOOL_OVERRIDES.rg.version)
    expect(win7Rg.packages['win32-x64'].sha256).toBe(WIN7_TOOL_OVERRIDES.rg.packages['win32-x64'].sha256)
    expect(win7Mingit.version).toBe(WIN7_TOOL_OVERRIDES.mingit.version)
    expect(win7Mingit.packages['win32-x64'].sha256).toBe(WIN7_TOOL_OVERRIDES.mingit.packages['win32-x64'].sha256)
  })

  it('replaces the entire package directory when replacePackage is set so stale DLLs are removed', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'before-pack-replace-pkg-'))
    try {
      const targetPkgDir = path.join(root, 'node_modules/@img/sharp-win32-x64')
      mkdirSync(path.join(targetPkgDir, 'lib'), { recursive: true })
      writeFileSync(path.join(targetPkgDir, 'package.json'), '{"name":"@img/sharp-win32-x64","version":"0.35.5"}')
      writeFileSync(path.join(targetPkgDir, 'index.cjs'), 'old-0.35.5-entry')
      writeFileSync(path.join(targetPkgDir, 'lib/libvips-cpp-8.18.7.dll'), 'old-dll')
      writeFileSync(path.join(targetPkgDir, 'lib/sharp-win32-x64-0.35.5.node'), 'old-node')

      const fixtureSrc = path.join(root, 'fixture-tar')
      mkdirSync(path.join(fixtureSrc, 'package/lib'), { recursive: true })
      writeFileSync(path.join(fixtureSrc, 'package/package.json'), '{"name":"@img/sharp-win32-x64","version":"0.33.0"}')
      writeFileSync(path.join(fixtureSrc, 'package/lib/libvips-42.dll'), 'win7-libvips-42')
      writeFileSync(path.join(fixtureSrc, 'package/lib/libvips-cpp.dll'), 'win7-libvips-cpp')
      writeFileSync(path.join(fixtureSrc, 'package/lib/sharp-win32-x64.node'), 'win7-sharp-node')

      const tgzPath = path.join(root, 'sharp-0.33.0.tgz')
      await createTarball({ gzip: true, file: tgzPath, cwd: fixtureSrc }, ['package'])
      const sha256 = createHash('sha256').update(readFileSync(tgzPath)).digest('hex')

      await defaultInstallWin7Addon(
        {
          packageName: '@img/sharp-win32-x64',
          version: '0.33.0',
          tarballUrl: 'https://example.invalid/sharp.tgz',
          sha256,
          binaryFile: 'lib/sharp-win32-x64.node',
          replacePackage: true
        },
        root,
        (_url: string, dest: string) => {
          writeFileSync(dest, readFileSync(tgzPath))
        }
      )

      expect(existsSync(path.join(targetPkgDir, 'index.cjs'))).toBe(false)
      expect(existsSync(path.join(targetPkgDir, 'lib/libvips-cpp-8.18.7.dll'))).toBe(false)
      expect(existsSync(path.join(targetPkgDir, 'lib/sharp-win32-x64-0.35.5.node'))).toBe(false)
      expect(readFileSync(path.join(targetPkgDir, 'lib/libvips-42.dll'), 'utf8')).toBe('win7-libvips-42')
      expect(readFileSync(path.join(targetPkgDir, 'lib/libvips-cpp.dll'), 'utf8')).toBe('win7-libvips-cpp')
      expect(readFileSync(path.join(targetPkgDir, 'lib/sharp-win32-x64.node'), 'utf8')).toBe('win7-sharp-node')

      expect(restoreLegacyNativeAddons(root)).toBe(true)
      expect(readFileSync(path.join(targetPkgDir, 'index.cjs'), 'utf8')).toBe('old-0.35.5-entry')
      expect(readFileSync(path.join(targetPkgDir, 'lib/libvips-cpp-8.18.7.dll'), 'utf8')).toBe('old-dll')
      expect(readFileSync(path.join(targetPkgDir, 'lib/sharp-win32-x64-0.35.5.node'), 'utf8')).toBe('old-node')
      expect(existsSync(path.join(targetPkgDir, 'lib/libvips-cpp.dll'))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('compiles amalgamation compile overrides even when target package exports omit package.json', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'before-pack-compile-'))
    try {
      const targetPkgDir = path.join(root, 'node_modules/@aiany/sqlite-vec-darwin-arm64')
      mkdirSync(targetPkgDir, { recursive: true })
      writeFileSync(
        path.join(targetPkgDir, 'package.json'),
        JSON.stringify({
          name: '@aiany/sqlite-vec-darwin-arm64',
          version: '0.1.10-alpha.4.aiany.2',
          exports: { './vec0.dylib': { default: './vec0.dylib' } }
        })
      )
      writeFileSync(path.join(targetPkgDir, 'vec0.dylib'), 'modern-minos14-vec0')

      const includePkgDir = path.join(root, 'node_modules/better-sqlite3')
      mkdirSync(path.join(includePkgDir, 'deps/sqlite3'), { recursive: true })
      writeFileSync(path.join(includePkgDir, 'package.json'), '{"name":"better-sqlite3","version":"13.0.3"}')
      writeFileSync(path.join(includePkgDir, 'deps/sqlite3/sqlite3ext.h'), '/* sqlite3ext */')

      const fixtureSrc = path.join(root, 'amalgamation-src')
      mkdirSync(fixtureSrc, { recursive: true })
      writeFileSync(path.join(fixtureSrc, 'sqlite-vec.c'), '/* sqlite-vec */')
      writeFileSync(path.join(fixtureSrc, 'sqlite-vec.h'), '/* sqlite-vec.h */')

      const tgzPath = path.join(root, 'sqlite-vec-0.1.6-amalgamation.tar.gz')
      await createTarball({ gzip: true, file: tgzPath, cwd: fixtureSrc }, ['sqlite-vec.c', 'sqlite-vec.h'])
      const sha256 = createHash('sha256').update(readFileSync(tgzPath)).digest('hex')

      let compiledArgs: { sourcePath: string; includeDir: string; outputPath: string } | undefined
      await defaultInstallWin7Addon(
        {
          packageName: 'sqlite-vec-amalgamation',
          targetPackageName: '@aiany/sqlite-vec-darwin-arm64',
          version: '0.1.6',
          tarballUrl: 'https://example.invalid/sqlite-vec-0.1.6-amalgamation.tar.gz',
          sha256,
          binaryFile: 'vec0.dylib',
          compile: {
            sourceFile: 'sqlite-vec.c',
            includePackage: 'better-sqlite3',
            includeSubdir: 'deps/sqlite3',
            arch: 'arm64',
            minMacosVersion: '12.0',
            defines: ['SQLITE_VEC_ENABLE_NEON']
          }
        },
        root,
        (_url: string, dest: string) => {
          writeFileSync(dest, readFileSync(tgzPath))
        },
        (_spec: unknown, paths: { sourcePath: string; includeDir: string; outputPath: string }) => {
          compiledArgs = paths
          expect(readFileSync(paths.sourcePath, 'utf8')).toBe('/* sqlite-vec */')
          expect(realpathSync(paths.includeDir)).toBe(realpathSync(path.join(includePkgDir, 'deps/sqlite3')))
          writeFileSync(paths.outputPath, 'compiled-minos12-arm64-vec0')
        }
      )

      expect(compiledArgs).toBeDefined()
      expect(readFileSync(path.join(targetPkgDir, 'vec0.dylib'), 'utf8')).toBe('compiled-minos12-arm64-vec0')

      expect(restoreLegacyNativeAddons(root)).toBe(true)
      expect(readFileSync(path.join(targetPkgDir, 'vec0.dylib'), 'utf8')).toBe('modern-minos14-vec0')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('keepPackages', () => {
  // The name matcher keys off arch and platform tokens, and this package name carries
  // neither. Left to it, a Mac build would drop the module the permission prompt needs,
  // and a Windows or Linux build cross-made on a Mac would ship its darwin-only `.node`.
  it.each(['arm64', 'x64'])('keeps the arch-agnostic macOS permission module on darwin %s', (arch) => {
    expect(keepPackages('darwin', arch)).toContain('node-mac-permissions')
  })

  it.each(['win32', 'linux'])('drops it on %s, which is what excludes it from the package', (platform) => {
    expect(keepPackages(platform, 'x64')).not.toContain('node-mac-permissions')
  })
})
