const fs = require('node:fs')
const path = require('node:path')

const { readBuilderReleaseNotes } = require('./hotfix-release-notes')

const RELEASE_NOTE_MARKERS = {
  english: '<!--LANG:en-->',
  chinese: '<!--LANG:zh-CN-->',
  end: '<!--LANG:END-->'
}

const STABLE_RELEASE_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

function hasCompleteLanguageMarkers(releaseNotes) {
  const englishMarker = releaseNotes.indexOf(RELEASE_NOTE_MARKERS.english)
  const chineseMarker = releaseNotes.indexOf(RELEASE_NOTE_MARKERS.chinese, englishMarker + 1)
  const endMarker = releaseNotes.indexOf(RELEASE_NOTE_MARKERS.end, chineseMarker + 1)
  return englishMarker >= 0 && chineseMarker > englishMarker && endMarker > chineseMarker
}

function parseReleaseHistory(source) {
  let value
  try {
    value = JSON.parse(source)
  } catch {
    throw new Error('release-history.json must contain valid JSON')
  }

  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('release-history.json must contain a non-empty array')
  }

  const versions = new Set()
  return value.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error(`release-history.json entry ${index} must be an object`)
    }

    const keys = Object.keys(entry).sort()
    if (keys.length !== 2 || keys[0] !== 'releaseNotes' || keys[1] !== 'version') {
      throw new Error(`release-history.json entry ${index} must contain only version and releaseNotes`)
    }

    const { releaseNotes, version } = entry
    if (typeof version !== 'string' || !STABLE_RELEASE_VERSION_PATTERN.test(version)) {
      throw new Error(`release-history.json entry ${index} must have a stable semantic version`)
    }
    if (versions.has(version)) {
      throw new Error(`release-history.json contains duplicate version ${version}`)
    }
    if (typeof releaseNotes !== 'string' || !releaseNotes.trim() || !hasCompleteLanguageMarkers(releaseNotes)) {
      throw new Error(`release-history.json entry ${index} must have complete bilingual release notes`)
    }

    versions.add(version)
    return { releaseNotes, version }
  })
}

function validateCurrentReleaseHistory(current, history) {
  if (!STABLE_RELEASE_VERSION_PATTERN.test(current.version)) return

  if (!history.some(({ version }) => version === current.version)) {
    throw new Error(`release-history.json must contain current stable version ${current.version}`)
  }
}

function readReleaseMetadata(rootDir) {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'))
  if (typeof pkg.version !== 'string' || !pkg.version.trim()) {
    throw new Error('package.json must define a non-empty version')
  }
  const builderContent = fs.readFileSync(path.join(rootDir, 'electron-builder.yml'), 'utf8')
  const { releaseNotes } = readBuilderReleaseNotes(builderContent)
  if (typeof releaseNotes !== 'string' || !releaseNotes.trim()) {
    throw new Error('electron-builder.yml must define non-empty releaseInfo.releaseNotes')
  }
  const historySource = fs.readFileSync(path.join(rootDir, 'resources/cherry-studio/release-history.json'), 'utf8')
  const releaseHistory = parseReleaseHistory(historySource)
  validateCurrentReleaseHistory({ releaseNotes, version: pkg.version }, releaseHistory)

  return {
    version: pkg.version,
    releaseNotes,
    releaseHistory
  }
}

function escapeScriptJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

function renderReleaseMetadataScript(metadata) {
  return [
    `globalThis.__APP_RELEASE_VERSION__ = ${escapeScriptJson(metadata.version)};`,
    `globalThis.__APP_RELEASE_NOTES__ = ${escapeScriptJson(metadata.releaseNotes)};`,
    `globalThis.__APP_RELEASE_HISTORY__ = ${escapeScriptJson(metadata.releaseHistory)};`,
    "if (typeof document !== 'undefined' && document.currentScript && document.currentScript.src) {",
    "  globalThis.__APP_UI_ICONS_BASE_URL__ = new URL('../ui-icons/', document.currentScript.src).href;",
    '}',
    ''
  ].join('\n')
}

function writeReleaseMetadata(rootDir, outputPath = path.join(rootDir, 'out/renderer/release-metadata.js')) {
  const metadata = readReleaseMetadata(rootDir)
  const script = renderReleaseMetadataScript(metadata)
  fs.mkdirSync(path.dirname(outputPath), { recursive: true })
  fs.writeFileSync(outputPath, script, 'utf8')
  return metadata
}

module.exports = {
  parseReleaseHistory,
  validateCurrentReleaseHistory,
  readReleaseMetadata,
  renderReleaseMetadataScript,
  writeReleaseMetadata
}
