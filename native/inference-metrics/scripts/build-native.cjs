#!/usr/bin/env node
'use strict'

const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const SWIFT_ARCH_BY_NODE_ARCH = {
  arm64: 'arm64',
  x64: 'x86_64'
}

/**
 * Build and stage `cherry-inference-metrics` for the target macOS architecture.
 * Throws on failure when invoked from packaging so release builds never silently omit the helper.
 */
function buildNativeHelper(arch = process.arch, platform = process.platform) {
  if (platform !== 'darwin') return null
  const swiftArch = SWIFT_ARCH_BY_NODE_ARCH[arch]
  if (!swiftArch) {
    throw new Error(`Unsupported macOS architecture for cherry-inference-metrics: ${arch}`)
  }

  const root = path.resolve(__dirname, '..')
  const macosDir = path.join(root, 'macos')
  const outDir = path.join(root, 'dist', `darwin-${arch}`)
  const outBin = path.join(outDir, 'cherry-inference-metrics')

  execFileSync('swift', ['build', '-c', 'release', '--arch', swiftArch, '--package-path', macosDir], {
    stdio: 'inherit'
  })

  const candidates = [
    path.join(macosDir, '.build', `${swiftArch}-apple-macosx`, 'release', 'cherry-inference-metrics'),
    path.join(macosDir, '.build', 'release', 'cherry-inference-metrics')
  ]
  const built = candidates.find((candidate) => fs.existsSync(candidate))
  if (!built) {
    throw new Error(`Built cherry-inference-metrics binary not found in ${macosDir}/.build`)
  }

  fs.mkdirSync(outDir, { recursive: true })
  fs.copyFileSync(built, outBin)
  fs.chmodSync(outBin, 0o755)
  execFileSync('codesign', ['--force', '--sign', '-', outBin], { stdio: 'ignore' })
  return outBin
}

exports.buildNativeHelper = buildNativeHelper

if (require.main === module) {
  buildNativeHelper(process.argv[2] || process.arch, process.argv[3] || process.platform)
}
