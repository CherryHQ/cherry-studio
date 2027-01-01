import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

import { getNativeModuleFilters, stageOpenCv } from '../packaging/before-pack'

const projectRoot = path.resolve(import.meta.dirname, '../..')
const require = createRequire(import.meta.url)
const builderRequire = createRequire(require.resolve('electron-builder'))
const { FileMatcher } = builderRequire('app-builder-lib/out/fileMatcher')
const { detectUnpackedDirs } = builderRequire('app-builder-lib/out/asar/unpackDetector')
const config = parse(readFileSync(path.join(projectRoot, 'electron-builder.yml'), 'utf8')) as {
  files: string[]
  asarUnpack: string[]
  mac: { asarUnpack: string[] }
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
  it('keeps QuickJS WebAssembly extensions packed while unpacking real native libraries', () => {
    const quickjsRoot = path.dirname(require.resolve('quickjs-wasi/package.json'))
    const wasmExtension = require.resolve('quickjs-wasi/url.so')
    const nativeRoot = path.join(projectRoot, 'node_modules', 'native-example')
    const nativeLibrary = path.join(nativeRoot, 'library.so')
    const unpacked = new Set<string>()
    const metadata = new Map([
      [
        wasmExtension,
        Object.assign(statSync(wasmExtension), {
          moduleName: 'quickjs-wasi',
          moduleRootPath: quickjsRoot
        })
      ],
      [
        nativeLibrary,
        Object.assign(statSync(wasmExtension), {
          moduleName: 'native-example',
          moduleRootPath: nativeRoot
        })
      ]
    ])

    detectUnpackedDirs({ files: [wasmExtension, nativeLibrary], metadata }, unpacked)

    expect(unpacked).toEqual(new Set([nativeRoot]))
  })

  it('ships a single local OpenCV WASM that initializes offline across architecture passes', ({ onTestFinished }) => {
    const files = [{ from: '.', to: '.', filter: config.files }]
    const packager = { projectDir: tmpdir(), config: { files }, info: { disposeOnBuildFinish: onTestFinished } }
    stageOpenCv(packager)
    stageOpenCv(packager)

    const dist = 'node_modules/@techstark/opencv-js/dist'
    expect(includesFile(`${dist}/opencv.js`)).toBe(false)
    expect(includesFile('node_modules/@techstark/opencv-js/package.json')).toBe(true)
    expect(files).toHaveLength(2)
    const { from, to, filter } = files[1]
    expect(to).toBe(dist)
    for (const file of ['opencv.js', 'opencv.wasm']) {
      expect(includesFile(file, filter, from)).toBe(true)
      expect(includesFile(path.join(path.basename(from), file), config.mac.asarUnpack)).toBe(true)
    }
    const wasm = readFileSync(path.join(from, 'opencv.wasm'))
    expect(createHash('sha256').update(wasm).digest('hex')).toBe(
      'fe8e126d8c3e517bcb0e0c6401dbd6a714f4cd8d78705e6a3edbc7c813a0aae3'
    )
    expect(readFileSync(path.join(from, 'opencv.js'), 'utf8')).not.toContain(
      'data:application/octet-stream;base64,AGFzbQ'
    )
    const probe = `
      globalThis.fetch = () => { throw new Error('OpenCV must load locally') }
      require('./opencv.js').then(cv => {
        const mat = cv.matFromArray(1, 3, cv.CV_8UC1, [1, 0, 3])
        console.log(cv.countNonZero(mat))
        mat.delete()
      })
    `
    expect(execFileSync(process.execPath, ['-e', probe], { cwd: from, encoding: 'utf8' }).trim()).toBe('2')
  })

  it.each(['node_modules', 'node_modules/consumer/node_modules'])(
    'ships only the CommonJS Cursor build under %s',
    (modules) => {
      const root = `${modules}/@cursor/sdk`
      for (const file of ['index.js', 'sqlite.js']) {
        expect(includesFile(`${root}/dist/bundled/${file}`)).toBe(false)
        expect(includesFile(`${root}/dist/cjs/${file}`)).toBe(true)
        expect(includesFile(`${root}/dist/esm/${file}`)).toBe(false)
      }
      expect(includesFile(`${root}/package.json`)).toBe(true)
    }
  )

  it.each(['node_modules', 'node_modules/consumer/node_modules'])(
    'excludes the Pi CLI, RPC bundles and terminal announcement image under %s while preserving the SDK',
    (modules) => {
      const root = `${modules}/@earendil-works/pi-coding-agent`
      for (const file of [
        'dist/bundle/cli.js',
        'dist/bundle/rpc-entry.js',
        'dist/bundle/cli-runtime.js',
        'dist/modes/interactive/assets/clankolas.png'
      ]) {
        expect(includesFile(`${root}/${file}`), file).toBe(false)
      }
      for (const file of [
        'package.json',
        'dist/index.js',
        'dist/extensions/codemode/worker.js',
        'dist/modes/interactive/theme/dark.json'
      ]) {
        expect(includesFile(`${root}/${file}`), file).toBe(true)
      }
    }
  )

  it('ships the Pi ACP bridge only at its external launch path', () => {
    const resource = config.extraResources.find(({ to }) => to === 'pi-acp')!
    expect(resource.from).toBe('out/pi-acp')
    expect(includesFile('out/pi-acp/index.mjs')).toBe(false)
    expect(includesFile('index.mjs', resource.filter ?? ['**/*'], path.join(projectRoot, resource.from))).toBe(true)
  })

  it.each([
    {
      name: 'WebM audio',
      exclude: [
        'ts-ebml/doc/index.html',
        'ts-ebml/dist/EBML.js',
        'ebml/media/test.webm',
        'ebml/example.js',
        'ebml/lib/ebml.umd.min.js',
        'ebml/lib/ebml.min.js'
      ],
      keep: ['ts-ebml/lib/tools.js', 'ebml/lib/ebml.js']
    },
    {
      name: 'agent and network dependencies',
      exclude: [
        'ai/docs/00-introduction/index.mdx',
        '@ai-sdk/gateway/docs/00-ai-gateway.mdx',
        '@earendil-works/chord/docs/dependencies/index.html',
        'undici/docs/docs/site.json',
        'bignumber.js/doc/API.html'
      ],
      keep: [
        'ai/dist/index.mjs',
        '@ai-sdk/gateway/dist/index.js',
        '@earendil-works/chord/dist/index.js',
        'undici/index.js',
        'bignumber.js/bignumber.js'
      ]
    },
    {
      name: 'vector stores, protobuf and streams',
      exclude: [
        '@vectorstores/env/dist/index.browser.js',
        '@vectorstores/env/dist/index.edge-light.js',
        '@vectorstores/env/dist/index.workerd.js',
        'protobufjs/dist/minimal/protobuf.js',
        'protobufjs/dist/protobuf.min.js',
        'web-streams-polyfill/dist/ponyfill.es2018.mjs',
        'web-streams-polyfill/dist/polyfill.min.js'
      ],
      keep: [
        '@vectorstores/env/dist/index.js',
        'protobufjs/index.js',
        'protobufjs/minimal.js',
        'protobufjs/src/index-minimal.js',
        'web-streams-polyfill/dist/ponyfill.es2018.js'
      ]
    },
    {
      name: 'Tesseract OCR',
      exclude: ['tesseract.js/docs/images/video-demo.gif', 'tesseract.js/dist/worker.min.js'],
      keep: ['tesseract.js/src/index.js', 'tesseract.js/src/worker-script/node/index.js']
    },
    {
      name: 'Google GenAI',
      exclude: ['@google/genai/dist/web/index.mjs', '@google/genai/dist/index.cjs', '@google/genai/dist/index.mjs'],
      keep: [
        '@google/genai/dist/node/index.cjs',
        '@google/genai/dist/node/index.mjs',
        '@google/genai/dist/tokenizer/node.mjs'
      ]
    },
    {
      name: 'OpenTelemetry',
      exclude: ['@opentelemetry/api/build/esm/index.js', '@opentelemetry/semantic-conventions/build/esnext/index.js'],
      keep: [
        '@opentelemetry/api/build/src/index.js',
        '@opentelemetry/semantic-conventions/build/src/index-incubating.js',
        '@opentelemetry/sdk-trace-base/build/src/index-shim.js'
      ]
    }
  ])('keeps $name Node entry points without unused distributions or samples', ({ exclude, keep }) => {
    for (const modules of ['node_modules', 'node_modules/consumer/node_modules']) {
      for (const file of exclude) {
        expect(includesFile(`${modules}/${file}`), file).toBe(false)
      }
      for (const file of keep) {
        expect(includesFile(`${modules}/${file}`), file).toBe(true)
      }
    }
  })

  it.each(['node_modules', 'node_modules/consumer/node_modules'])(
    'excludes unused Transformers builds and sources under %s while preserving the Node CommonJS entry',
    (modules) => {
      const root = `${modules}/@huggingface/transformers`
      for (const file of [
        'src/transformers.js',
        'dist/ort-wasm-simd-threaded.jsep.mjs',
        'dist/transformers.js',
        'dist/transformers.min.js',
        'dist/transformers.node.min.cjs',
        'dist/transformers.node.mjs',
        'dist/transformers.node.min.mjs',
        'dist/transformers.web.js',
        'dist/transformers.web.min.js'
      ]) {
        expect(includesFile(`${root}/${file}`), file).toBe(false)
      }
      for (const file of ['package.json', 'dist/transformers.node.cjs']) {
        expect(includesFile(`${root}/${file}`), file).toBe(true)
      }
    }
  )

  it.each(['node_modules', 'node_modules/consumer/node_modules'])(
    'excludes dependency development and test files under %s while preserving runtime entries',
    (modules) => {
      for (const file of ['ts-ebml/lib/test.js', 'zlibjs/bin/node-zlib.dev.js', 'zlibjs/bin/gunzip.dev.min.js']) {
        expect(includesFile(`${modules}/${file}`), file).toBe(false)
      }
      for (const file of ['ts-ebml/lib/index.js', 'zlibjs/bin/node-zlib.js', 'zlibjs/bin/gunzip.min.js']) {
        expect(includesFile(`${modules}/${file}`), file).toBe(true)
      }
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
    'excludes on-demand Claude binaries and the browser build under %s while preserving the Node SDK',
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
      expect(includesFile(`${modules}/@anthropic-ai/claude-agent-sdk/browser-sdk.js`)).toBe(false)
      for (const file of ['package.json', 'sdk.mjs', 'bridge.mjs']) {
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
      for (const file of ['registry-js/dist/lib/index.js', '@paymoapp/electron-shutdown-handler/package.json']) {
        expect(includesFile(`${modules}/${file}`, patterns), file).toBe(platform === 'win32')
      }
      const pty = `${modules}/node-pty`
      for (const file of ['package.json', 'lib/index.js']) {
        expect(includesFile(`${pty}/${file}`, patterns), `${pty}/${file}`).toBe(true)
      }
      for (const file of ['build/Release/pty.node', 'build/Debug/pty.node']) {
        expect(includesFile(`${pty}/${file}`, patterns), `${pty}/${file}`).toBe(false)
      }
      if (platform === 'linux' && modules === 'node_modules') {
        expect(includesFile(`${pty}/prebuilds/linux-${arch}/pty.node`, config.asarUnpack)).toBe(true)
      }
      for (const targetArch of ['arm64', 'x64']) {
        const shutdown = `${modules}/@paymoapp/electron-shutdown-handler/prebuilds/win32-${targetArch}/@paymoapp+electron-shutdown-handler.node`
        expect(includesFile(shutdown, patterns), shutdown).toBe(platform === 'win32' && arch === targetArch)
      }
      for (const targetPlatform of ['darwin', 'linux', 'win32']) {
        for (const targetArch of ['arm64', 'x64']) {
          const matchesTarget = targetPlatform === platform && targetArch === arch
          const binding = targetPlatform === 'win32' ? 'conpty.node' : 'pty.node'
          const ptyPrebuild = `${pty}/prebuilds/${targetPlatform}-${targetArch}/${binding}`
          expect(includesFile(ptyPrebuild, patterns), ptyPrebuild).toBe(matchesTarget)
          for (const file of [
            `${modules}/@koromix/koffi-${targetPlatform}-${targetArch}/package.json`,
            `${modules}/@koromix/koffi-${targetPlatform}-${targetArch}/${targetPlatform}_${targetArch}/koffi.node`,
            `${modules}/selection-hook/prebuilds/${targetPlatform}-${targetArch}/selection.node`,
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

  it('ships the full Tesseract Node cores with standalone WASM for both SIMD and non-SIMD CPUs', () => {
    for (const modules of ['node_modules', 'node_modules/consumer/node_modules']) {
      const root = `${modules}/tesseract.js-core/tesseract-core`
      for (const suffix of ['', '-simd']) {
        expect(includesFile(`${root}${suffix}.js`)).toBe(true)
        expect(includesFile(`${root}${suffix}.wasm`)).toBe(true)
        expect(includesFile(`${root}${suffix}.wasm.js`)).toBe(false)
      }
      for (const suffix of ['-lstm', '-simd-lstm']) {
        expect(includesFile(`${root}${suffix}.js`)).toBe(false)
        expect(includesFile(`${root}${suffix}.wasm`)).toBe(false)
        expect(includesFile(`${root}${suffix}.wasm.js`)).toBe(false)
      }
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

  it.each([
    ['darwin', 'arm64'],
    ['darwin', 'x64'],
    ['linux', 'arm64'],
    ['linux', 'x64'],
    ['win32', 'arm64'],
    ['win32', 'x64']
  ])('keeps only the %s %s WebRTC addon unpacked without wrapper sources', (platform, arch) => {
    const patterns = [...config.files, ...getNativeModuleFilters(platform, arch)]
    const allTargets = [
      'darwin-arm64',
      'darwin-x64',
      'linux-arm64-glibc',
      'linux-arm64-musl',
      'linux-x64-glibc',
      'linux-x64-musl',
      'win32-arm64',
      'win32-x64'
    ]
    const expectedTargets =
      platform === 'linux' ? [`${platform}-${arch}-glibc`, `${platform}-${arch}-musl`] : [`${platform}-${arch}`]
    for (const modules of ['node_modules', 'node_modules/consumer/node_modules']) {
      for (const file of ['package.json', 'dist/index.js']) {
        expect(includesFile(`${modules}/@webrtc-node/webrtc/${file}`, patterns), file).toBe(true)
      }
      expect(includesFile(`${modules}/@webrtc-node/webrtc/src/native/addon.cc`, patterns)).toBe(false)
      for (const target of allTargets) {
        const pkg = `${modules}/@webrtc-node/webrtc-${target}`
        for (const file of ['package.json', 'webrtc_node.node']) {
          expect(includesFile(`${pkg}/${file}`, patterns), `${pkg}/${file}`).toBe(expectedTargets.includes(target))
        }
      }
    }
    const unpackedPkg = `node_modules/@webrtc-node/webrtc-${expectedTargets[0]}`
    expect(includesFile(`${unpackedPkg}/package.json`, config.asarUnpack)).toBe(true)
    expect(includesFile(`${unpackedPkg}/webrtc_node.node`, config.asarUnpack)).toBe(true)
  })

  it('keeps the files each trimmed package loads at runtime', () => {
    for (const file of [
      'node_modules/mammoth/lib/index.js',
      'node_modules/selection-hook/index.js',
      'node_modules/@earendil-works/pi-coding-agent/dist/index.js',
      'node_modules/onnxruntime-node/dist/index.js',
      'node_modules/sherpa-onnx-node/sherpa-onnx.js'
    ]) {
      expect(includesFile(file), file).toBe(true)
    }
  })
})
