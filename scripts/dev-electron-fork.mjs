#!/usr/bin/env node
/**
 * Local Electron Fork integration launcher for Cherry Studio.
 *
 * Launches `electron-vite dev` against a locally compiled Electron Fork output
 * directory (e.g. Chromium `src/out/Testing` or `src/out/Release`) or explicit
 * binary path, verifies `better-sqlite3` ABI compatibility, and rebuilds
 * `better-sqlite3` offline against `<out-dir>/gen/node_headers` when needed.
 */

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..')

const VALUE_FLAGS = new Map([
  ['--out-dir', 'outDir'],
  ['--binary', 'binary'],
  ['--headers', 'headers'],
  ['--dts', 'dts']
])

export function isDirectExecution(metaUrl, entryPath = process.argv[1]) {
  if (!entryPath) return false
  return pathToFileURL(path.resolve(entryPath)).href === metaUrl
}

export function getPlatformBinaryRelativePath(platform = process.platform) {
  if (platform === 'darwin') return path.join('Electron.app', 'Contents', 'MacOS', 'Electron')
  if (platform === 'win32') return 'electron.exe'
  return 'electron'
}

export function parseForkArgs(argv = process.argv.slice(2), env = process.env) {
  const normalizedArgv = argv[0] === '--' ? argv.slice(1) : argv
  const sepIndex = normalizedArgv.indexOf('--')
  const ownArgs = sepIndex === -1 ? normalizedArgv : normalizedArgv.slice(0, sepIndex)
  const passthroughArgs = sepIndex === -1 ? [] : normalizedArgv.slice(sepIndex + 1)

  const parsed = {
    outDir: env.CHERRY_ELECTRON_FORK_OUT || undefined,
    binary: env.CHERRY_ELECTRON_FORK_BIN || undefined,
    headers: env.CHERRY_ELECTRON_FORK_HEADERS || undefined,
    dts: env.CHERRY_ELECTRON_FORK_DTS || undefined,
    debug: false,
    skipRebuild: false,
    skipPrep: false,
    check: false,
    dryRun: false,
    help: false,
    passthroughArgs
  }

  for (let i = 0; i < ownArgs.length; i++) {
    const arg = ownArgs[i]
    if (arg === '--help' || arg === '-h') {
      parsed.help = true
      continue
    }
    if (arg === '--debug') {
      parsed.debug = true
      continue
    }
    if (arg === '--skip-rebuild') {
      parsed.skipRebuild = true
      continue
    }
    if (arg === '--skip-prep') {
      parsed.skipPrep = true
      continue
    }
    if (arg === '--check') {
      parsed.check = true
      continue
    }
    if (arg === '--dry-run') {
      parsed.dryRun = true
      continue
    }

    const eqIndex = arg.indexOf('=')
    if (eqIndex !== -1) {
      const flag = arg.slice(0, eqIndex)
      const value = arg.slice(eqIndex + 1)
      const field = VALUE_FLAGS.get(flag)
      if (!field) throw new Error(`Unknown option: ${arg}`)
      if (!value) throw new Error(`Missing value for ${flag}`)
      parsed[field] = value
      continue
    }

    const field = VALUE_FLAGS.get(arg)
    if (field) {
      const next = ownArgs[i + 1]
      if (!next || next.startsWith('--')) {
        throw new Error(`Missing value for ${arg}`)
      }
      parsed[field] = next
      i++
      continue
    }

    throw new Error(`Unknown option: ${arg}`)
  }

  return parsed
}

function inferOutDirFromBinary(binaryPath, platform = process.platform) {
  const normalized = path.resolve(binaryPath)
  if (platform === 'darwin') {
    const macSuffix = path.join('Electron.app', 'Contents', 'MacOS', 'Electron')
    if (normalized.endsWith(macSuffix)) {
      return path.resolve(normalized, '..', '..', '..', '..')
    }
  }
  return path.dirname(normalized)
}

export function resolveForkPaths(options, platform = process.platform) {
  const outDir = options.outDir ? path.resolve(options.outDir) : undefined
  const binaryPath = options.binary
    ? path.resolve(options.binary)
    : outDir
      ? path.join(outDir, getPlatformBinaryRelativePath(platform))
      : undefined
  const resolvedOutDir = outDir ?? (binaryPath ? inferOutDirFromBinary(binaryPath, platform) : undefined)
  const headersDir = options.headers
    ? path.resolve(options.headers)
    : resolvedOutDir
      ? path.join(resolvedOutDir, 'gen', 'node_headers')
      : undefined
  const dtsPath = options.dts
    ? path.resolve(options.dts)
    : resolvedOutDir
      ? path.join(resolvedOutDir, 'gen', 'electron', 'tsc', 'typings', 'electron.d.ts')
      : undefined

  return {
    outDir: resolvedOutDir,
    binaryPath,
    headersDir,
    dtsPath
  }
}

