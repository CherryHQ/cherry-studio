#!/usr/bin/env node
'use strict'

const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

if (process.platform !== 'darwin') {
  process.exit(0)
}

const root = path.resolve(__dirname, '..')
const macosDir = path.join(root, 'macos')
const sourceFile = path.join(macosDir, 'Sources', 'main.swift')
const packageFile = path.join(macosDir, 'Package.swift')
const outDir = path.join(root, 'dist', `darwin-${process.arch}`)
const outBin = path.join(outDir, 'cherry-inference-metrics')

function newestMtime(files) {
  let latest = 0
  for (const file of files) {
    try {
      const mtime = fs.statSync(file).mtimeMs
      if (mtime > latest) latest = mtime
    } catch {
      // Ignore missing files.
    }
  }
  return latest
}

const force = process.argv.includes('--force')
if (!force && fs.existsSync(outBin)) {
  const binMtime = fs.statSync(outBin).mtimeMs
  if (binMtime >= newestMtime([sourceFile, packageFile])) {
    process.exit(0)
  }
}

try {
  execFileSync('swift', ['build', '-c', 'release', '--package-path', macosDir], { stdio: 'inherit' })
  const built = path.join(macosDir, '.build', 'release', 'cherry-inference-metrics')
  fs.mkdirSync(outDir, { recursive: true })
  fs.copyFileSync(built, outBin)
  fs.chmodSync(outBin, 0o755)
  execFileSync('codesign', ['--force', '--sign', '-', outBin], { stdio: 'ignore' })
  console.log(`[inference-metrics] built ${path.relative(process.cwd(), outBin)}`)
} catch (error) {
  console.warn('[inference-metrics] native build skipped:', error instanceof Error ? error.message : String(error))
  process.exit(0)
}
