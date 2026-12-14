const { createHash } = require('node:crypto')
const { createRequire } = require('node:module')
const { Arch } = require('electron-builder')
const { rebuild } = require('@electron/rebuild')
const { execFileSync, execSync } = require('child_process')
const fs = require('fs')
const path = require('path')
const { parse } = require('yaml')

const { ensureLinuxNativeArtifact } = require('../linux-native/download')
const { buildSelectionPanel } = require('../../native/selection-panel/build')
const { buildExternalApp } = require('../../native/external-app/build.cjs')
const { buildTerminalScope } = require('../../native/terminal-scope/build.cjs')
const { prepareNodePty } = require('../../native/terminal-scope/prepareNodePty.cjs')

// if you want to add new prebuild binaries packages with different architectures, you can add them here
// please add to allX64 and allArm64 from pnpm-lock.yaml
const packages = [
  // anydoc converts binary office documents to markdown for the knowledge base.
  // It ships no win32-arm64 build and no wasm fallback, so existing formats use
  // their legacy readers there while newly supported .ppt fails visibly.
  '@firecrawl/anydoc-darwin-arm64',
  '@firecrawl/anydoc-darwin-x64',
  '@firecrawl/anydoc-linux-arm64-gnu',
  '@firecrawl/anydoc-linux-arm64-musl',
  '@firecrawl/anydoc-linux-x64-gnu',
  '@firecrawl/anydoc-linux-x64-musl',
  '@firecrawl/anydoc-win32-x64-msvc',
  '@img/sharp-darwin-arm64',
  '@img/sharp-darwin-x64',
  '@img/sharp-libvips-darwin-arm64',
  '@img/sharp-libvips-darwin-x64',
  '@img/sharp-libvips-linux-arm64',
  '@img/sharp-libvips-linuxmusl-arm64',
  '@img/sharp-libvips-linux-x64',
  '@img/sharp-libvips-linuxmusl-x64',
  '@img/sharp-linux-arm64',
  '@img/sharp-linux-x64',
  '@img/sharp-linuxmusl-arm64',
  '@img/sharp-linuxmusl-x64',
  '@img/sharp-win32-arm64',
  '@img/sharp-win32-x64',
  '@napi-rs/system-ocr-darwin-arm64',
  '@napi-rs/system-ocr-darwin-x64',
  '@napi-rs/system-ocr-win32-arm64-msvc',
  '@napi-rs/system-ocr-win32-x64-msvc',
  '@napi-rs/canvas-linux-x64-gnu',
  '@napi-rs/canvas-linux-x64-musl',
  '@napi-rs/canvas-linux-arm64-gnu',
  '@napi-rs/canvas-linux-arm64-musl',
  '@napi-rs/canvas-darwin-x64',
  '@napi-rs/canvas-darwin-arm64',
  '@napi-rs/canvas-win32-x64-msvc',
  '@napi-rs/canvas-win32-arm64-msvc',
  '@node-datachannel/android-arm64',
  '@node-datachannel/darwin-arm64',
  '@node-datachannel/darwin-x64',
  '@node-datachannel/linux-arm64-gnu',
  '@node-datachannel/linux-arm64-musl',
  '@node-datachannel/linux-x64-gnu',
  '@node-datachannel/linux-x64-musl',
  '@node-datachannel/win32-arm64-msvc',
  '@node-datachannel/win32-x64-msvc',
  '@node-rs/xxhash-darwin-arm64',
  '@node-rs/xxhash-darwin-x64',
  '@node-rs/xxhash-linux-arm64-gnu',
  '@node-rs/xxhash-linux-arm64-musl',
  '@node-rs/xxhash-linux-x64-gnu',
  '@node-rs/xxhash-linux-x64-musl',
  '@node-rs/xxhash-win32-arm64-msvc',
  '@node-rs/xxhash-win32-x64-msvc',
  // sqlite-vec prebuilt extensions (vec0.dylib/.so/.dll), from the @aiany/sqlite-vec fork
  // which adds a windows-arm64 build (upstream ships none). Note the package names use
  // `windows`, not `win32` — see platformTokens below for why the keep-filter must match both.
  '@aiany/sqlite-vec-darwin-arm64',
  '@aiany/sqlite-vec-darwin-x64',
  '@aiany/sqlite-vec-linux-arm64',
  '@aiany/sqlite-vec-linux-x64',
  '@aiany/sqlite-vec-windows-arm64',
  '@aiany/sqlite-vec-windows-x64',
  // Screen capture backend. Its platform binaries are npm sibling packages, not nested
  // under the main package, so they are declared in optionalDependencies like every other
  // family here — that is what puts them at top-level node_modules where the keep/exclude
  // filters and the asarUnpack glob can see them. loong64 is omitted: not a target arch.
  'node-screenshots-darwin-arm64',
  'node-screenshots-darwin-x64',
  'node-screenshots-linux-arm64-gnu',
  'node-screenshots-linux-x64-gnu',
  'node-screenshots-linux-x64-musl',
  'node-screenshots-win32-arm64-msvc',
  'node-screenshots-win32-ia32-msvc',
  'node-screenshots-win32-x64-msvc',
  // macOS permission prompts. Unlike everything above, one package covers both arches.
  'node-mac-permissions'
]