export function buildForkLaunchEnv(baseEnv, resolved) {
  return {
    ...baseEnv,
    ELECTRON_EXEC_PATH: resolved.binaryPath,
    ...(resolved.outDir ? { ELECTRON_OVERRIDE_DIST_PATH: resolved.outDir } : {}),
    CHERRY_ELECTRON_FORK: '1'
  }
}

export function formatHelpText() {
  return [
    'Usage: pnpm dev:fork -- --out-dir <chromium/src/out/Testing> [options] [-- <electron-args>]',
    '',
    'Options:',
    '  --out-dir <path>   Electron Fork build output directory (env: CHERRY_ELECTRON_FORK_OUT)',
    '  --binary <path>    Explicit Electron executable path (env: CHERRY_ELECTRON_FORK_BIN)',
    '  --headers <path>   Custom node_headers directory (default: <out-dir>/gen/node_headers)',
    '  --dts <path>       Custom electron.d.ts path (default: <out-dir>/gen/electron/tsc/typings/electron.d.ts)',
    '  --debug            Start with --inspect --sourcemap --remote-debugging-port=9222',
    '  --skip-rebuild     Skip checking/rebuilding better-sqlite3 against Fork node_headers',
    '  --skip-prep        Skip build:agent-runtimes, prepare:system-speech, download:binaries, build:utility-process',
    '  --check            Probe Fork binary + better-sqlite3 ABI compatibility and exit without launching',
    '  --dry-run          Print resolved paths, ABI probe, and launch command without executing',
    '  -h, --help         Show this help message',
    '',
    'Examples:',
    '  # 1. Build targets in your Electron/Chromium workspace:',
    '  ninja -C out/Testing electron electron:node_headers electron:build_electron_definitions',
    '',
    '  # 2. Launch Cherry Studio against local Fork (auto-rebuilds better-sqlite3 when ABI differs):',
    '  CHERRY_ELECTRON_FORK_OUT=/path/to/chromium/src/out/Testing pnpm dev:fork',
    '  pnpm dev:fork -- --out-dir /path/to/chromium/src/out/Testing --check',
    '  pnpm debug:fork -- --out-dir /path/to/chromium/src/out/Testing',
    '',
    '  # 3. Restore official Electron & better-sqlite3 when switching back:',
    '  pnpm rebuild:electron'
  ].join('\n')
}

function runOrExit(command, args, opts = {}) {
  const res = spawnSync(command, args, { stdio: 'inherit', ...opts })
  if (res.error) throw res.error
  if (typeof res.status === 'number' && res.status !== 0) {
    process.exit(res.status)
  }
}

function probeForkRuntime(binaryPath) {
  const res = spawnSync(
    binaryPath,
    [
      '-e',
      "process.stdout.write(JSON.stringify({ electron: process.versions.electron, node: process.versions.node, modules: process.versions.modules, cherryBrowserApi: process.versions['cherry-browser-api'] ?? null }))"
    ],
    {
      encoding: 'utf8',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    }
  )
  if (res.error) throw res.error
  if (res.status !== 0) {
    throw new Error(`Failed to probe Electron Fork binary (${binaryPath}): ${res.stderr || `exit ${res.status}`}`)
  }
  return JSON.parse(res.stdout.trim())
}

function canLoadNativeModule(binaryPath, moduleDir) {
  const res = spawnSync(binaryPath, ['-e', 'require(process.argv[1])', moduleDir], {
    encoding: 'utf8',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  })
  return {
    ok: res.status === 0,
    stderr: (res.stderr || '').trim()
  }
}

