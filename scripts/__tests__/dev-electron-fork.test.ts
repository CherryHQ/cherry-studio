import path from 'node:path'

import { describe, expect, it } from 'vitest'

import { buildForkLaunchEnv, formatHelpText, parseForkArgs, resolveForkPaths } from '../dev-electron-fork.mjs'

describe('dev-electron-fork', () => {
  it('parses CLI flags, env fallbacks, and passthrough arguments', () => {
    const parsed = parseForkArgs(
      ['--out-dir', '/tmp/chromium/src/out/Testing', '--debug', '--skip-prep', '--', '--user-data-dir=/tmp/ud'],
      {}
    )
    expect(parsed).toEqual({
      outDir: '/tmp/chromium/src/out/Testing',
      binary: undefined,
      headers: undefined,
      dts: undefined,
      debug: true,
      skipRebuild: false,
      skipPrep: true,
      check: false,
      dryRun: false,
      help: false,
      passthroughArgs: ['--user-data-dir=/tmp/ud']
    })

    const fromEnv = parseForkArgs(['--', '--check', '--headers=/custom/headers'], {
      CHERRY_ELECTRON_FORK_BIN: '/custom/Electron',
      CHERRY_ELECTRON_FORK_DTS: '/custom/electron.d.ts'
    })
    expect(fromEnv.binary).toBe('/custom/Electron')
    expect(fromEnv.headers).toBe('/custom/headers')
    expect(fromEnv.dts).toBe('/custom/electron.d.ts')
    expect(fromEnv.check).toBe(true)
  })

  it('throws on unknown options or missing flag values', () => {
    expect(() => parseForkArgs(['--unknown'], {})).toThrow('Unknown option: --unknown')
    expect(() => parseForkArgs(['--out-dir'], {})).toThrow('Missing value for --out-dir')
  })

  it('resolves binary, headers, and dts paths per platform', () => {
    const macFromOut = resolveForkPaths({ outDir: '/work/src/out/Testing' }, 'darwin')
    expect(macFromOut).toEqual({
      outDir: path.resolve('/work/src/out/Testing'),
      binaryPath: path.resolve('/work/src/out/Testing/Electron.app/Contents/MacOS/Electron'),
      headersDir: path.resolve('/work/src/out/Testing/gen/node_headers'),
      dtsPath: path.resolve('/work/src/out/Testing/gen/electron/tsc/typings/electron.d.ts')
    })

    const macFromBinary = resolveForkPaths(
      { binary: '/work/src/out/Release/Electron.app/Contents/MacOS/Electron' },
      'darwin'
    )
    expect(macFromBinary.outDir).toBe(path.resolve('/work/src/out/Release'))
    expect(macFromBinary.headersDir).toBe(path.resolve('/work/src/out/Release/gen/node_headers'))

    const linux = resolveForkPaths({ outDir: '/work/src/out/Release' }, 'linux')
    expect(linux.binaryPath).toBe(path.resolve('/work/src/out/Release/electron'))

    const win = resolveForkPaths({ outDir: '/work/src/out/Release' }, 'win32')
    expect(win.binaryPath).toBe(path.resolve('/work/src/out/Release/electron.exe'))
  })

  it('builds launch env and help text without mutating base env', () => {
    const baseEnv = { PATH: '/usr/bin' }
    const env = buildForkLaunchEnv(baseEnv, {
      outDir: '/work/out/Testing',
      binaryPath: '/work/out/Testing/Electron.app/Contents/MacOS/Electron'
    })
    expect(baseEnv).toEqual({ PATH: '/usr/bin' })
    expect(env).toEqual({
      PATH: '/usr/bin',
      ELECTRON_EXEC_PATH: '/work/out/Testing/Electron.app/Contents/MacOS/Electron',
      ELECTRON_OVERRIDE_DIST_PATH: '/work/out/Testing',
      CHERRY_ELECTRON_FORK: '1'
    })
    expect(formatHelpText()).toContain('pnpm dev:fork')
    expect(formatHelpText()).toContain('pnpm rebuild:electron')
  })
})