/**
 * Platform-gated packages whose names carry no arch token, so the name matcher in
 * {@link keepPackages} cannot classify them. Kept for every arch of their own platform and
 * excluded everywhere else — otherwise a Windows or Linux package cross-built on a Mac
 * would ship a darwin-only `.node`.
 */
const platformOnlyPackages = {
  darwin: ['node-mac-permissions']
}

const platformToArch = {
  mac: 'darwin',
  windows: 'win32',
  linux: 'linux',
  linuxmusl: 'linuxmusl'
}

async function prepareNativeModulesForElectron(
  context,
  rebuildFn = rebuild,
  ensureLinuxArtifact = ensureLinuxNativeArtifact
) {
  const arch = context.arch === Arch.arm64 ? 'arm64' : 'x64'
  const platformName = context.packager.platform.name
  const platform = platformToArch[platformName]
  const electronVersion = context.packager.config.electronVersion
  const projectRoot = context.packager.projectDir

  if (!platform || !electronVersion) {
    throw new Error(`Cannot resolve Electron rebuild target for ${platformName}-${arch}`)
  }

  if (platform === 'linux') {
    if (context.arch !== Arch.arm64 && context.arch !== Arch.x64) {
      throw new Error(`Unsupported Linux packaging architecture: ${context.arch}`)
    }
    const artifact = ensureLinuxArtifact({ projectRoot, arch })
    process.stdout.write(
      `${artifact.cached ? 'Verified cached' : 'Downloaded'} GLIBC-compatible better-sqlite3 for ` +
        `linux-${arch} (${artifact.inspection.sha256})\n`
    )
    return
  }

  const moduleRoot = path.dirname(require.resolve('better-sqlite3/package.json', { paths: [projectRoot] }))
  const targetPrebuild = path.join(moduleRoot, `prebuilds/${platform}-${arch}.node`)
  const nativeCacheDir = process.env.CHERRY_ELECTRON_NATIVE_CACHE?.trim()
  let cachedBinary = null
  if (nativeCacheDir) {
    const hash = createHash('sha256').update(`${platform}\0${arch}\0${electronVersion}`)
    for (const relPath of ['package.json', 'binding.gyp']) {
      const candidate = path.join(moduleRoot, relPath)
      if (fs.existsSync(candidate)) {
        hash.update('\0').update(fs.readFileSync(candidate))
      }
    }
    const cacheKey = hash.digest('hex').slice(0, 12)
    cachedBinary = path.join(nativeCacheDir, `better-sqlite3-${platform}-${arch}-e${electronVersion}-${cacheKey}.node`)
    if (fs.existsSync(cachedBinary) && fs.statSync(cachedBinary).size > 0) {
      fs.mkdirSync(path.dirname(targetPrebuild), { recursive: true })
      fs.copyFileSync(cachedBinary, targetPrebuild)
      process.stdout.write(`Restored cached Electron better-sqlite3 for ${platform}-${arch} (${cacheKey})\n`)
      return
    }
  }

  const sourceBinding = path.join(moduleRoot, 'build/Release/better_sqlite3.node')
  fs.rmSync(sourceBinding, { force: true })
  const forceBuild = process.env.npm_package_config_node_gyp_force_build
  // better-sqlite3's binding.gyp skips compilation when a bundled N-API prebuild exists.
  process.env.npm_package_config_node_gyp_force_build = '1'
  try {
    await rebuildFn({
      buildPath: projectRoot,
      electronVersion,
      platform,
      arch,
      onlyModules: ['better-sqlite3'],
      force: true,
      buildFromSource: true
    })
    // The v13 loader prefers this file over build/Release, even after a source rebuild.
    fs.copyFileSync(sourceBinding, targetPrebuild)
    if (cachedBinary) {
      fs.mkdirSync(nativeCacheDir, { recursive: true })
      const tempCachePath = `${cachedBinary}.tmp.${process.pid}`
      fs.copyFileSync(targetPrebuild, tempCachePath)
      fs.renameSync(tempCachePath, cachedBinary)
    }
  } finally {
    if (forceBuild === undefined) delete process.env.npm_package_config_node_gyp_force_build
    else process.env.npm_package_config_node_gyp_force_build = forceBuild
  }
}
exports.prepareNativeModulesForElectron = prepareNativeModulesForElectron

