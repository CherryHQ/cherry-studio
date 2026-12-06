const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { parse, stringify } = require('yaml')
const { z } = require('zod')

const { getReleaseChannel } = require('./artifacts')

const LEGACY_TARGETS = [
  { platform: 'windows', os: 'windows-latest', arch: 'x64', legacyTarget: 'win7' },
  { platform: 'mac', os: 'macos-latest', arch: 'x64', legacyTarget: 'mac12' },
  { platform: 'mac', os: 'macos-latest', arch: 'arm64', legacyTarget: 'mac12' }
]

const manifestSchema = z.looseObject({
  version: z.string(),
  releaseDate: z.string().optional(),
  files: z.array(z.looseObject({ url: z.string(), sha512: z.string().min(1), size: z.number().positive() }))
})

function getLegacyReleaseTargets(platform) {
  if (!['all', 'windows', 'mac', 'linux'].includes(platform)) {
    throw new Error(`Unsupported release platform: ${platform}`)
  }
  return LEGACY_TARGETS.filter((target) => platform === 'all' || target.platform === platform)
}

function getExpectedLegacyArtifacts({ legacyTarget, version, architecture, productName = 'Cherry Studio' }) {
  const artifactProductName = productName.replace(/ /g, '-')
  const channel = getReleaseChannel(version)

  if (legacyTarget === 'win7') {
    if (architecture !== 'x64') {
      throw new Error(`Unsupported win7 legacy architecture: ${architecture}`)
    }
    const setup = `${artifactProductName}-${version}-win-x64-win7-setup.exe`
    const portable = `${artifactProductName}-${version}-win-x64-win7-portable.exe`
    return {
      files: [setup, portable],
      sourceManifest: `${channel}.yml`,
      targetManifest: `${channel}-win7.yml`,
      manifestUrls: [setup]
    }
  }

  if (legacyTarget === 'mac12') {
    if (!['x64', 'arm64'].includes(architecture)) {
      throw new Error(`Unsupported mac12 legacy architecture: ${architecture}`)
    }
    const zip = `${artifactProductName}-${version}-mac-${architecture}-mac12.zip`
    const dmg = `${artifactProductName}-${version}-mac-${architecture}-mac12.dmg`
    return {
      files: [zip, `${zip}.blockmap`, dmg],
      sourceManifest: `${channel}-mac.yml`,
      targetManifest: `${channel}-mac12-${architecture}.yml`,
      manifestUrls: [zip]
    }
  }

  throw new Error(`Unsupported legacy target: ${legacyTarget}`)
}

