const { execFileSync, spawn } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const {
  BUNDLE_CACHE_VERSION,
  BUNDLE_UNITS,
  computeAllUnitCacheKeys,
  formatTimingSummary
} = require('./js-bundle-cache')
const { writeReleaseMetadata } = require('./release-metadata')

const KNOWN_UNIT_DIRS = new Set([
  'main',
  'preload',
  'renderer',
  'ui-icons',
  'utility-process',
  'pi-acp',
  'sandbox-plugin'
])

function parseBundleManifest(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Release bundle manifest must be an object')
  }
  const { sourceSha, version, files } = value
  if (typeof sourceSha !== 'string' || !/^[a-f0-9]{40}$/.test(sourceSha)) {
    throw new Error('Release bundle manifest must contain a 40-char sourceSha')
  }
  if (typeof version !== 'string' || !version.length) {
    throw new Error('Release bundle manifest must contain a non-empty version')
  }
  if (typeof files !== 'object' || files === null || Array.isArray(files)) {
    throw new Error('Release bundle manifest must contain a files map')
  }
  for (const [name, hash] of Object.entries(files)) {
    if (typeof name !== 'string' || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) {
      throw new Error(`Invalid release bundle checksum entry: ${name}`)
    }
  }
  return { sourceSha, version, files }
}

function inventory(directory) {
  const entries = []
  function walk(relative) {
    for (const entry of fs.readdirSync(path.join(directory, relative), { withFileTypes: true })) {
      const name = path.posix.join(relative, entry.name)
      if (entry.isDirectory()) walk(name)
      else if (entry.isFile()) {
        entries.push([
          name,
          createHash('sha256')
            .update(fs.readFileSync(path.join(directory, name)))
            .digest('hex')
        ])
      } else throw new Error(`Unsupported bundle entry: ${name}`)
    }
  }
  walk('')
  for (const part of ['main', 'preload', 'renderer', 'utility-process', 'sandbox-plugin']) {
    if (!entries.some(([name]) => name.startsWith(`${part}/`))) throw new Error(`Missing bundle output: ${part}`)
  }
  for (const entryFile of ['sandbox-plugin/extHostSupervisor.mjs', 'sandbox-plugin/pluginWorkerBootstrap.mjs']) {
    if (!entries.some(([name]) => name === entryFile)) {
      throw new Error(`Missing sandbox-plugin entry: ${entryFile}`)
    }
  }
  return Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b)))
}

function writeBundle({ directory, manifestPath, sourceSha, version }) {
  const manifest = parseBundleManifest({ sourceSha, version, files: inventory(directory) })
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
}

function verifyBundle({ directory, manifestPath, sourceSha, version }) {
  const manifest = parseBundleManifest(JSON.parse(fs.readFileSync(manifestPath, 'utf8')))
  for (const [key, value] of Object.entries({ sourceSha, version })) {
    if (manifest[key] !== value) throw new Error(`Release bundle ${key} mismatch`)
  }
  const files = inventory(directory)
  if (Object.keys(files).length !== Object.keys(manifest.files).length) throw new Error('Release bundle file mismatch')
  for (const [name, hash] of Object.entries(files)) {
    if (manifest.files[name] !== hash) throw new Error(`Release bundle checksum mismatch: ${name}`)
  }
}

function getCacheStatePath() {
  return (
    process.env.CHERRY_BUNDLE_CACHE_STATE ||
    path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'cherry-js-bundle-cache-state.json')
  )
}

function getStageRoot() {
  return (
    process.env.CHERRY_BUNDLE_STAGE_DIR || path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'cherry-js-bundle-stage')
  )
}

function getUnitWorkDir(unit) {
  if (unit.workDir) return unit.workDir
  return unit.stageDir ? path.join(getStageRoot(), unit.stageDir) : unit.outDir
}

function readCacheState() {
  const statePath = getCacheStatePath()
  if (!fs.existsSync(statePath)) return null
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    if (parsed && parsed.version === BUNDLE_CACHE_VERSION && parsed.units) return parsed
  } catch {
    // Ignore invalid cache state and treat as cold build.
  }
  return null
}