// Most native packages encode Electron's platform key (win32) in their name, but some
// (e.g. sqlite-vec) use the npm `windows` convention. Match either so a win32 build keeps
// sqlite-vec-windows-x64 instead of wrongly excluding it.
const keepPackages = (platform, arch) => {
  const platformTokens = platform === 'win32' ? ['win32', 'windows'] : [platform]
  return [
    ...packages.filter((p) => p.includes(arch) && platformTokens.some((t) => p.includes(t))),
    ...(platformOnlyPackages[platform] ?? [])
  ]
}

// Cross-arch prebuilt packages come from supportedArchitectures in pnpm-workspace.yaml —
// pnpm ignores that setting once node_modules exists, so it can't be flipped per pack pass.
// Anything kept for this arch but never installed is a native module the app would fail to
// load at runtime, so stop here instead of shipping it. musl builds are excluded: pnpm
// installs them only on a musl host, and releases are built on glibc.
const assertPrebuiltPackages = (platform, arch) => {
  const missingPackages = keepPackages(platform, arch)
    .filter((p) => !p.includes('musl'))
    .filter((p) => !fs.existsSync(path.join(__dirname, '../..', 'node_modules', p)))
  if (missingPackages.length > 0) {
    throw new Error(
      `Missing prebuilt packages for ${platform}-${arch}: ${missingPackages.join(', ')}\n` +
        `Run \`rm -rf node_modules && pnpm install\` — pnpm only reads supportedArchitectures ` +
        `on a fresh install, so plain \`pnpm install\` (even --force) will not fix it.`
    )
  }
}
exports.assertPrebuiltPackages = assertPrebuiltPackages
exports.keepPackages = keepPackages

function prepareSystemSpeechHelper(
  context,
  buildNativeHelper = require('../../native/system-speech/scripts/build-native.cjs').buildNativeHelper
) {
  const platform = platformToArch[context.packager.platform.name]
  const arch = Arch[context.arch]
  if (platform === 'darwin') {
    buildNativeHelper(arch, platform)
  } else if (platform === 'win32') {
    const config = context.packager.config.win
    const destination = 'system-speech/cherry-system-speech.exe'
    const resources = (config.extraResources ?? []).filter((resource) => resource.to !== destination)
    if (arch === 'x64') {
      buildNativeHelper(arch, platform)
      resources.push({
        from: 'native/system-speech/dist/native/win32-x64/cherry-system-speech.exe',
        to: destination
      })
    }
    config.extraResources = resources
  }
}
exports.prepareSystemSpeechHelper = prepareSystemSpeechHelper

