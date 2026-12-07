#!/usr/bin/env node
'use strict'

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

// Binaries are published by https://github.com/CherryHQ/cherry-studio-doctor.
const RELEASE_REPO = 'CherryHQ/cherry-studio-doctor'
const DEFAULT_VERSION = 'v0.1.8'

const GOOS = { darwin: 'darwin', win32: 'windows', linux: 'linux', linuxmusl: 'linux' }
const GOARCH = { x64: 'amd64', arm64: 'arm64' }

function binaryName(platform) {
  return platform === 'win32' ? 'cherry-studio-doctor.exe' : 'cherry-studio-doctor'
}

function assetName(platform, arch) {
  const goos = GOOS[platform]
  const goarch = GOARCH[arch]
  if (!goos) throw new Error(`Unsupported Doctor platform: ${platform}`)
  if (!goarch) throw new Error(`Unsupported Doctor architecture: ${arch}`)
  return `cherry-studio-doctor-${goos}-${goarch}${platform === 'win32' ? '.exe' : ''}`
}

async function download(url) {
  const response = await fetch(url, { headers: { 'User-Agent': 'cherry-studio-doctor-fetch' } })
  if (!response.ok) throw new Error(`GET ${url} failed: ${response.status} ${response.statusText}`)
  return Buffer.from(await response.arrayBuffer())
}

function expectedChecksum(manifest, asset) {
  for (const line of manifest.split('\n')) {
    const match = line.trim().match(/^([a-f0-9]{64})\s+\*?(.+)$/)
    if (match && match[2] === asset) return match[1]
  }
  throw new Error(`checksums.txt has no entry for ${asset}`)
}

async function fetchDoctorBinary(options) {
  const version = options.version || process.env.CHERRY_DOCTOR_VERSION || DEFAULT_VERSION
  const asset = assetName(options.platform, options.arch)
  const base = `https://github.com/${RELEASE_REPO}/releases/download/${version}`
  const [binary, manifest] = await Promise.all([
    download(`${base}/${asset}`),
    download(`${base}/checksums.txt`).then((buffer) => buffer.toString('utf8'))
  ])
  const expected = expectedChecksum(manifest, asset)
  const actual = crypto.createHash('sha256').update(binary).digest('hex')
  if (actual !== expected) throw new Error(`Checksum mismatch for ${asset}: expected ${expected}, got ${actual}`)

  const outDir = path.resolve(options.outDir)
  fs.rmSync(outDir, { recursive: true, force: true })
  fs.mkdirSync(outDir, { recursive: true })
  const output = path.join(outDir, binaryName(options.platform))
  fs.writeFileSync(output, binary, { mode: 0o755 })
  if (options.platform !== 'win32') fs.chmodSync(output, 0o755)
  return output
}

function parseFlags(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index++) {
    switch (argv[index]) {
      case '--platform':
        options.platform = argv[++index]
        break
      case '--arch':
        options.arch = argv[++index]
        break
      case '--out':
        options.outDir = argv[++index]
        break
      case '--version':
        options.version = argv[++index]
        break
      case '--dev':
        options.dev = true
        break
      default:
        throw new Error(`Unknown option: ${argv[index]}`)
    }
  }
  if (options.dev) {
    options.platform = options.platform || process.platform
    options.arch = options.arch || process.arch
    options.outDir = options.outDir || path.resolve(__dirname, '..', 'bin', `${options.platform}-${options.arch}`)
  }
  if (!options.platform || !options.arch) throw new Error('--platform and --arch are required')
  if (!options.outDir) throw new Error('--out or --dev is required')
  return options
}

module.exports = { fetchDoctorBinary }

if (require.main === module) {
  fetchDoctorBinary(parseFlags(process.argv.slice(2)))
    .then((output) => process.stdout.write(`Fetched ${output}\n`))
    .catch((error) => {
      process.stderr.write(`${error.stack || error.message}\n`)
      process.exitCode = 1
    })
}
