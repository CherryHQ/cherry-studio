const { accessSync, constants, readdirSync, statSync } = require('node:fs')
const { join, resolve } = require('node:path')

const { buildNativeHelper } = require('./build-native.cjs')

function swiftSources(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = join(directory, entry.name)
    return entry.isDirectory() ? swiftSources(file) : entry.name.endsWith('.swift') ? [file] : []
  })
}

// Windows reports no execute bit, so a stat mode check would rebuild there on every run.
function isExecutable(file) {
  try {
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function prepareNativeHelper({
  platform = process.platform,
  arch = process.arch,
  packageRoot = resolve(__dirname, '..'),
  build = buildNativeHelper
} = {}) {
  if (platform !== 'darwin' || !['arm64', 'x64'].includes(arch)) return null

  const helperPath = join(packageRoot, 'dist', 'native', `darwin-${arch}`, 'cherry-apple-calendar')
  const sources = [
    join(packageRoot, 'scripts', 'build-native.cjs'),
    join(packageRoot, 'native', 'Package.swift'),
    ...swiftSources(join(packageRoot, 'native', 'Sources'))
  ]
  const helper = statSync(helperPath, { throwIfNoEntry: false })
  if (
    helper?.isFile() &&
    helper.size > 0 &&
    isExecutable(helperPath) &&
    sources.every((file) => statSync(file).mtimeMs <= helper.mtimeMs)
  )
    return { helperPath, rebuilt: false }

  return { helperPath: build(arch), rebuilt: true }
}

exports.prepareNativeHelper = prepareNativeHelper

if (require.main === module) {
  const result = prepareNativeHelper()
  if (result)
    process.stdout.write(`Apple Calendar helper ${result.rebuilt ? 'built' : 'ready'}: ${result.helperPath}\n`)
}
