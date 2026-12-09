const { execFileSync } = require('node:child_process')

const semver = require('semver')

const RELEASE_LINE_BRANCH_PATTERN = /^release\/v(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const SEMVER_TAG_PATTERN = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const EXACT_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

function compareMajorMinor(a, b) {
  if (a.major !== b.major) return a.major - b.major
  return a.minor - b.minor
}

function parseReleaseLineBranch(branch) {
  const match = RELEASE_LINE_BRANCH_PATTERN.exec(String(branch || '').trim())
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  return {
    branch: `release/v${major}.${minor}`,
    line: `v${major}.${minor}`,
    major,
    minor
  }
}

function parseSemverTag(tag) {
  const trimmed = String(tag || '').trim()
  if (!SEMVER_TAG_PATTERN.test(trimmed)) {
    throw new Error(`Invalid semantic-version tag: ${tag}`)
  }
  const parsed = semver.parse(trimmed.slice(1))
  if (!parsed) {
    throw new Error(`Invalid semantic-version tag: ${tag}`)
  }
  return parsed
}

function releaseLineForTag(tag) {
  const parsed = parseSemverTag(tag)
  return `v${parsed.major}.${parsed.minor}`
}

function releaseBranchForTag(tag) {
  return `release/${releaseLineForTag(tag)}`
}

function milestoneMatchesLine(milestoneTitle, line) {
  const trimmedTitle = String(milestoneTitle || '').trim()
  if (!SEMVER_TAG_PATTERN.test(trimmedTitle)) return false
  return releaseLineForTag(trimmedTitle) === String(line || '').trim()
}

function highestPublishedMajorMinor(publishedTags) {
  let highest = null
  for (const tag of publishedTags || []) {
    if (!SEMVER_TAG_PATTERN.test(String(tag || '').trim())) continue
    const parsed = semver.parse(tag.trim().slice(1))
    if (!parsed) continue
    if (!highest || compareMajorMinor(parsed, highest) > 0) {
      highest = { major: parsed.major, minor: parsed.minor }
    }
  }
  return highest
}

function selectActiveReleaseLine({ branches, publishedTags = [] }) {
  const parsedBranches = (branches || [])
    .map((entry) => {
      const parsed = parseReleaseLineBranch(entry.branch)
      return parsed ? { ...parsed, head: entry.head } : null
    })
    .filter(Boolean)

  if (parsedBranches.length === 0) return null

  parsedBranches.sort((a, b) => compareMajorMinor(b, a))
  const candidate = parsedBranches[0]
  const highestPublished = highestPublishedMajorMinor(publishedTags)
  if (highestPublished && compareMajorMinor(candidate, highestPublished) < 0) {
    return null
  }
  return candidate
}

function resolveReleaseLineState({ packageVersion, publishedTags = [] }) {
  const cleanVersion = String(packageVersion || '').trim()
  if (!EXACT_VERSION_PATTERN.test(cleanVersion) || !semver.valid(cleanVersion)) {
    throw new Error(`Invalid package version: ${packageVersion}`)
  }
  const tag = `v${cleanVersion}`
  const publishedSet = new Set((publishedTags || []).map((entry) => String(entry || '').trim()))
  return publishedSet.has(tag) ? 'accumulating' : 'releasing'
}

function sortPublishedReleases(publishedReleases) {
  return (publishedReleases || [])
    .filter(
      (release) =>
        release &&
        release.draft === false &&
        release.published_at != null &&
        SEMVER_TAG_PATTERN.test(String(release.tag_name || '').trim())
    )
    .slice()
    .sort((a, b) => {
      const timeDiff = Date.parse(a.published_at) - Date.parse(b.published_at)
      if (!Number.isNaN(timeDiff) && timeDiff !== 0) return timeDiff
      return semver.compare(a.tag_name.slice(1), b.tag_name.slice(1))
    })
}

function resolvePreparationRoute({
  requestedVersion,
  currentMainVersion,
  activeLine = null,
  activeLinePackageVersion = null,
  publishedReleases = []
}) {
  if (!EXACT_VERSION_PATTERN.test(currentMainVersion) || !semver.valid(currentMainVersion)) {
    throw new Error(`main package.json contains an invalid semantic version: ${currentMainVersion}`)
  }

  const orderedReleases = sortPublishedReleases(publishedReleases)
  if (orderedReleases.length === 0) {
    throw new Error('No published release exists to use as the preparation baseline')
  }
  const latestPublished = orderedReleases[orderedReleases.length - 1]
  const publishedTags = orderedReleases.map((entry) => entry.tag_name)

  const intent = String(requestedVersion || '').trim()
  const activeState =
    activeLine && activeLinePackageVersion
      ? resolveReleaseLineState({ packageVersion: activeLinePackageVersion, publishedTags })
      : null

  let route
  let targetVersion

  if (intent === 'patch') {
    if (activeLine) {
      if (activeState !== 'accumulating') {
        throw new Error(
          `Active release line ${activeLine.branch} is still releasing v${activeLinePackageVersion}; publish or abandon it before preparing another patch`
        )
      }
      targetVersion = semver.inc(activeLinePackageVersion, 'patch')
      route = 'advance-line'
    } else {
      targetVersion = semver.inc(currentMainVersion, 'patch')
      route = 'cut-minor'
    }
  } else if (intent === 'minor' || intent === 'major') {
    const baseVersion =
      activeLinePackageVersion && semver.gt(activeLinePackageVersion, currentMainVersion)
        ? activeLinePackageVersion
        : currentMainVersion
    const parsedBase = semver.parse(baseVersion)
    const cleanBase =
      parsedBase && parsedBase.prerelease.length > 0
        ? `${parsedBase.major}.${parsedBase.minor}.${parsedBase.patch}`
        : baseVersion
    targetVersion = semver.inc(cleanBase, intent)
    route = 'cut-minor'
  } else if (EXACT_VERSION_PATTERN.test(intent) && semver.valid(intent)) {
    targetVersion = intent
    const parsedTarget = semver.parse(targetVersion)
    if (activeLine) {
      const lineDiff = compareMajorMinor(parsedTarget, activeLine)
      if (lineDiff < 0) {
        throw new Error(
          `Cannot prepare ${targetVersion} because active release line ${activeLine.branch} is already newer`
        )
      }
      if (lineDiff === 0) {
        if (activeState !== 'accumulating') {
          throw new Error(
            `Active release line ${activeLine.branch} is still releasing v${activeLinePackageVersion}; publish or abandon it before preparing ${targetVersion}`
          )
        }
        if (!semver.gt(targetVersion, activeLinePackageVersion)) {
          throw new Error(`Release version ${targetVersion} must be greater than ${activeLinePackageVersion}`)
        }
        route = 'advance-line'
      } else {
        const floorVersion =
          activeLinePackageVersion && semver.gt(activeLinePackageVersion, currentMainVersion)
            ? activeLinePackageVersion
            : currentMainVersion
        if (!semver.gt(targetVersion, floorVersion)) {
          throw new Error(`Release version ${targetVersion} must be greater than ${floorVersion}`)
        }
        route = 'cut-minor'
      }
    } else {
      if (!semver.gt(targetVersion, currentMainVersion)) {
        throw new Error(`Release version ${targetVersion} must be greater than ${currentMainVersion}`)
      }
      route = 'cut-minor'
    }
  } else {
    throw new Error(`Invalid release version intent: ${requestedVersion}`)
  }

  if (!targetVersion) {
    throw new Error(`Unable to compute target version for intent: ${requestedVersion}`)
  }

  if (route === 'cut-minor' && semver.lt(currentMainVersion, latestPublished.tag_name.slice(1))) {
    throw new Error(
      `main records v${currentMainVersion}, but the latest published release is ${latestPublished.tag_name}`
    )
  }

  const targetTag = `v${targetVersion}`
  const targetBranch = releaseBranchForTag(targetTag)
  const targetLine = releaseLineForTag(targetTag)

  let baselineTag = latestPublished.tag_name
  if (route === 'advance-line') {
    const graduatingFromPrerelease =
      semver.prerelease(activeLinePackageVersion) !== null && semver.prerelease(targetVersion) === null
    if (graduatingFromPrerelease) {
      const stableReleases = orderedReleases.filter((entry) => semver.prerelease(entry.tag_name.slice(1)) === null)
      baselineTag =
        stableReleases.length > 0 ? stableReleases[stableReleases.length - 1].tag_name : latestPublished.tag_name
    } else {
      baselineTag = `v${activeLinePackageVersion}`
    }
  }

  return {
    route,
    targetVersion,
    targetTag,
    targetBranch,
    targetLine,
    baselineTag,
    previousLine: activeLine ? activeLine.line : releaseLineForTag(latestPublished.tag_name),
    sourceBranch: route === 'advance-line' ? activeLine.branch : 'main'
  }
}

function readPackageVersionAtRef(cwd, ref) {
  const raw = execFileSync('git', ['show', `${ref}:package.json`], { cwd, encoding: 'utf8' })
  return JSON.parse(raw).version
}

function main() {
  const [command, ...args] = process.argv.slice(2)
  if (command === 'branch-for-tag') {
    process.stdout.write(releaseBranchForTag(args[0]))
    return
  }
  if (command === 'line-for-tag') {
    process.stdout.write(releaseLineForTag(args[0]))
    return
  }
  if (command === 'milestone-matches') {
    process.stdout.write(milestoneMatchesLine(args[0], args[1]) ? 'true' : 'false')
    return
  }
  if (command === 'line-state') {
    const packageVersion = process.env.PACKAGE_VERSION || args[0]
    const releases = JSON.parse(process.env.RELEASE_PAGES || '[]')
      .flat()
      .filter((entry) => entry && entry.draft === false)
      .map((entry) => entry.tag_name)
    process.stdout.write(resolveReleaseLineState({ packageVersion, publishedTags: releases }))
    return
  }
  if (command === 'select-active') {
    const refs = JSON.parse(process.env.RELEASE_REFS || '[]')
      .flat()
      .map((entry) => ({ branch: String(entry.ref || '').replace(/^refs\/heads\//, ''), head: entry.object?.sha }))
    const releases = JSON.parse(process.env.RELEASE_PAGES || '[]')
      .flat()
      .filter((entry) => entry && entry.draft === false)
      .map((entry) => entry.tag_name)
    const active = selectActiveReleaseLine({ branches: refs, publishedTags: releases })
    process.stdout.write(active ? JSON.stringify(active) : '')
    return
  }
  if (command === 'resolve-route') {
    const refs = JSON.parse(process.env.RELEASE_REFS || '[]')
      .flat()
      .map((entry) => ({ branch: String(entry.ref || '').replace(/^refs\/heads\//, ''), head: entry.object?.sha }))
    const publishedReleases = JSON.parse(process.env.RELEASE_PAGES || '[]').flat()
    const publishedTags = publishedReleases
      .filter((entry) => entry && entry.draft === false)
      .map((entry) => entry.tag_name)
    const activeLine = selectActiveReleaseLine({ branches: refs, publishedTags })
    const cwd = process.cwd()
    const currentMainVersion = readPackageVersionAtRef(cwd, process.env.MAIN_REF || 'HEAD')
    const activeLinePackageVersion = activeLine
      ? readPackageVersionAtRef(cwd, activeLine.head || `origin/${activeLine.branch}`)
      : null
    const resolved = resolvePreparationRoute({
      requestedVersion: process.env.REQUESTED_VERSION || args[0],
      currentMainVersion,
      activeLine,
      activeLinePackageVersion,
      publishedReleases
    })
    process.stdout.write(JSON.stringify({ ...resolved, activeLine, activeLinePackageVersion }))
    return
  }
  throw new Error(`Unsupported release-line command: ${command || '<missing>'}`)
}

if (require.main === module) {
  try {
    main()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

module.exports = {
  EXACT_VERSION_PATTERN,
  RELEASE_LINE_BRANCH_PATTERN,
  SEMVER_TAG_PATTERN,
  milestoneMatchesLine,
  parseReleaseLineBranch,
  releaseBranchForTag,
  releaseLineForTag,
  resolvePreparationRoute,
  resolveReleaseLineState,
  selectActiveReleaseLine
}