function writeCacheState(state) {
  const statePath = getCacheStatePath()
  fs.mkdirSync(path.dirname(statePath), { recursive: true })
  fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`)
}

function hasUsableUnitOutput(unit) {
  const workDir = getUnitWorkDir(unit)
  if (!fs.existsSync(workDir)) return false
  const stat = fs.lstatSync(workDir)
  if (!stat.isDirectory()) return false
  if (unit.name === 'sandbox-plugin') {
    return (
      fs.existsSync(path.join(workDir, 'extHostSupervisor.mjs')) &&
      fs.existsSync(path.join(workDir, 'pluginWorkerBootstrap.mjs'))
    )
  }
  return fs.readdirSync(workDir).length > 0
}

function cleanUnexpectedOutEntries() {
  if (!fs.existsSync('out')) return
  for (const entry of fs.readdirSync('out', { withFileTypes: true })) {
    if (!KNOWN_UNIT_DIRS.has(entry.name)) {
      fs.rmSync(path.join('out', entry.name), { recursive: true, force: true })
    }
  }
}

function mergeStagedUnits(units, targetDir) {
  fs.rmSync(targetDir, { recursive: true, force: true })
  fs.mkdirSync(targetDir, { recursive: true })
  const seenHashes = new Map()

  function copyWalk(sourceRoot, relPosix) {
    const currentDir = relPosix ? path.join(sourceRoot, relPosix) : sourceRoot
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const nextRel = relPosix ? path.posix.join(relPosix, entry.name) : entry.name
      const srcPath = path.join(sourceRoot, nextRel)
      if (entry.isDirectory()) {
        copyWalk(sourceRoot, nextRel)
      } else if (entry.isFile()) {
        const hash = createHash('sha256').update(fs.readFileSync(srcPath)).digest('hex')
        if (seenHashes.has(nextRel)) {
          if (seenHashes.get(nextRel) !== hash) {
            throw new Error(`Conflicting staged output file in ${targetDir}: ${nextRel}`)
          }
          continue
        }
        seenHashes.set(nextRel, hash)
        const destPath = path.join(targetDir, nextRel)
        fs.mkdirSync(path.dirname(destPath), { recursive: true })
        fs.copyFileSync(srcPath, destPath)
      } else {
        throw new Error(`Unsupported staged output entry: ${nextRel}`)
      }
    }
  }

  for (const unit of units) {
    const sourceRoot = getUnitWorkDir(unit)
    if (!fs.existsSync(sourceRoot)) {
      throw new Error(`Missing staged output directory for unit ${unit.name ?? sourceRoot}`)
    }
    copyWalk(sourceRoot, '')
  }
}

function spawnAsync(command, args, { env = process.env, stdio = 'inherit', shell = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio, shell })
    let stdout = ''
    let stderr = ''
    if (child.stdout) child.stdout.on('data', (chunk) => (stdout += chunk))
    if (child.stderr) child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve({ stdout, stderr })
      else {
        const error = new Error(
          `${command} ${args.join(' ')} exited with code ${code}${stderr ? `: ${stderr.trim()}` : ''}`
        )
        error.code = code
        error.stdout = stdout
        error.stderr = stderr
        reject(error)
      }
    })
  })
}

function getPythonCommand() {
  return process.env.CHERRY_PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
}

function hasCosCredentials() {
  return Boolean(process.env.TENCENT_CLOUD_SECRET_ID?.trim() && process.env.TENCENT_CLOUD_SECRET_KEY?.trim())
}

async function restoreCacheCommand() {
  const rootDir = process.cwd()
  const keys = computeAllUnitCacheKeys({ rootDir })
  const helper = process.env.CHERRY_BUNDLE_CACHE_HELPER?.trim()
  const forceRebuild = process.env.CHERRY_REBUILD_BUNDLE === 'true'
  cleanUnexpectedOutEntries()
  fs.rmSync(getStageRoot(), { recursive: true, force: true })

  const unitsState = {}
  if (forceRebuild || !helper || !hasCosCredentials()) {
    for (const unit of BUNDLE_UNITS) {
      fs.rmSync(getUnitWorkDir(unit), { recursive: true, force: true })
      unitsState[unit.name] = { key: keys[unit.name], status: 'miss', restoreMs: 0 }
    }
  } else {
    const python = getPythonCommand()
    await Promise.all(
      BUNDLE_UNITS.map(async (unit) => {
        const key = keys[unit.name]
        const workDir = getUnitWorkDir(unit)
        const start = Date.now()
        try {
          const { stdout, stderr } = await spawnAsync(python, [helper, 'cache-restore', unit.name, key, workDir], {
            stdio: ['ignore', 'pipe', 'pipe']
          })
          if (stderr.trim()) process.stderr.write(`${stderr.trim()}\n`)
          const hit = stdout.trim() === 'hit' && hasUsableUnitOutput(unit)
          if (!hit) fs.rmSync(workDir, { recursive: true, force: true })
          unitsState[unit.name] = {
            key,
            status: hit ? 'hit' : 'miss',
            restoreMs: Date.now() - start
          }
        } catch (error) {
          fs.rmSync(workDir, { recursive: true, force: true })
          process.stderr.write(`Cache restore failed for ${unit.name}: ${error.message}\n`)
          unitsState[unit.name] = { key, status: 'miss', restoreMs: Date.now() - start }
        }
      })
    )
  }

  const missingUnits = BUNDLE_UNITS.filter((unit) => unitsState[unit.name]?.status !== 'hit')
  const allHit = missingUnits.length === 0
  const needsAgentRuntimes = missingUnits.some((unit) => unit.requiresAgentRuntimes)

  writeCacheState({ version: BUNDLE_CACHE_VERSION, units: unitsState, builtUnits: [] })

  for (const unit of BUNDLE_UNITS) {
    const state = unitsState[unit.name]
    process.stdout.write(
      `[cache-restore] ${unit.name}: ${state.status} (${state.key.slice(0, 12)}, ${state.restoreMs}ms)\n`
    )
  }

  if (process.env.GITHUB_OUTPUT) {
    const lines = [
      `all-hit=${allHit}`,
      `needs-agent-runtimes=${needsAgentRuntimes}`,
      `missing-units=${missingUnits.map((unit) => unit.name).join(',')}`
    ]
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`)
  }
}

