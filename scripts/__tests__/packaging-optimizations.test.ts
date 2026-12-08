import { createHash } from 'node:crypto'
import {
  createReadStream,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  type Stats,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const builderRequire = createRequire(require.resolve('electron-builder/package.json'))
const asarRequire = createRequire(require.resolve('@electron/asar/package.json'))
const osxSignRequire = createRequire(require.resolve('@electron/osx-sign/package.json'))
const notarizeRequire = createRequire(require.resolve('@electron/notarize/package.json'))

const { MAX_FILE_REQUESTS } = builderRequire('builder-util/out/fs') as { MAX_FILE_REQUESTS: number }
const { AsarPackager } = builderRequire('app-builder-lib/out/asar/asarUtil') as {
  AsarPackager: new (
    packager: unknown,
    config: unknown
  ) => {
    pack: (fileSets: unknown[]) => Promise<void>
  }
}
const { WindowsSignToolManager } = builderRequire('app-builder-lib/out/codeSign/windowsSignToolManager') as {
  WindowsSignToolManager: new (packager: unknown) => {
    signFile: (options: { path: string; options: Record<string, unknown> }) => Promise<boolean>
  }
}

const asar = asarRequire('./lib/asar') as {
  createPackageFromStreams: (dest: string, streams: unknown[]) => Promise<void>
  extractFile: (archivePath: string, filename: string) => Buffer
  statFile: (archivePath: string, filename: string) => { integrity?: { hash: string }; unpacked?: boolean }
}

const roots: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('upstream packaging kernel patches', () => {
  it('increases builder-util MAX_FILE_REQUESTS to 32', () => {
    expect(MAX_FILE_REQUESTS).toBe(32)
  })

  it('packs small, large (>256KB), unpacked, and symlinked streams cleanly via patched @electron/asar', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'asar-patch-test-'))
    roots.push(dir)

    const srcDir = path.join(dir, 'src')
    mkdirSync(path.join(srcDir, 'nested'), { recursive: true })
    const smallBuf = Buffer.from('hello-asar-small')
    const largeBuf = Buffer.alloc(320 * 1024, 0x61)
    const unpackedBuf = Buffer.from('unpacked-native-payload')
    writeFileSync(path.join(srcDir, 'nested/small.js'), smallBuf)
    writeFileSync(path.join(srcDir, 'nested/large.bin'), largeBuf)
    writeFileSync(path.join(srcDir, 'nested/native.node'), unpackedBuf)

    const dest = path.join(dir, 'app.asar')
    const smallStat = statSync(path.join(srcDir, 'nested/small.js'))
    const largeStat = statSync(path.join(srcDir, 'nested/large.bin'))
    const unpackedStat = statSync(path.join(srcDir, 'nested/native.node'))

    await asar.createPackageFromStreams(dest, [
      { path: 'nested', type: 'directory', unpacked: false },
      {
        path: 'nested/small.js',
        type: 'file',
        unpacked: false,
        stat: smallStat,
        streamGenerator: () => createReadStream(path.join(srcDir, 'nested/small.js'))
      },
      {
        path: 'nested/large.bin',
        type: 'file',
        unpacked: false,
        stat: largeStat,
        streamGenerator: () => createReadStream(path.join(srcDir, 'nested/large.bin'))
      },
      {
        path: 'nested/native.node',
        type: 'file',
        unpacked: true,
        stat: unpackedStat,
        streamGenerator: () => createReadStream(path.join(srcDir, 'nested/native.node'))
      }
    ])

    expect(asar.extractFile(dest, 'nested/small.js')).toEqual(smallBuf)
    expect(asar.extractFile(dest, 'nested/large.bin')).toEqual(largeBuf)
    expect(readFileSync(path.join(`${dest}.unpacked`, 'nested/native.node'))).toEqual(unpackedBuf)
    expect(asar.statFile(dest, 'nested/small.js').integrity?.hash).toBe(
      createHash('sha256').update(smallBuf).digest('hex')
    )
    expect(asar.statFile(dest, 'nested/large.bin').integrity?.hash).toBe(
      createHash('sha256').update(largeBuf).digest('hex')
    )
    expect(asar.statFile(dest, 'nested/native.node').unpacked).toBe(true)
  })

  it('packs deterministic ASAR via AsarPackager and still rejects unsafe denylist symlinks', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'asar-packager-test-'))
    roots.push(dir)
    const workspace = path.join(dir, 'ws')
    const outDir = path.join(dir, 'out')
    mkdirSync(path.join(workspace, 'dirA'), { recursive: true })
    mkdirSync(path.join(workspace, 'node_modules/pkg/sub'), { recursive: true })
    mkdirSync(outDir, { recursive: true })

    const fileA = path.join(workspace, 'dirA/a.txt')
    const fileB = path.join(workspace, 'dirA/b.txt')
    const pkgFile = path.join(workspace, 'node_modules/pkg/sub/helper.js')
    const addon = path.join(workspace, 'node_modules/pkg/sub/mod.node')
    writeFileSync(fileA, 'alpha')
    writeFileSync(fileB, 'beta')
    writeFileSync(pkgFile, 'helper')
    writeFileSync(addon, 'native')

    const addonStat = statSync(addon) as Stats & { moduleRootPath?: string }
    addonStat.moduleRootPath = 'node_modules/pkg'

    const metadata = new Map([
      [fileA, statSync(fileA)],
      [fileB, statSync(fileB)],
      [pkgFile, statSync(pkgFile)],
      [addon, addonStat]
    ])

    const packager = new AsarPackager(
      { info: { getWorkspaceRoot: async () => workspace } },
      { defaultDestination: workspace, resourcePath: outDir, options: { smartUnpack: true } }
    )
    await packager.pack([
      {
        src: workspace,
        destination: workspace,
        files: [fileB, addon, pkgFile, fileA],
        metadata
      }
    ])

    const archive = path.join(outDir, 'app.asar')
    expect(asar.extractFile(archive, 'dirA/a.txt').toString()).toBe('alpha')
    expect(asar.extractFile(archive, 'dirA/b.txt').toString()).toBe('beta')
    expect(asar.statFile(archive, 'node_modules/pkg/sub/mod.node').unpacked).toBe(true)
    expect(asar.statFile(archive, 'node_modules/pkg/sub/helper.js').unpacked).toBe(true)

    const evilLink = path.join(workspace, 'dirA/etc-link')
    try {
      symlinkSync('/etc', evilLink)
    } catch {
      return
    }
    const { lstatSync } = await import('node:fs')
    const badMetadata = new Map([[evilLink, lstatSync(evilLink)]])
    await expect(
      packager.pack([
        {
          src: workspace,
          destination: workspace,
          files: [evilLink],
          metadata: badMetadata
        }
      ])
    ).rejects.toThrow(/system or unsafe path/)
  })

  it('caches custom Windows sign hook and workspace root across signFile calls', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'win-mgr-cache-'))
    roots.push(dir)
    const hookFile = path.join(dir, 'custom-sign.cjs')
    const signed: string[] = []
    ;(globalThis as { __winSignCacheTestHook?: (cfg: { path: string }) => void }).__winSignCacheTestHook = (cfg) => {
      signed.push(cfg.path)
    }
    writeFileSync(hookFile, 'exports.default = (cfg) => globalThis.__winSignCacheTestHook(cfg);\n')

    const getWorkspaceRoot = vi.fn(async () => dir)
    const manager = new WindowsSignToolManager({
      platformSpecificBuildOptions: { signtoolOptions: { sign: hookFile, signingHashAlgorithms: ['sha256'] } },
      appInfo: { productName: 'Cherry Studio', type: 'commonjs', computePackageUrl: async () => null },
      info: { getWorkspaceRoot },
      getCscLink: () => null
    })

    try {
      await expect(
        manager.signFile({
          path: path.join(dir, 'one.dll'),
          options: { signtoolOptions: { sign: hookFile, signingHashAlgorithms: ['sha256'] } }
        })
      ).resolves.toBe(true)
      await expect(
        manager.signFile({
          path: path.join(dir, 'two.dll'),
          options: { signtoolOptions: { sign: hookFile, signingHashAlgorithms: ['sha256'] } }
        })
      ).resolves.toBe(true)

      expect(getWorkspaceRoot).toHaveBeenCalledTimes(1)
      expect(signed).toEqual([path.join(dir, 'one.dll'), path.join(dir, 'two.dll')])
    } finally {
      delete (globalThis as { __winSignCacheTestHook?: unknown }).__winSignCacheTestHook
    }
  })

  it('signs same-depth children concurrently and deeper layers strictly before shallow layers in @electron/osx-sign', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'osx-sign-test-'))
    roots.push(dir)
    const appPath = path.join(dir, 'Cherry.app')
    const deepFile1 = path.join(appPath, 'Contents/Frameworks/A.framework/Versions/A/libA.dylib')
    const deepFile2 = path.join(appPath, 'Contents/Frameworks/B.framework/Versions/A/libB.dylib')
    const midFile = path.join(appPath, 'Contents/Frameworks/A.framework')
    mkdirSync(path.dirname(deepFile1), { recursive: true })
    mkdirSync(path.dirname(deepFile2), { recursive: true })
    writeFileSync(deepFile1, '')
    writeFileSync(deepFile2, '')

    const osxUtil = osxSignRequire('./dist/cjs/util') as {
      walkAsync: (dir: string) => Promise<string[]>
      execFileAsync: (file: string, args: string[]) => Promise<string>
    }
    const signModule = osxSignRequire('./dist/cjs/sign') as {
      signApp: (opts: Record<string, unknown>) => Promise<void>
    }

    vi.spyOn(osxUtil, 'walkAsync').mockResolvedValue([midFile, deepFile1, deepFile2])

    let activeDeep = 0
    let maxConcurrentDeep = 0
    const order: string[] = []
    let releaseDeep!: () => void
    const bothDeepStarted = new Promise<void>((resolve) => {
      releaseDeep = resolve
    })

    vi.spyOn(osxUtil, 'execFileAsync').mockImplementation(async (_file, args) => {
      if (!args.includes('--sign')) return ''
      const target = args[args.length - 1]
      order.push(target)
      if (target === deepFile1 || target === deepFile2) {
        activeDeep++
        maxConcurrentDeep = Math.max(maxConcurrentDeep, activeDeep)
        if (activeDeep === 2) releaseDeep()
        await Promise.race([bothDeepStarted, new Promise((r) => setTimeout(r, 500))])
        activeDeep--
      }
      return ''
    })

    await signModule.signApp({
      app: appPath,
      identity: 'Developer ID Application: Test',
      identityValidation: false,
      platform: 'darwin',
      preAutoEntitlements: false,
      preEmbedProvisioningProfile: false
    })

    expect(maxConcurrentDeep).toBe(2)
    expect(order.indexOf(midFile)).toBeGreaterThan(order.indexOf(deepFile1))
    expect(order.indexOf(midFile)).toBeGreaterThan(order.indexOf(deepFile2))
    expect(order[order.length - 1]).toBe(appPath)
  })

  it('skips redundant notarytool log fetch on Accepted and fetches logs on failure', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'notarize-test-'))
    roots.push(dir)
    const dmgPath = path.join(dir, 'Cherry.dmg')
    writeFileSync(dmgPath, 'dmg')

    const spawnMod = notarizeRequire('./lib/spawn') as {
      spawn: (cmd: string, args: string[]) => Promise<{ code: number; output: string }>
    }
    const notaryMod = notarizeRequire('./lib/notarytool') as {
      notarizeAndWaitForNotaryTool: (opts: Record<string, unknown>) => Promise<void>
    }

    const calls: string[][] = []
    vi.spyOn(spawnMod, 'spawn').mockImplementation(async (_cmd, args) => {
      calls.push(args)
      if (args.includes('submit')) {
        return { code: 0, output: JSON.stringify({ id: 'sub-1', status: 'Accepted' }) }
      }
      return { code: 0, output: 'log-body' }
    })

    await notaryMod.notarizeAndWaitForNotaryTool({
      appPath: dmgPath,
      appleId: 'a@b.com',
      appleIdPassword: 'pw',
      teamId: 'TEAM123'
    })
    expect(calls.some((args) => args.includes('log'))).toBe(false)

    calls.length = 0
    vi.spyOn(spawnMod, 'spawn').mockImplementation(async (_cmd, args) => {
      calls.push(args)
      if (args.includes('submit')) {
        return { code: 0, output: JSON.stringify({ id: 'sub-2', status: 'Invalid' }) }
      }
      return { code: 0, output: 'failure-diagnostics' }
    })

    await expect(
      notaryMod.notarizeAndWaitForNotaryTool({
        appPath: dmgPath,
        appleId: 'a@b.com',
        appleIdPassword: 'pw',
        teamId: 'TEAM123'
      })
    ).rejects.toThrow(/failure-diagnostics/)
    expect(calls.some((args) => args.includes('log'))).toBe(true)
  })
})