function stripMacMiseSymbols(projectDir, arch) {
  const binaryPath = path.join(projectDir, 'resources', 'binaries', `darwin-${arch}`, 'mise')
  const temporaryDir = fs.mkdtempSync(path.join(projectDir, '.mise-'))
  const strippedPath = path.join(temporaryDir, 'mise')
  try {
    // Replace the bundled path atomically because it can still be a hard link to the dev cache.
    execFileSync('xcrun', ['strip', '-x', '-o', strippedPath, binaryPath], { stdio: 'inherit' })
    // Apple silicon requires a valid binary signature even when the app is unsigned.
    execFileSync('codesign', ['--force', '--sign', '-', strippedPath], { stdio: 'inherit' })
    fs.renameSync(strippedPath, binaryPath)
  } finally {
    fs.rmSync(temporaryDir, { recursive: true, force: true })
  }
}
exports.stripMacMiseSymbols = stripMacMiseSymbols

function stageOpenCv({ config, projectDir, info }) {
  const to = 'node_modules/@techstark/opencv-js/dist'
  // The same builder config is reused for both architectures.
  if (config.files.some((file) => file.to === to)) return

  const paddle = createRequire(require.resolve('ppu-paddle-ocr'))
  const ocv = createRequire(paddle.resolve('ppu-ocv'))
  const source = fs.readFileSync(ocv.resolve('@techstark/opencv-js'), 'utf8')
  // The replacement depends on the Emscripten loader in @techstark/opencv-js 4.10.0-release.1.
  if (
    createHash('sha256').update(source).digest('hex') !==
    '19b46167b59efbef9cc3836264b0b657110833e4b1df84282004b8b3141c048d'
  ) {
    throw new Error('OpenCV loader changed. Verify the offline WASM split before updating the pinned hash.')
  }
  const [assignment, base64] = source.match(/var wasmBinaryFile="data:application\/octet-stream;base64,([^"]+)";/)
  // Supplying the bytes up front prevents instantiateStreaming from fetching a local path as a URL.
  const loader = source.replace(
    assignment,
    'var wasmBinaryFile="opencv.wasm";wasmBinary=wasmBinary||readBinary(locateFile(wasmBinaryFile));'
  )

  const from = fs.mkdtempSync(path.join(projectDir, '.opencv-'))
  info.disposeOnBuildFinish(() => fs.promises.rm(from, { recursive: true, force: true }))
  fs.writeFileSync(path.join(from, 'opencv.js'), loader)
  fs.writeFileSync(path.join(from, 'opencv.wasm'), base64, 'base64')
  config.files.push({ from, to, filter: ['opencv.js', 'opencv.wasm'] })
}
exports.stageOpenCv = stageOpenCv

function prepareAppleCalendarHelper(
  context,
  buildNativeHelper = require('../../native/apple-calendar/scripts/build-native.cjs').buildNativeHelper
) {
  if (platformToArch[context.packager.platform.name] === 'darwin') buildNativeHelper(Arch[context.arch])
}
exports.prepareAppleCalendarHelper = prepareAppleCalendarHelper

const CURSOR_SDK_NATIVE_PACKAGES = [
  '@cursor/sdk-darwin-arm64',
  '@cursor/sdk-darwin-x64',
  '@cursor/sdk-linux-arm64',
  '@cursor/sdk-linux-x64',
  '@cursor/sdk-win32-x64'
]

// Each MXC architecture directory contains binaries for multiple operating systems.
const MXC_BIN_DIR = '**/node_modules/@microsoft/mxc-sdk/bin'
const MXC_PLATFORM_BINARIES = {
  darwin: '{libmxc_ffi.dylib,mxc-exec-mac}',
  linux: '{libmxc_ffi.so,lxc-exec}',
  win32: '{*.dll,*.exe,mxc-wslc-gateway.tar}'
}