async function selectLegacyReleaseUpload({
  legacyTarget,
  tag,
  architecture,
  distDirectory = 'dist',
  productName = 'Cherry Studio'
}) {
  const version = tag.slice(1)
  const expected = getExpectedLegacyArtifacts({ legacyTarget, version, architecture, productName })

  for (const fileName of expected.files) {
    const filePath = path.join(distDirectory, fileName)
    if (!fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Missing legacy release artifact: ${fileName}`)
    }
  }

  const manifestPath = path.join(distDirectory, expected.sourceManifest)
  if (!fs.statSync(manifestPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Missing legacy update manifest: ${expected.sourceManifest}`)
  }

  const update = parse(fs.readFileSync(manifestPath, 'utf8'))
  if (update?.version !== version) {
    throw new Error(
      `Update manifest version mismatch in ${expected.sourceManifest}: expected ${version}, found ${update?.version ?? 'missing'}`
    )
  }

  const allowedUrls = new Set(expected.files.filter((file) => !file.endsWith('.blockmap')))
  const entries = Array.isArray(update?.files) ? update.files : []
  const referencedUrls = new Set(entries.map((entry) => entry.url))
  for (const url of expected.manifestUrls) {
    if (!referencedUrls.has(url)) {
      throw new Error(`${expected.sourceManifest} does not reference ${url}`)
    }
  }
  if (entries.some((entry) => !allowedUrls.has(entry.url)) || (update.path && !allowedUrls.has(update.path))) {
    throw new Error(`Unexpected update reference in ${expected.sourceManifest}`)
  }

  const hashes = new Map()
  for (const entry of entries) {
    const source = path.join(distDirectory, entry.url)
    const hash = createHash('sha512')
    for await (const chunk of fs.createReadStream(source)) hash.update(chunk)
    const digest = hash.digest('base64')
    hashes.set(entry.url, digest)
    if (entry.sha512 !== digest || (entry.size !== undefined && entry.size !== fs.statSync(source).size)) {
      throw new Error(`Update manifest checksum mismatch: ${entry.url}`)
    }
  }
  if (update.path && update.sha512 !== hashes.get(update.path)) {
    throw new Error(`Update manifest checksum mismatch: ${expected.sourceManifest}`)
  }

  const blockmaps = expected.files
    .map((file) => `${file}.blockmap`)
    .filter((file) => !expected.files.includes(file) && fs.existsSync(path.join(distDirectory, file)))

  const entriesToStage = [
    ...[...new Set([...expected.files, ...blockmaps])].map((file) => [
      `legacy/${legacyTarget}/${file}`,
      path.join(distDirectory, file)
    ]),
    [`legacy/${legacyTarget}/${expected.targetManifest}`, manifestPath]
  ]

  return Object.fromEntries(entriesToStage)
}

function mergeLegacyMacManifests({ version, manifests, productName = 'Cherry Studio' }) {
  if (!Array.isArray(manifests) || manifests.length === 0) {
    throw new Error('At least one mac12 update manifest is required')
  }

  const channel = getReleaseChannel(version)
  const expectedByArch = ['x64', 'arm64'].map((architecture) =>
    getExpectedLegacyArtifacts({ legacyTarget: 'mac12', version, architecture, productName })
  )
  const orderedAllowed = expectedByArch.flatMap((entry) => entry.manifestUrls)
  const allowed = new Set(orderedAllowed)
  const files = new Map()
  let metadata

  for (const content of manifests) {
    const manifest = manifestSchema.parse(parse(content))
    if (manifest.version !== version) {
      throw new Error('mac12 update manifest version mismatch')
    }
    metadata ??= manifest
    for (const file of manifest.files) {
      if (!allowed.has(file.url) || files.has(file.url)) {
        throw new Error(`Unexpected mac12 update entry: ${file.url}`)
      }
      files.set(file.url, file)
    }
  }

  if (files.size === 0) {
    throw new Error('mac12 update manifests contain no installer files')
  }

  const ordered = [
    ...orderedAllowed.filter((url) => files.has(url)),
    ...[...files.keys()].filter((url) => !orderedAllowed.includes(url)).sort()
  ].map((url) => files.get(url))

  return {
    file: `${channel}-mac12.yml`,
    contents: stringify({ ...metadata, version, files: ordered, path: ordered[0].url, sha512: ordered[0].sha512 })
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2)
  if (command === 'targets') {
    process.stdout.write(JSON.stringify(getLegacyReleaseTargets(args[0])))
  } else if (command === 'select') {
    const [legacyTarget, architecture] = args
    const sources = await selectLegacyReleaseUpload({
      legacyTarget,
      tag: process.env.TAG,
      architecture
    })
    fs.writeFileSync('release-upload.json', JSON.stringify(sources))
  } else if (command === 'merge-mac12') {
    process.stdout.write(JSON.stringify(mergeLegacyMacManifests(JSON.parse(fs.readFileSync(0, 'utf8')))))
  } else {
    throw new Error('Usage: node scripts/release/legacy-artifacts.js <targets|select|merge-mac12> ...')
  }
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
  })
}

module.exports = {
  LEGACY_TARGETS,
  getExpectedLegacyArtifacts,
  getLegacyReleaseTargets,
  mergeLegacyMacManifests,
  selectLegacyReleaseUpload
}
