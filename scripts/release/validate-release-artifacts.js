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

    const raw = fs.readFileSync(manifestPath, 'utf8')
    if (manifest.file.endsWith('.json')) {
      const rustManifest = JSON.parse(raw)
      const sigBytes =
        typeof rustManifest?.signature?.sig === 'string' ? Buffer.from(rustManifest.signature.sig, 'base64') : null
      if (rustManifest?.schemaVersion !== 1 || rustManifest?.signature?.alg !== 'ed25519' || sigBytes?.length !== 64) {
        throw new Error(`Invalid signed Windows Rust manifest: ${manifest.file}`)
      }
      if (!Array.isArray(rustManifest?.files) || rustManifest.files.length === 0) {
        throw new Error(`Windows Rust manifest has no file entries: ${manifest.file}`)
      }
      if (!rustManifest?.bundle?.sha256 || !(rustManifest?.bundle?.size > 0)) {
        throw new Error(`Windows Rust manifest is missing bundle digest/size: ${manifest.file}`)
      }
      if (rustManifest?.version !== version) {
        throw new Error(
          `Update manifest version mismatch in ${manifest.file}: expected ${version}, found ${rustManifest?.version ?? 'missing'}`
        )
      }
      const bundleFile = rustManifest?.bundle?.filename
      for (const url of manifest.urls) {
        if (bundleFile !== url) {
          throw new Error(`${manifest.file} does not reference ${url}`)
        }
      }
      continue
    }

    const updateInfo = parse(raw)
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