const getNativeModuleFilters = (platform, arch) => {
  const keptPackages = keepPackages(platform, arch)
  const keptCursorSdkPackage =
    platform === 'win32' && arch === 'arm64' ? '@cursor/sdk-win32-x64' : `@cursor/sdk-${platform}-${arch}`
  return [
    ...packages.filter((name) => !keptPackages.includes(name)).map((name) => `!**/node_modules/${name}/**`),
    ...CURSOR_SDK_NATIVE_PACKAGES.filter((name) => name !== keptCursorSdkPackage).map(
      (name) => `!**/node_modules/${name}/**`
    ),
    `!**/node_modules/better-sqlite3/prebuilds/!(${platform}-${arch}.node)`,
    `!**/node_modules/selection-hook/prebuilds/!(${platform}-${arch})/**`,
    // Linux MXC uses its own PTY. Exclude node-pty entirely to avoid shipping the build host's pty.node.
    platform === 'linux'
      ? '!**/node_modules/node-pty/**'
      : `!**/node_modules/node-pty/prebuilds/!(${platform}-${arch})/**`,
    `!**/node_modules/@koromix/koffi-!(${platform}-${arch})/**`,
    ...(platform === 'win32'
      ? [`!**/node_modules/@paymoapp/electron-shutdown-handler/prebuilds/!(win32-${arch})/**`]
      : ['!**/node_modules/{@paymoapp/electron-shutdown-handler,registry-js}/**']),
    `!${MXC_BIN_DIR}/!(${arch})/**`,
    ...Object.entries(MXC_PLATFORM_BINARIES)
      .filter(([target]) => target !== platform)
      .map(([, binaries]) => `!${MXC_BIN_DIR}/${arch}/${binaries}`),
    `!${MXC_BIN_DIR}/${arch}/{unix-test-proxy,wxc-test-proxy.exe}`,
    `!**/node_modules/@earendil-works/pi-tui/native/!(${platform})/**`,
    `!**/node_modules/@earendil-works/pi-tui/native/${platform}/prebuilds/!(${platform}-${arch})/**`,
    '!**/node_modules/node-pty/{build,src,deps,third_party}/**'
  ]
}
exports.getNativeModuleFilters = getNativeModuleFilters

exports.default = async function (context) {
  const arch = context.arch === Arch.arm64 ? 'arm64' : 'x64'
  const platformName = context.packager.platform.name
  const platform = platformToArch[platformName]

  prepareSystemSpeechHelper(context)
  prepareAppleCalendarHelper(context)

  await prepareNativeModulesForElectron(context)
  buildSelectionPanel({ platform, arch })
  buildExternalApp({ platform, arch, packaging: true })
  buildTerminalScope({ platform, arch, packaging: true })
  prepareNodePty({ projectRoot: context.packager.projectDir, platform, arch })
  assertPrebuiltPackages(platform, arch)

  console.log(`Downloading bundled binaries for ${platform}-${arch}...`)
  execSync(`node "${path.join(__dirname, '../download-binaries.js')}" ${platform} ${arch} --packaging`, {
    stdio: 'inherit'
  })
  // Fail the build rather than ship a half-empty resources/binaries/<platform>.
  require('../download-binaries').verifyBundledBinaries(platform, arch)
  if (platform === 'darwin') stripMacMiseSymbols(context.packager.projectDir, arch)

  const excludePackages = async (packagesToExclude) => {
    // 从项目根目录的 electron-builder.yml 读取 files 配置，避免多次覆盖配置导致出错
    const electronBuilderConfigPath = path.join(__dirname, '../..', 'electron-builder.yml')
    const electronBuilderConfig = parse(fs.readFileSync(electronBuilderConfigPath, 'utf-8'))
    let filters = electronBuilderConfig.files

    // add filters for other architectures (exclude them)
    filters.push(...packagesToExclude)

    context.packager.config.files[0].filter = filters
  }

  const currentPlatformKey = `${platform}-${arch}`
  // win32-arm64 is in this list so `build:win` (--x64 --arm64) can package it. The
  // @aiany/sqlite-vec fork provides a windows-arm64 vec0.dll, so knowledge-base vector
  // search works on that target too.
  const allBinaryPlatforms = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'win32-x64', 'win32-arm64']
  const excludeBundledBinaryFilters = allBinaryPlatforms
    .filter((p) => p !== currentPlatformKey)
    .map((p) => '!resources/binaries/' + p + '/**')

  await excludePackages([...getNativeModuleFilters(platform, arch), ...excludeBundledBinaryFilters])
  stageOpenCv(context.packager)
}
