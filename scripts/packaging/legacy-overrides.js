const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

const LEGACY_OVERRIDES = require('./legacy-overrides.json')

const LEGACY_BACKUP_DIR_NAME = '.cherry-legacy-addon-backup'
const MANIFEST_FILENAME = 'manifest.json'

function resolveLegacyTargetKey(legacyTarget, arch) {
  if (!legacyTarget || !arch) return null
  return `${legacyTarget}-${arch}`
}

function getLegacyOverrideSpec(legacyTarget, arch) {
  const key = resolveLegacyTargetKey(legacyTarget, arch)
  const spec = key ? LEGACY_OVERRIDES.targets?.[key] : null
  return {
    replace: spec?.replace ?? [],
    strip: spec?.strip ?? []
  }
}

function getBackupRoot(projectRoot) {
  return path.join(projectRoot, 'node_modules', LEGACY_BACKUP_DIR_NAME)
}

function readManifest(backupRoot) {
  const manifestPath = path.join(backupRoot, MANIFEST_FILENAME)
  if (!fs.existsSync(manifestPath)) return { entries: [] }
  return JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
}

function writeManifest(backupRoot, manifest) {
  fs.mkdirSync(backupRoot, { recursive: true })
  fs.writeFileSync(path.join(backupRoot, MANIFEST_FILENAME), JSON.stringify(manifest, null, 2))
}

function clearPackageContents(targetDir) {
  if (!fs.existsSync(targetDir)) return
  for (const entry of fs.readdirSync(targetDir)) {
    if (entry !== 'node_modules') {
      fs.rmSync(path.join(targetDir, entry), { recursive: true, force: true })
    }
  }
}

/**
 * Snapshot the original modern package files before mutating `node_modules` so persistent
 * CI runners can restore clean modern dependencies after packing or recovering from aborts.
 */
function backupAddonBeforeReplace(projectRoot, addon, moduleDir) {
  const backupRoot = getBackupRoot(projectRoot)
  const manifest = readManifest(backupRoot)
  const replacePackage = Boolean(addon.replacePackage)
  const resolvedDir = path.resolve(moduleDir)
  const id = crypto
    .createHash('sha256')
    .update(`${resolvedDir}\0${replacePackage ? '*' : addon.binaryFile}`)
    .digest('hex')
    .slice(0, 16)

  // Keep the first snapshot taken from clean modern node_modules rather than overwriting it.
  if (manifest.entries.some((entry) => entry.id === id)) return

  const backupEntryDir = path.join(backupRoot, id)
  fs.mkdirSync(backupEntryDir, { recursive: true })

  if (replacePackage) {
    for (const item of fs.readdirSync(resolvedDir)) {
      if (item === 'node_modules') continue
      fs.cpSync(path.join(resolvedDir, item), path.join(backupEntryDir, item), { recursive: true })
    }
  } else {
    const sourceFile = path.join(resolvedDir, addon.binaryFile)
    if (!fs.existsSync(sourceFile)) {
      throw new Error(`Cannot back up missing native binary before replacement: ${sourceFile}`)
    }
    const destFile = path.join(backupEntryDir, addon.binaryFile)
    fs.mkdirSync(path.dirname(destFile), { recursive: true })
    fs.copyFileSync(sourceFile, destFile)
  }

  manifest.entries.push({
    id,
    targetDir: resolvedDir,
    binaryFile: addon.binaryFile,
    replacePackage
  })
  writeManifest(backupRoot, manifest)
}

function restoreLegacyNativeAddons(projectRoot) {
  const backupRoot = getBackupRoot(projectRoot)
  const manifestPath = path.join(backupRoot, MANIFEST_FILENAME)
  if (!fs.existsSync(manifestPath)) return false

  const manifest = readManifest(backupRoot)
  for (const entry of [...(manifest.entries ?? [])].reverse()) {
    const backupEntryDir = path.join(backupRoot, entry.id)
    if (!fs.existsSync(backupEntryDir)) continue

    if (entry.replacePackage) {
      clearPackageContents(entry.targetDir)
      fs.mkdirSync(entry.targetDir, { recursive: true })
      fs.cpSync(backupEntryDir, entry.targetDir, { recursive: true })
    } else {
      const backupFile = path.join(backupEntryDir, entry.binaryFile)
      if (!fs.existsSync(backupFile)) continue
      const targetFile = path.join(entry.targetDir, entry.binaryFile)
      fs.mkdirSync(path.dirname(targetFile), { recursive: true })
      fs.copyFileSync(backupFile, targetFile)
    }
  }

  fs.rmSync(backupRoot, { recursive: true, force: true })
  return true
}

if (require.main === module) {
  const [command, projectRootArg] = process.argv.slice(2)
  if (command !== 'restore') {
    console.error(`Usage: ${path.basename(__filename)} restore [projectRoot]`)
    process.exit(1)
  }
  const projectRoot = path.resolve(projectRootArg || path.join(__dirname, '../..'))
  const restored = restoreLegacyNativeAddons(projectRoot)
  console.log(restored ? 'Restored legacy native addon backups.' : 'No legacy native addon backups found.')
}

module.exports = {
  LEGACY_BACKUP_DIR_NAME,
  LEGACY_OVERRIDES,
  backupAddonBeforeReplace,
  clearPackageContents,
  getBackupRoot,
  getLegacyOverrideSpec,
  resolveLegacyTargetKey,
  restoreLegacyNativeAddons
}