function getUnitBuildCommand(unit) {
  const customEnv = { ...process.env, CHERRY_RELEASE_JS_ONLY: 'true' }
  const workDir = path.resolve(getUnitWorkDir(unit))
  switch (unit.name) {
    case 'renderer-main':
      return {
        command: 'pnpm',
        args: ['exec', 'electron-vite', 'build'],
        env: {
          ...customEnv,
          CHERRY_BUILD_TARGETS: 'renderer',
          CHERRY_RENDERER_GROUP: 'main',
          CHERRY_EXTERNAL_UI_ICONS: 'true',
          CHERRY_BUILD_OUT_DIR: workDir
        }
      }
    case 'renderer-aux':
      return {
        command: 'pnpm',
        args: ['exec', 'electron-vite', 'build'],
        env: {
          ...customEnv,
          CHERRY_BUILD_TARGETS: 'renderer',
          CHERRY_RENDERER_GROUP: 'aux',
          CHERRY_EXTERNAL_UI_ICONS: 'true',
          CHERRY_BUILD_OUT_DIR: workDir
        }
      }
    case 'ui-icons':
      return {
        command: 'pnpm',
        args: ['run', 'build:ui-icons'],
        env: { ...customEnv, CHERRY_BUILD_OUT_DIR: workDir }
      }
    case 'main':
      return {
        command: 'pnpm',
        args: ['exec', 'electron-vite', 'build'],
        env: {
          ...customEnv,
          CHERRY_BUILD_TARGETS: 'main'
        }
      }
    case 'preload':
      return {
        command: 'pnpm',
        args: ['exec', 'electron-vite', 'build'],
        env: { ...customEnv, CHERRY_BUILD_TARGETS: 'preload' }
      }
    case 'utility-process':
      return {
        command: 'pnpm',
        args: ['exec', 'electron-vite', 'build', '--config', 'electron.vite.entries.config.ts'],
        env: customEnv
      }
    case 'pi-acp':
      return {
        command: 'pnpm',
        args: ['run', 'build:pi-acp'],
        env: customEnv
      }
    case 'sandbox-plugin':
      return {
        command: 'pnpm',
        args: ['run', 'build:sandbox-plugin'],
        env: customEnv
      }
    default:
      throw new Error(`Unknown bundle unit: ${unit.name}`)
  }
}

