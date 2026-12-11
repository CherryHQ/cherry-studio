const fs = require('node:fs')

const semver = require('semver')

const { readBuilderReleaseNotes } = require('./hotfix-release-notes')

function replaceBuilderReleaseNotes(builderContent, newReleaseNotes) {
  const block = readBuilderReleaseNotes(builderContent)
  const replacement = newReleaseNotes
    .split('\n')
    .map((line) => (line ? `    ${line}` : ''))
    .join('\n')
  return `${[...block.lines.slice(0, block.start), replacement, ...block.lines.slice(block.end)].join('\n').replace(/\n*$/, '')}\n`
}

function syncPostReleaseMetadata({
  mainPackagePath,
  mainBuilderPath,
  mainHistoryPath,
  publishedVersion,
  publishedBuilderContent,
  isLatestPublished
}) {
  if (!semver.valid(publishedVersion)) {
    throw new Error(`Invalid published version: ${publishedVersion}`)
  }

  const changedFiles = []
  let versionUpdated = false
  let notesUpdated = false
  let historyUpdated = false

  const mainPkgRaw = fs.readFileSync(mainPackagePath, 'utf8')
  const mainPkg = JSON.parse(mainPkgRaw)
  if (!semver.valid(mainPkg.version)) {
    throw new Error(`main package.json has invalid version: ${mainPkg.version}`)
  }

  if (semver.gt(publishedVersion, mainPkg.version)) {
    const updatedPkg = `${JSON.stringify({ ...mainPkg, version: publishedVersion }, null, 2)}\n`
    if (updatedPkg !== mainPkgRaw) {
      fs.writeFileSync(mainPackagePath, updatedPkg)
      changedFiles.push(mainPackagePath)
      versionUpdated = true
    }
  }

  const { releaseNotes: publishedNotes } = readBuilderReleaseNotes(publishedBuilderContent)
  if (isLatestPublished) {
    const mainBuilderRaw = fs.readFileSync(mainBuilderPath, 'utf8')
    const { releaseNotes: currentMainNotes } = readBuilderReleaseNotes(mainBuilderRaw)
    if (currentMainNotes.trimEnd() !== publishedNotes.trimEnd()) {
      const updatedBuilder = replaceBuilderReleaseNotes(mainBuilderRaw, publishedNotes.trimEnd())
      fs.writeFileSync(mainBuilderPath, updatedBuilder)
      changedFiles.push(mainBuilderPath)
      notesUpdated = true
    }
  }

  if (semver.prerelease(publishedVersion) === null) {
    const mainHistoryRaw = fs.readFileSync(mainHistoryPath, 'utf8')
    const history = JSON.parse(mainHistoryRaw)
    const remaining = history.filter((entry) => entry.version !== publishedVersion)
    remaining.push({ version: publishedVersion, releaseNotes: publishedNotes.trimEnd() })
    remaining.sort((a, b) => {
      if (semver.valid(a.version) && semver.valid(b.version)) {
        return semver.rcompare(a.version, b.version)
      }
      return 0
    })
    const updatedHistory = `${JSON.stringify(remaining, null, 2)}\n`
    if (updatedHistory !== mainHistoryRaw) {
      fs.writeFileSync(mainHistoryPath, updatedHistory)
      changedFiles.push(mainHistoryPath)
      historyUpdated = true
    }
  }

  return { changedFiles, versionUpdated, notesUpdated, historyUpdated }
}

function main() {
  const versionFlag = process.argv.indexOf('--published-version')
  const builderFlag = process.argv.indexOf('--published-builder')
  const latestFlag = process.argv.indexOf('--is-latest')

  const publishedVersion = versionFlag >= 0 ? process.argv[versionFlag + 1] : process.env.PUBLISHED_VERSION
  const publishedBuilderPath = builderFlag >= 0 ? process.argv[builderFlag + 1] : process.env.PUBLISHED_BUILDER_PATH
  const isLatestRaw = latestFlag >= 0 ? process.argv[latestFlag + 1] : process.env.IS_LATEST_PUBLISHED || 'true'

  if (!publishedVersion || !publishedBuilderPath) {
    throw new Error(
      'Usage: sync-post-release-metadata.js --published-version <ver> --published-builder <path> [--is-latest true|false]'
    )
  }

  const result = syncPostReleaseMetadata({
    mainPackagePath: 'package.json',
    mainBuilderPath: 'electron-builder.yml',
    mainHistoryPath: 'resources/cherry-studio/release-history.json',
    publishedVersion,
    publishedBuilderContent: fs.readFileSync(publishedBuilderPath, 'utf8'),
    isLatestPublished: isLatestRaw === 'true'
  })

  process.stdout.write(`${JSON.stringify(result)}\n`)
}

if (require.main === module) {
  try {
    main()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

module.exports = { replaceBuilderReleaseNotes, syncPostReleaseMetadata }
