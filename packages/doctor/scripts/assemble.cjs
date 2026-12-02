#!/usr/bin/env node
'use strict'

const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const PACKAGE_ROOT = path.resolve(__dirname, '..')
const REPO_ROOT = path.resolve(PACKAGE_ROOT, '../..')

function targetKey(platform, arch) {
  return `${platform}-${arch}`
}

function executableName(platform, base) {
  return platform === 'win32' ? `${base}.exe` : base
}

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function copyDirectory(source, destination) {
  fs.cpSync(source, destination, { recursive: true, force: true })
}

function stagePayload(options) {
  const target = targetKey(options.platform, options.arch)
  const destination = options.destination
  const dist = path.join(PACKAGE_ROOT, 'dist', 'doctor.mjs')
  if (!fs.existsSync(dist)) {
    throw new Error('Neither dist/doctor.mjs exists; run `pnpm --filter @cherrystudio/doctor build` first.')
  }

  fs.rmSync(destination, { recursive: true, force: true })
  fs.mkdirSync(destination, { recursive: true })
  fs.copyFileSync(dist, path.join(destination, 'doctor.mjs'))
  copyDirectory(path.join(PACKAGE_ROOT, 'crush'), path.join(destination, 'crush'))

  const registry = path.join(REPO_ROOT, 'packages', 'provider-registry', 'data', 'providers.json')
  if (!fs.existsSync(registry)) throw new Error(`Provider registry data missing: ${registry}`)
  fs.mkdirSync(path.join(destination, 'provider-registry'), { recursive: true })
  fs.copyFileSync(registry, path.join(destination, 'provider-registry', 'providers.json'))

  const bun =
    options.bunPath || path.join(REPO_ROOT, 'resources', 'binaries', target, executableName(options.platform, 'bun'))
  if (!fs.existsSync(bun)) {
    throw new Error(`Bun for ${target} is missing: ${bun}. Run scripts/download-binaries.js first.`)
  }
  fs.copyFileSync(bun, path.join(destination, executableName(options.platform, 'bun')))
  fs.chmodSync(path.join(destination, executableName(options.platform, 'bun')), 0o755)

  const shellDir = path.join(PACKAGE_ROOT, 'shell')
  if (options.platform === 'win32') {
    for (const name of ['doctor.ps1', 'doctor.cmd'])
      fs.copyFileSync(path.join(shellDir, name), path.join(destination, name))
  } else {
    fs.copyFileSync(path.join(shellDir, 'doctor.sh'), path.join(destination, 'doctor.sh'))
    fs.chmodSync(path.join(destination, 'doctor.sh'), 0o755)
  }
  return target
}

async function assemble(options) {
  const target = targetKey(options.platform, options.arch)
  const outDir = path.resolve(options.outDir)
  const work = path.join(outDir, target)
  stagePayload({ ...options, destination: work })

  const extension = options.platform === 'win32' ? 'zip' : 'tar.gz'
  const assetName = `cherry-doctor-${target}.${extension}`
  const assetPath = path.join(outDir, assetName)
  fs.rmSync(assetPath, { force: true })
  if (options.platform === 'win32') {
    execFileSync(
      'powershell',
      ['-NoProfile', '-Command', `Compress-Archive -Path '${work}\\*' -DestinationPath '${assetPath}' -Force`],
      { stdio: 'inherit' }
    )
  } else {
    execFileSync('tar', ['-czf', assetPath, '-C', work, '.'])
  }

  const version =
    options.version || JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')).version
  const manifestPath = path.join(outDir, 'manifest.json')
  const manifest = fs.existsSync(manifestPath)
    ? JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    : { version, generatedAt: new Date().toISOString(), files: {} }
  manifest.version = version
  manifest.files[assetName] = sha256(assetPath)
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  fs.writeFileSync(
    path.join(outDir, 'checksums.txt'),
    Object.entries(manifest.files)
      .map(([name, digest]) => `${digest}  ${name}`)
      .join('\n') + '\n'
  )
  fs.rmSync(work, { recursive: true, force: true })
  process.stdout.write(`Wrote ${assetPath}\n`)
  return assetPath
}

function parseFlags(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index]
    const next = () => argv[++index]
    switch (flag) {
      case '--platform':
        options.platform = next()
        break
      case '--arch':
        options.arch = next()
        break
      case '--out':
        options.outDir = next()
        break
      case '--stage':
        options.stageDir = next()
        break
      case '--bun':
        options.bunPath = next()
        break
      case '--version':
        options.version = next()
        break
      default:
        throw new Error(`Unknown option: ${flag}`)
    }
  }
  if (!options.platform || !options.arch) throw new Error('--platform and --arch are required')
  if (!options.outDir && !options.stageDir) throw new Error('--out or --stage is required')
  return options
}

async function main() {
  const options = parseFlags(process.argv.slice(2))
  if (options.stageDir) {
    const target = stagePayload({ ...options, destination: path.resolve(options.stageDir) })
    process.stdout.write(`Staged doctor payload for ${target}\n`)
    return
  }
  await assemble(options)
}

module.exports = { assemble, stagePayload }

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${error.stack || error.message}\n`)
    process.exitCode = 1
  })
}
