const RELEASE_ARCHITECTURES = ['x64', 'arm64']

function getReleaseChannel(version) {
  const semver = require('semver')
  const prerelease = semver.prerelease(version)
  if (prerelease === null && !semver.valid(version)) {
    throw new Error(`Invalid release version: ${version}`)
  }

  return prerelease === null ? 'latest' : String(prerelease[0])
}

function getReleaseDownloadGroups({ platform, productName, version }) {
  const artifactProductName = productName.replace(/ /g, '-')
  const platformName = platform === 'windows' ? 'win' : platform

  if (!['windows', 'mac', 'linux'].includes(platform)) {
    throw new Error(`Unsupported release platform: ${platform}`)
  }

  return RELEASE_ARCHITECTURES.map((architecture) => {
    const baseName = `${artifactProductName}-${version}-${platformName}-${architecture}`
    let artifacts

    if (platform === 'windows') {
      artifacts = [
        { fileName: `${baseName}-setup.exe`, label: 'Installer' },
        { fileName: `${baseName}-portable.exe`, label: 'Portable' }
      ]
    } else if (platform === 'mac') {
      artifacts = [
        { fileName: `${baseName}.dmg`, label: 'DMG' },
        { fileName: `${baseName}.zip`, label: 'ZIP' }
      ]
    } else {
      artifacts = [
        { fileName: `${baseName}.AppImage`, label: 'AppImage' },
        { fileName: `${baseName}.deb`, label: 'DEB' },
        { fileName: `${baseName}.rpm`, label: 'RPM' }
      ]
    }

    return { architecture, artifacts }
  })
}

function getAllReleaseArtifacts({ platform, productName, version }) {
  const downloadGroups = getReleaseDownloadGroups({ platform, productName, version })
  const channel = getReleaseChannel(version)
  const fileName = (architecture, label) =>
    downloadGroups
      .find((group) => group.architecture === architecture)
      .artifacts.find((artifact) => artifact.label === label).fileName

  if (platform === 'windows') {
    const artifactProductName = productName.replace(/ /g, '-')
    const x64Setup = fileName('x64', 'Installer')
    const arm64Setup = fileName('arm64', 'Installer')
    const x64Bundle = `${artifactProductName}-${version}-win-x64-update.csbundle`
    const arm64Bundle = `${artifactProductName}-${version}-win-arm64-update.csbundle`
    return {
      files: [x64Setup, arm64Setup, fileName('x64', 'Portable'), fileName('arm64', 'Portable'), x64Bundle, arm64Bundle],
      manifests: [
        { file: `${channel}-win-x64-manifest.json`, urls: [x64Bundle] },
        { file: `${channel}-win-arm64-manifest.json`, urls: [arm64Bundle] }
      ]
    }
  }

  if (platform === 'mac') {
    const x64Zip = fileName('x64', 'ZIP')
    const arm64Zip = fileName('arm64', 'ZIP')
    return {
      files: [
        x64Zip,
        `${x64Zip}.blockmap`,
        arm64Zip,
        `${arm64Zip}.blockmap`,
        fileName('x64', 'DMG'),
        fileName('arm64', 'DMG')
      ],
      manifests: [{ file: `${channel}-mac.yml`, urls: [x64Zip, arm64Zip] }]
    }
  }

  if (platform === 'linux') {
    const x64AppImage = fileName('x64', 'AppImage')
    const arm64AppImage = fileName('arm64', 'AppImage')
    return {
      files: [
        x64AppImage,
        fileName('x64', 'DEB'),
        fileName('x64', 'RPM'),
        arm64AppImage,
        fileName('arm64', 'DEB'),
        fileName('arm64', 'RPM')
      ],
      manifests: [
        { file: `${channel}-linux.yml`, urls: [x64AppImage] },
        { file: `${channel}-linux-arm64.yml`, urls: [arm64AppImage] }
      ]
    }
  }

  throw new Error(`Unsupported release platform: ${platform}`)
}

function getExpectedReleaseArtifacts({ architecture, previewOnly = false, ...options }) {
  const downloadGroups = getReleaseDownloadGroups(options)
  const expected = getAllReleaseArtifacts(options)
  let files = expected.files
  let manifests = expected.manifests

  if (previewOnly) {
    const previewLabel = options.platform === 'windows' ? 'Installer' : options.platform === 'mac' ? 'DMG' : 'AppImage'
    const previewFiles = new Set(
      downloadGroups.flatMap((group) =>
        group.artifacts.filter((artifact) => artifact.label === previewLabel).map((artifact) => artifact.fileName)
      )
    )
    files = files.filter((file) => previewFiles.has(file))
    manifests = manifests
      .map((manifest) => ({ ...manifest, urls: manifest.urls.filter((url) => previewFiles.has(url)) }))
      .filter((manifest) => manifest.urls.length > 0)
  }

  if (architecture === undefined) return { files, manifests }
  if (!RELEASE_ARCHITECTURES.includes(architecture))
    throw new Error(`Unsupported release architecture: ${architecture}`)
  const group = downloadGroups.find((entry) => entry.architecture === architecture)
  const archFiles = new Set([
    ...group.artifacts.flatMap(({ fileName }) => [fileName, `${fileName}.blockmap`]),
    ...(options.platform === 'windows'
      ? [`${options.productName.replace(/ /g, '-')}-${options.version}-win-${architecture}-update.csbundle`]
      : [])
  ])
  return {
    files: files.filter((file) => archFiles.has(file)),
    manifests: manifests
      .map((manifest) => ({ ...manifest, urls: manifest.urls.filter((url) => archFiles.has(url)) }))
      .filter((manifest) => manifest.urls.length > 0)
  }
}

module.exports = { getExpectedReleaseArtifacts, getReleaseDownloadGroups, getReleaseChannel }
