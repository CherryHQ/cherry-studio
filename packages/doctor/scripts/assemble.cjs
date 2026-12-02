#!/usr/bin/env node
'use strict'

const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const PACKAGE_ROOT = path.resolve(__dirname, '..')
const REPO_ROOT = path.resolve(PACKAGE_ROOT, '../..')
const CRUSH_VERSION = '0.104.0'
const CRUSH_RELEASE_BASE = `https://github.com/charmbracelet/crush/releases/download/v${CRUSH_VERSION}/`

const CRUSH_ASSETS = {
  'darwin-arm64': {
    file: 'crush_0.104.0_Darwin_arm64.tar.gz',
    sha256: '3cd1ce44e26755159c5873bcc684b5011c55c55fc1e14dece6a752d0265a9b24'
  },
  'darwin-x64': {
    file: 'crush_0.104.0_Darwin_x86_64.tar.gz',
    sha256: 'a4f7f3897ceb505c464d9526a38b52b4c30abd0973843479d261d72c525e17d9'
  },
  'linux-arm64': {
    file: 'crush_0.104.0_Linux_arm64.tar.gz',
    sha256: 'f89ae37cb2dd525692c324f8c6010ff19e1fd11eddf9a0228677e0270b5cdbc0'
  },
  'linux-x64': {
    file: 'crush_0.104.0_Linux_x86_64.tar.gz',
    sha256: 'e18659eaa503183c8e9bb30931c493d0384dd28a0b18c644e38313507bc2a405'
  },
  'win32-arm64': {
    file: 'crush_0.104.0_Windows_arm64.zip',
    sha256: '2bf62a485ed9109df76d9760971383ef2cbb7d2040da6b767ea417031e2bdca3'
  },
  'win32-x64': {
    file: 'crush_0.104.0_Windows_x86_64.zip',
    sha256: '2a306e2b0c7ab24ef1a59efc9b53f79e95d0a97a97c0e5244ac164eedc620e9e'
  }
}

function targetKey(platform, arch) {
  return `${platform}-${arch}`
}

function executableName(platform, base) {
  return platform === 'win32' ? `${base}.exe` : base
}

// On Unix the staged binary cannot be named `crush`: it would collide with the crush/ prompt directory.
function crushBinaryName(platform) {
  return platform === 'win32' ? 'crush.exe' : 'crush-bin'
}

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function copyDirectory(source, destination) {
  fs.cpSync(source, destination, { recursive: true, force: true })
}

function findFile(root, name) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name)
    if (entry.isFile() && entry.name === name) return full
    if (entry.isDirectory()) {
      const nested = findFile(full, name)
      if (nested) return nested
    }
  }
  return null
}

async function downloadCrush(target, cacheRoot) {
  const asset = CRUSH_ASSETS[target]
  if (!asset) throw new Error(`No pinned Crush build for ${target}`)
  const cacheDir = path.join(cacheRoot, CRUSH_VERSION, target)
  const cached = path.join(cacheDir, executableName(target.split('-')[0], 'crush'))
  if (fs.existsSync(cached)) return cached

  fs.mkdirSync(cacheDir, { recursive: true })
  const archive = path.join(cacheDir, asset.file)
  process.stdout.write(`Downloading Crush ${CRUSH_VERSION} for ${target}...\n`)
  const response = await fetch(`${CRUSH_RELEASE_BASE}${asset.file}`)
  if (!response.ok) throw new Error(`Crush download failed: HTTP ${response.status}`)
  fs.writeFileSync(archive, Buffer.from(await response.arrayBuffer()))
  const actual = sha256(archive)
  if (actual !== asset.sha256) throw new Error(`Crush checksum mismatch: ${actual}`)

  const extractDir = path.join(cacheDir, 'extract')
  fs.rmSync(extractDir, { recursive: true, force: true })
  fs.mkdirSync(extractDir, { recursive: true })
  if (asset.file.endsWith('.zip')) {
    if (process.platform === 'win32') {
      execFileSync(
        'powershell',
        ['-NoProfile', '-Command', `Expand-Archive -Path '${archive}' -DestinationPath '${extractDir}' -Force`],
        { stdio: 'inherit' }
      )
    } else {
      execFileSync('unzip', ['-q', archive, '-d', extractDir])
    }
  } else {
    execFileSync('tar', ['-xzf', archive, '-C', extractDir])
  }
  const binary = findFile(extractDir, executableName(target.split('-')[0], 'crush'))
  if (!binary) throw new Error(`Crush archive did not contain the binary: ${asset.file}`)
  fs.copyFileSync(binary, cached)
  fs.chmodSync(cached, 0o755)
  fs.rmSync(extractDir, { recursive: true, force: true })
  return cached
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

  if (options.crushPath) {
    const name = crushBinaryName(options.platform)
    fs.copyFileSync(options.crushPath, path.join(destination, name))
    fs.chmodSync(path.join(destination, name), 0o755)
  }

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
  const crushPath = options.crushPath || (await downloadCrush(target, path.join(outDir, '.crush-cache')))
  stagePayload({ ...options, destination: work, crushPath })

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
      case '--crush':
        options.crushPath = next()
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
    const crush =
      options.crushPath ||
      (await downloadCrush(targetKey(options.platform, options.arch), path.join(os.tmpdir(), 'cherry-doctor-crush')))
    const target = stagePayload({ ...options, destination: path.resolve(options.stageDir), crushPath: crush })
    process.stdout.write(`Staged doctor payload for ${target}\n`)
    return
  }
  await assemble(options)
}

module.exports = { assemble, stagePayload, downloadCrush, CRUSH_VERSION, CRUSH_ASSETS }

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${error.stack || error.message}\n`)
    process.exitCode = 1
  })
}
