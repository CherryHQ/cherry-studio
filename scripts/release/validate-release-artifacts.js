const fs = require('node:fs')
const path = require('node:path')
const { parse } = require('yaml')

const { getExpectedReleaseArtifacts } = require('./artifacts')

function validateReleaseArtifacts({
  distDirectory,
  platform,
  productName,
  version,
  architecture,
  previewOnly = false
}) {
  const expected = getExpectedReleaseArtifacts({ platform, productName, version, architecture, previewOnly })

  for (const fileName of expected.files) {
    const filePath = path.join(distDirectory, fileName)
    if (!fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Missing release artifact: ${fileName}`)
    }
  }

  for (const manifest of expected.manifests) {
    const manifestPath = path.join(distDirectory, manifest.file)
    if (!fs.statSync(manifestPath, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Missing update manifest: ${manifest.file}`)
    }

    const updateInfo = parse(fs.readFileSync(manifestPath, 'utf8'))
    if (updateInfo?.version !== version) {
      throw new Error(
        `Update manifest version mismatch in ${manifest.file}: expected ${version}, found ${updateInfo?.version ?? 'missing'}`
      )
    }
    const urls = Array.isArray(updateInfo?.files) ? updateInfo.files.map((file) => file.url) : []
    for (const url of manifest.urls) {
      if (!urls.includes(url)) {
        throw new Error(`${manifest.file} does not reference ${url}`)
      }
    }
  }
}

module.exports = { validateReleaseArtifacts }