export function main(argv = process.argv.slice(2), repoRoot = DEFAULT_REPO_ROOT) {
  const options = parseForkArgs(argv, process.env)
  if (options.help) {
    console.log(formatHelpText())
    return
  }

  const resolved = resolveForkPaths(options)
  if (!resolved.binaryPath) {
    console.error('Error: missing --out-dir / --binary (or CHERRY_ELECTRON_FORK_OUT / CHERRY_ELECTRON_FORK_BIN).\n')
    console.error(formatHelpText())
    process.exit(1)
  }

  if (!existsSync(resolved.binaryPath)) {
    console.error(`Error: Electron Fork binary not found at: ${resolved.binaryPath}`)
    if (resolved.outDir) {
      console.error(`Build it in your Chromium/Electron workspace first:\n  ninja -C "${resolved.outDir}" electron`)
    }
    process.exit(1)
  }

  const runtime = probeForkRuntime(resolved.binaryPath)
  console.log('[dev:fork] Resolved binary:', resolved.binaryPath)
  console.log('[dev:fork] Runtime versions:', runtime)
  if (!runtime.cherryBrowserApi) {
    console.warn(
      "[dev:fork] Warning: process.versions['cherry-browser-api'] is absent; verify GN arg enable_cherry_browser_apis=true."
    )
  }
  if (resolved.dtsPath) {
    console.log(
      `[dev:fork] Fork electron.d.ts: ${resolved.dtsPath} (${existsSync(resolved.dtsPath) ? 'found' : 'not generated yet'})`
    )
  }

  const requireFromRepo = createRequire(path.join(repoRoot, 'package.json'))
  const betterSqliteDir = path.dirname(requireFromRepo.resolve('better-sqlite3/package.json'))
  const loadCheck = canLoadNativeModule(resolved.binaryPath, betterSqliteDir)
  const pnpmBin = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
  const nodeGypBin = path.join(
    repoRoot,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'node-gyp.cmd' : 'node-gyp'
  )

  if (!loadCheck.ok) {
    console.log(`[dev:fork] better-sqlite3 is not ABI-compatible with Fork Node modules v${runtime.modules}.`)
    const nodeHeaderFile = resolved.headersDir ? path.join(resolved.headersDir, 'include', 'node', 'node.h') : undefined
    const hasHeaders = Boolean(nodeHeaderFile && existsSync(nodeHeaderFile))

    if (options.check || options.dryRun || options.skipRebuild) {
      if (!hasHeaders && resolved.outDir) {
        console.log(`[dev:fork] Missing node_headers (${resolved.headersDir}); build via:`)
        console.log(`  ninja -C "${resolved.outDir}" electron:node_headers`)
      } else if (resolved.headersDir) {
        console.log(
          `[dev:fork] Rebuild command: ${nodeGypBin} rebuild --nodedir=${resolved.headersDir} --runtime=electron --target=${runtime.electron} --arch=${process.arch}`
        )
      }
      if (!options.check && !options.dryRun && options.skipRebuild) {
        console.warn('[dev:fork] --skip-rebuild specified; better-sqlite3 may fail to load at runtime.')
      }
    } else {
      if (!hasHeaders) {
        console.error(`Error: Fork node_headers not found at: ${resolved.headersDir ?? '(unknown)'}`)
        if (resolved.outDir) {
          console.error(
            `Generate headers in your Chromium/Electron workspace:\n  ninja -C "${resolved.outDir}" electron:node_headers`
          )
        }
        process.exit(1)
      }
      console.log(`[dev:fork] Rebuilding better-sqlite3 against ${resolved.headersDir} ...`)
      runOrExit(
        nodeGypBin,
        [
          'rebuild',
          `--nodedir=${resolved.headersDir}`,
          '--runtime=electron',
          `--target=${runtime.electron}`,
          `--arch=${process.arch}`
        ],
        { cwd: betterSqliteDir }
      )
      const recheck = canLoadNativeModule(resolved.binaryPath, betterSqliteDir)
      if (!recheck.ok) {
        console.error(`[dev:fork] better-sqlite3 still failed to load after rebuild:\n${recheck.stderr}`)
        process.exit(1)
      }
      console.log(
        '[dev:fork] better-sqlite3 rebuilt successfully. (Run `pnpm rebuild:electron` to restore official Electron.)'
      )
    }
  } else {
    console.log(`[dev:fork] better-sqlite3 already matches Fork Node modules v${runtime.modules}.`)
  }

  const devArgs = ['exec', 'dotenv', '--', 'electron-vite', 'dev']
  const electronArgs = options.debug
    ? ['--inspect', '--sourcemap', '--remote-debugging-port=9222', ...options.passthroughArgs]
    : options.passthroughArgs
  if (electronArgs.length > 0) {
    devArgs.push('--', ...electronArgs)
  }

  if (options.check || options.dryRun) {
    console.log(`[dev:fork] Launch command: ${pnpmBin} ${devArgs.join(' ')}`)
    console.log('[dev:fork] Launch env:', {
      ELECTRON_EXEC_PATH: resolved.binaryPath,
      ELECTRON_OVERRIDE_DIST_PATH: resolved.outDir,
      CHERRY_ELECTRON_FORK: '1'
    })
    return
  }

  if (!options.skipPrep) {
    runOrExit(pnpmBin, ['run', 'build:agent-runtimes'], { cwd: repoRoot })
    runOrExit(pnpmBin, ['prepare:system-speech'], { cwd: repoRoot })
    runOrExit(pnpmBin, ['download:binaries'], { cwd: repoRoot })
    runOrExit(pnpmBin, ['run', 'build:utility-process'], { cwd: repoRoot })
  }

  runOrExit(pnpmBin, devArgs, {
    cwd: repoRoot,
    env: buildForkLaunchEnv(process.env, resolved)
  })
}

if (isDirectExecution(import.meta.url)) {
  try {
    main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
