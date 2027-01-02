const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { parse } = require('yaml')

const { getExpectedReleaseArtifacts } = require('./artifacts')
const { validateReleaseArtifacts } = require('./validate-release-artifacts')

async function hashFile(filePath, algorithm, encoding) {
  const hash = createHash(algorithm)
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk)
  return hash.digest(encoding)
}

async function selectReleaseUpload({ platform, tag, architecture, distDirectory = 'dist' }) {
  const options = {
    platform,
    productName: 'Cherry Studio',
    version: tag.slice(1),
    distDirectory,
    architecture
  }
  validateReleaseArtifacts(options)
  const expected = getExpectedReleaseArtifacts(options)
  const files = [
    ...new Set([
      ...expected.files,
      ...expected.manifests.map((manifest) => manifest.file),
      ...expected.files
        .map((file) => file + '.blockmap')
        .filter((file) => fs.existsSync(path.join(distDirectory, file)))
    ])
  ]
  for (const { file } of expected.manifests) {
    const raw = fs.readFileSync(path.join(distDirectory, file), 'utf8')
    if (file.endsWith('.json')) {
      const manifest = JSON.parse(raw)
      const bundleFile = manifest.bundle?.filename
      if (!expected.files.includes(bundleFile)) {
        throw new Error(`Unexpected update reference in ${file}`)
      }
      const source = path.join(distDirectory, bundleFile)
      const digest = await hashFile(source, 'sha256', 'hex')
      if (manifest.bundle.sha256 !== digest || manifest.bundle.size !== fs.statSync(source).size) {
        throw new Error(`Update manifest checksum mismatch: ${bundleFile}`)
      }
      continue
    }

    const update = parse(raw)
    const manifestArch = file.endsWith('-arm64.yml') ? 'arm64' : 'x64'
    const urls = expected.files.filter(
      (name) => !name.endsWith('.blockmap') && (platform !== 'linux' || name.includes(`-${manifestArch}.`))
    )
    if (update.files.some((entry) => !urls.includes(entry.url)) || (update.path && !urls.includes(update.path))) {
      throw new Error(`Unexpected update reference in ${file}`)
    }
    const hashes = new Map()
    for (const entry of update.files) {
      const source = path.join(distDirectory, entry.url)
      const digest = await hashFile(source, 'sha512', 'base64')
      hashes.set(entry.url, digest)
      if (entry.sha512 !== digest || (entry.size !== undefined && entry.size !== fs.statSync(source).size)) {
        throw new Error(`Update manifest checksum mismatch: ${entry.url}`)
      }
    }
    if (update.path && update.sha512 !== hashes.get(update.path)) {
      throw new Error(`Update manifest checksum mismatch: ${file}`)
    }
  }
  const sources = Object.fromEntries(
    files.map((file) => {
      const name =
        platform === 'mac' && architecture && file.endsWith('.yml')
          ? file.replace(/\.yml$/, `-${architecture}.yml`)
          : file
      return [`global/${platform}/${name}`, path.join(distDirectory, file)]
    })
  )
  if (platform === 'linux' && architecture !== 'arm64' && !tag.includes('-')) {
    sources['common/release-history.json'] = 'resources/cherry-studio/release-history.json'
  }
  return sources
}

if (require.main === module) {
  const [platform, arch] = process.argv.slice(2)
  selectReleaseUpload({ platform, tag: process.env.TAG, architecture: arch === 'all' ? undefined : arch })
    .then((sources) => fs.writeFileSync('release-upload.json', JSON.stringify(sources)))
    .catch((error) => {
      process.stderr.write(`${error.message}\n`)
      process.exitCode = 1
    })
}

module.exports = { selectReleaseUpload }