async function runWithConcurrency(items, concurrency, fn) {
  const queue = [...items]
  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length > 0) {
      const next = queue.shift()
      if (next !== undefined) await fn(next)
    }
  })
  await Promise.all(workers)
}

async function buildCommand() {
  const totalStart = Date.now()
  const sourceSha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  if (process.env.RELEASE_SHA && process.env.RELEASE_SHA !== sourceSha) throw new Error('Release source SHA mismatch')
  const { version } = JSON.parse(fs.readFileSync('package.json', 'utf8'))
  const options = { directory: 'out', manifestPath: 'release-bundle.json', sourceSha, version }

  fs.rmSync(options.manifestPath, { force: true })
  cleanUnexpectedOutEntries()

  const rootDir = process.cwd()
  const state = readCacheState()
  if (!state) {
    fs.rmSync(getStageRoot(), { recursive: true, force: true })
  }
  const keys = computeAllUnitCacheKeys({ rootDir })

  const unitStatuses = {}
  const missingUnits = []
  for (const unit of BUNDLE_UNITS) {
    const cached = state?.units?.[unit.name]
    const skipUiIcons =
      unit.name === 'ui-icons' && process.env.CHERRY_SKIP_UI_ICONS === 'true' && hasUsableUnitOutput(unit)
    const isHit =
      skipUiIcons || (cached?.status === 'hit' && cached.key === keys[unit.name] && hasUsableUnitOutput(unit))
    if (isHit) {
      unitStatuses[unit.name] = { key: keys[unit.name], status: 'cached', durationMs: cached?.restoreMs ?? 0 }
    } else {
      fs.rmSync(getUnitWorkDir(unit), { recursive: true, force: true })
      unitStatuses[unit.name] = { key: keys[unit.name], status: 'built', durationMs: 0 }
      missingUnits.push(unit)
    }
  }

  let agentRuntimesMs
  const needsAgentRuntimes = missingUnits.some((unit) => unit.requiresAgentRuntimes)
  if (needsAgentRuntimes && process.env.CHERRY_SKIP_AGENT_RUNTIMES !== 'true') {
    const start = Date.now()
    await spawnAsync('pnpm', ['run', 'build:agent-runtimes'], {
      stdio: 'inherit',
      shell: process.platform === 'win32'
    })
    agentRuntimesMs = Date.now() - start
  }

  const concurrency = Math.max(1, Number.parseInt(process.env.CHERRY_BUNDLE_CONCURRENCY || '2', 10) || 2)
  await runWithConcurrency(missingUnits, concurrency, async (unit) => {
    const start = Date.now()
    const spec = getUnitBuildCommand(unit)
    await spawnAsync(spec.command, spec.args, {
      env: spec.env,
      stdio: 'inherit',
      shell: process.platform === 'win32'
    })
    unitStatuses[unit.name].durationMs = Date.now() - start
  })

  const mergeStart = Date.now()
  const rendererUnits = BUNDLE_UNITS.filter((unit) => unit.mergeInto === 'out/renderer')
  mergeStagedUnits(rendererUnits, 'out/renderer')
  const mergeMs = Date.now() - mergeStart

  const metadataStart = Date.now()
  writeReleaseMetadata(rootDir)
  const metadataMs = Date.now() - metadataStart

  writeBundle(options)

  const totalMs = Date.now() - totalStart
  const builtUnits = missingUnits.map((unit) => unit.name)
  writeCacheState({
    version: BUNDLE_CACHE_VERSION,
    units: Object.fromEntries(
      BUNDLE_UNITS.map((unit) => [
        unit.name,
        {
          key: keys[unit.name],
          status: unitStatuses[unit.name].status === 'cached' ? 'hit' : 'miss',
          restoreMs: state?.units?.[unit.name]?.restoreMs ?? 0,
          buildMs: unitStatuses[unit.name].status === 'built' ? unitStatuses[unit.name].durationMs : 0
        }
      ])
    ),
    builtUnits
  })

  const summary = formatTimingSummary({
    unitRows: BUNDLE_UNITS.map((unit) => ({
      name: unit.name,
      key: keys[unit.name],
      status: unitStatuses[unit.name].status,
      durationMs: unitStatuses[unit.name].durationMs
    })),
    agentRuntimesMs,
    mergeMs,
    metadataMs,
    totalMs
  })
  process.stdout.write(`\n${summary}\n`)
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`)
  }
}

async function saveCacheCommand() {
  const helper = process.env.CHERRY_BUNDLE_CACHE_HELPER?.trim()
  if (!helper || !hasCosCredentials()) {
    process.stdout.write('[cache-save] Skipping cache save (no cache helper or credentials)\n')
    return
  }
  const state = readCacheState()
  if (!state || !Array.isArray(state.builtUnits) || state.builtUnits.length === 0) {
    process.stdout.write('[cache-save] No newly built units to save\n')
    return
  }

  const python = getPythonCommand()
  await Promise.all(
    state.builtUnits.map(async (unitName) => {
      const unit = BUNDLE_UNITS.find((candidate) => candidate.name === unitName)
      const key = state.units?.[unitName]?.key
      if (!unit || !key || !hasUsableUnitOutput(unit)) return
      const args = [helper, 'cache-save', unit.name, key, getUnitWorkDir(unit)]
      for (const exclude of unit.excludeFromCache) {
        args.push('--exclude', exclude)
      }
      const start = Date.now()
      try {
        await spawnAsync(python, args, { stdio: ['ignore', 'pipe', 'pipe'] })
        process.stdout.write(`[cache-save] ${unit.name}: saved (${key.slice(0, 12)}, ${Date.now() - start}ms)\n`)
      } catch (error) {
        process.stderr.write(`[cache-save] ${unit.name}: failed (${error.message})\n`)
      }
    })
  )
}

async function main() {
  const [command, directory] = process.argv.slice(2)
  if (command === 'check-source' && directory) {
    const { scripts } = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'))
    if (!scripts?.['build:release'] || scripts['build:release:cn']) {
      throw new Error('Release source must support single-package desktop builds')
    }
    return
  }
  if (!['build', 'verify', 'restore-cache', 'save-cache'].includes(command) || directory) {
    throw new Error(
      'Usage: node scripts/release/js-bundle.js <build|verify|restore-cache|save-cache|check-source <directory>>'
    )
  }
  if (command === 'restore-cache') {
    await restoreCacheCommand()
    return
  }
  if (command === 'save-cache') {
    await saveCacheCommand()
    return
  }
  if (command === 'build') {
    await buildCommand()
    return
  }

  const sourceSha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  if (process.env.RELEASE_SHA && process.env.RELEASE_SHA !== sourceSha) throw new Error('Release source SHA mismatch')
  const { version } = JSON.parse(fs.readFileSync('package.json', 'utf8'))
  verifyBundle({ directory: 'out', manifestPath: 'release-bundle.json', sourceSha, version })
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
  })
}

module.exports = { BUNDLE_CACHE_VERSION, writeBundle, verifyBundle, mergeStagedUnits }
