import { readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

import { getNativeModuleFilters } from '../packaging/before-pack'

const projectRoot = path.resolve(import.meta.dirname, '../..')
const require = createRequire(import.meta.url)
const builderRequire = createRequire(require.resolve('electron-builder'))
const { FileMatcher } = builderRequire('app-builder-lib/out/fileMatcher')
const config = parse(readFileSync(path.join(projectRoot, 'electron-builder.yml'), 'utf8')) as {
  files: string[]
  extraResources: { from: string; to: string; filter?: string[] }[]
}
const fileStat = statSync(path.join(projectRoot, 'package.json'))

function includesFile(filename: string, patterns = config.files, source = projectRoot): boolean {
  return new FileMatcher(source, source, (value: string) => value, patterns).createFilter()(
    path.join(source, filename),
    fileStat
  )
}

describe('packaged dependency contents', () => {
  it.each(['node_modules', 'node_modules/consumer/node_modules'])(
    'excludes the Cursor Bun build under %s while preserving the Node entries',
    (modules) => {
      const root = `${modules}/@cursor/sdk`
      for (const file of ['index.js', 'sqlite.js']) {
        expect(includesFile(`${root}/dist/bundled/${file}`)).toBe(false)
        expect(includesFile(`${root}/dist/cjs/${file}`)).toBe(true)
        expect(includesFile(`${root}/dist/esm/${file}`)).toBe(true)
      }
      expect(includesFile(`${root}/package.json`)).toBe(true)
    }
  )

  it('ships the complete SQLite migration chain once, without schema snapshots', () => {
    const migrationPath = 'migrations/sqlite-drizzle'
    const resource = config.extraResources.find(({ to }) => to === migrationPath)!
    const source = path.join(projectRoot, resource.from)
    const journalPath = 'meta/_journal.json'
    const journal = JSON.parse(readFileSync(path.join(source, journalPath), 'utf8')) as {
      entries: { tag: string }[]
    }

    for (const file of [journalPath, ...journal.entries.map(({ tag }) => `${tag}.sql`)]) {
      expect(includesFile(`${migrationPath}/${file}`), file).toBe(false)
      expect(includesFile(file, resource.filter ?? ['**/*'], source), file).toBe(true)
    }
    expect(includesFile('meta/0000_snapshot.json', resource.filter ?? ['**/*'], source)).toBe(false)
  })

  it.each(['node_modules', 'node_modules/consumer/node_modules'])(
    'excludes on-demand Claude binaries under %s while preserving the SDK',
    (modules) => {
      for (const target of [
        'darwin-arm64',
        'darwin-x64',
        'linux-arm64',
        'linux-x64',
        'linux-arm64-musl',
        'linux-x64-musl',
        'win32-arm64',
        'win32-x64'
      ]) {
        const root = `${modules}/@anthropic-ai/claude-agent-sdk-${target}`
        for (const file of ['package.json', target.startsWith('win32') ? 'claude.exe' : 'claude']) {
          expect(includesFile(`${root}/${file}`), `${root}/${file}`).toBe(false)
        }
      }
      for (const file of ['package.json', 'sdk.mjs']) {
        const sdkFile = `${modules}/@anthropic-ai/claude-agent-sdk/${file}`
        expect(includesFile(sdkFile), sdkFile).toBe(true)
      }
    }
  )

  it.each([
    ['darwin', 'arm64'],
    ['darwin', 'x64'],
    ['linux', 'arm64'],
    ['linux', 'x64'],
    ['win32', 'arm64'],
    ['win32', 'x64']
  ])('keeps only %s %s native payloads, including nested dependencies', (platform, arch) => {
    const patterns = [...config.files, ...getNativeModuleFilters(platform, arch)]
    for (const modules of ['node_modules', 'node_modules/consumer/node_modules']) {
      for (const targetPlatform of ['darwin', 'linux', 'win32']) {
        for (const targetArch of ['arm64', 'x64']) {
          const matchesTarget = targetPlatform === platform && targetArch === arch
          for (const file of [
            `${modules}/selection-hook/prebuilds/${targetPlatform}-${targetArch}/selection.node`,
            `${modules}/node-pty/prebuilds/${targetPlatform}-${targetArch}/pty.node`,
            `${modules}/@earendil-works/pi-tui/native/${targetPlatform}/prebuilds/${targetPlatform}-${targetArch}/pi_tui.node`
          ]) {
            expect(includesFile(file, patterns), file).toBe(matchesTarget)
          }
          if (!(targetPlatform === 'win32' && targetArch === 'arm64')) {
            const cursorFile = `${modules}/@cursor/sdk-${targetPlatform}-${targetArch}/bin/rg`
            const expectedCursor =
              platform === 'win32' && arch === 'arm64'
                ? targetPlatform === 'win32' && targetArch === 'x64'
                : matchesTarget
            expect(includesFile(cursorFile, patterns), cursorFile).toBe(expectedCursor)
          }
        }
      }
    }
  })

  it.each([
    ['darwin', 'arm64'],
    ['darwin', 'x64'],
    ['linux', 'arm64'],
    ['linux', 'x64'],
    ['win32', 'arm64'],
    ['win32', 'x64']
  ])('filters MXC payloads for %s %s, including nested dependencies', (platform, arch) => {
    const patterns = [...config.files, ...getNativeModuleFilters(platform, arch)]
    const nativeFiles = {
      darwin: ['libmxc_ffi.dylib', 'mxc-exec-mac'],
      linux: ['libmxc_ffi.so', 'lxc-exec'],
      win32: [
        'mxc_ffi.dll',
        'wxc-exec.exe',
        'wxc-windows-sandbox-daemon.exe',
        'wxc-windows-sandbox-guest.exe',
        'wxc-wslc-daemon.exe',
        'wslcsdk.dll',
        'mxc-wslc-gateway.tar'
      ]
    }
    for (const modules of ['node_modules', 'node_modules/consumer/node_modules']) {
      const root = `${modules}/@microsoft/mxc-sdk`
      for (const entry of ['package.json', 'dist/v1/index.js', 'dist/bwrap-probe-helper.js']) {
        expect(includesFile(`${root}/${entry}`, patterns), entry).toBe(true)
      }
      for (const targetArch of ['arm64', 'x64']) {
        for (const [targetPlatform, files] of Object.entries(nativeFiles)) {
          for (const entry of files) {
            const file = `${root}/bin/${targetArch}/${entry}`
            expect(includesFile(file, patterns), file).toBe(targetPlatform === platform && targetArch === arch)
          }
        }
        for (const entry of ['unix-test-proxy', 'wxc-test-proxy.exe']) {
          const file = `${root}/bin/${targetArch}/${entry}`
          expect(includesFile(file, patterns), file).toBe(false)
        }
      }
    }
  })

  it.each(['node_modules', 'node_modules/consumer/node_modules'])(
    'excludes SQLite build inputs and cached binaries under %s while preserving its runtime',
    (modules) => {
      const root = `${modules}/better-sqlite3`
      for (const file of [
        'deps/sqlite3/sqlite3.c',
        'build/Release/obj/gen/sqlite3/sqlite3.c',
        'build/Release/better_sqlite3.node',
        'bin/darwin-x64-149/better-sqlite3.node',
        'src/better_sqlite3.cpp'
      ]) {
        expect(includesFile(`${root}/${file}`), file).toBe(false)
      }
      for (const file of ['package.json', 'lib/database.js']) {
        expect(includesFile(`${root}/${file}`), file).toBe(true)
      }
    }
  )

  it.each([
    ['darwin', 'arm64'],
    ['darwin', 'x64'],
    ['linux', 'arm64'],
    ['linux', 'x64'],
    ['win32', 'arm64'],
    ['win32', 'x64']
  ])('ships only the %s %s SQLite prebuild', (platform, arch) => {
    const patterns = [...config.files, ...getNativeModuleFilters(platform, arch)]
    for (const modules of ['node_modules', 'node_modules/consumer/node_modules']) {
      for (const targetPlatform of ['darwin', 'linux', 'linuxmusl', 'win32']) {
        for (const targetArch of ['arm64', 'x64']) {
          const file = `${modules}/better-sqlite3/prebuilds/${targetPlatform}-${targetArch}.node`
          expect(includesFile(file, patterns), file).toBe(targetPlatform === platform && targetArch === arch)
        }
      }
    }
  })

  it('excludes the inline Tesseract WASM copy while preserving the Node core and external WASM', () => {
    for (const modules of ['node_modules', 'node_modules/consumer/node_modules']) {
      const root = `${modules}/tesseract.js-core/tesseract-core-simd-lstm`
      expect(includesFile(`${root}.wasm.js`)).toBe(false)
      expect(includesFile(`${root}.js`)).toBe(true)
      expect(includesFile(`${root}.wasm`)).toBe(true)
    }
  })

  it('excludes dependency documentation images without removing runtime assets or source JS', () => {
    for (const file of [
      'node_modules/selection-hook/docs/images/selection-hook.gif',
      'node_modules/@earendil-works/pi-coding-agent/docs/images/exy.png'
    ]) {
      expect(includesFile(file), file).toBe(false)
    }
    for (const file of ['resources/builtin-agents/icon.png']) {
      expect(includesFile(file), file).toBe(true)
    }
  })

  it('keeps the files each trimmed package loads at runtime', () => {
    for (const file of [
      'node_modules/mammoth/lib/index.js',
      'node_modules/selection-hook/index.js',
      'node_modules/@earendil-works/pi-coding-agent/dist/index.js',
      'node_modules/onnxruntime-node/dist/index.js',
      'node_modules/sherpa-onnx-node/sherpa-onnx.js',
      // tesseract.js defaults to the LSTM_ONLY OEM and picks the SIMD build wherever wasm SIMD exists.
      'node_modules/tesseract.js-core/tesseract-core-simd-lstm.js',
      'node_modules/tesseract.js-core/tesseract-core-simd-lstm.wasm'
    ]) {
      expect(includesFile(file), file).toBe(true)
    }
  })
})
