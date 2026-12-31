const fs = require('node:fs')

const { getReleaseDownloadGroups } = require('./artifacts')
const { parseBilingualReleaseNotes, readBuilderReleaseNotes } = require('./hotfix-release-notes')

const PLATFORMS = [
  { id: 'windows', label: 'Windows' },
  { id: 'mac', label: 'macOS' },
  { id: 'linux', label: 'Linux' }
]

function createDownloadTable({ productName, repository, tag }) {
  const version = tag.startsWith('v') ? tag.slice(1) : tag
  const lines = [`## Downloads (${tag})`, '', '| Platform | Architecture | Download |', '| --- | --- | --- |']

  for (const platform of PLATFORMS) {
    const groups = getReleaseDownloadGroups({ platform: platform.id, productName, version })
    if (platform.id === 'mac') groups.reverse()

    for (const { architecture, artifacts } of groups) {
      const architectureLabel =
        platform.id === 'mac' ? (architecture === 'arm64' ? 'Apple silicon (arm64)' : 'Intel (x64)') : architecture
      const downloads = artifacts
        .map(({ fileName, label }) => {
          const url = `https://github.com/${repository}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(fileName)}`
          return `[${label}](${url})`
        })
        .join(' · ')
      lines.push(`| ${platform.label} | ${architectureLabel} | ${downloads} |`)
    }
  }

  return lines.join('\n')
}

function createReleaseNotes(curatedNotes) {
  const { english } = parseBilingualReleaseNotes(curatedNotes)

  return `<details>\n<summary>Release Notes</summary>\n\n${english}\n\n</details>`
}

// GitHub caps bodies at 125,000 characters. Leave room for assets in Linux's 128 KiB RELEASE_JSON entry.
function fitsDraft(body) {
  return Buffer.byteLength(JSON.stringify(body)) <= 64 * 1024
}

function composeReleaseBody({ builderContent, generatedNotes, productName, repository, tag, previousTag = '' }) {
  const curatedNotes = readBuilderReleaseNotes(builderContent).releaseNotes
  const changes = generatedNotes?.trim() || ''

  const body = `${createDownloadTable({ productName, repository, tag })}\n\n${createReleaseNotes(curatedNotes)}`
  const full = changes ? `${body}\n\n${changes}\n` : `${body}\n`
  if (fitsDraft(full)) return full

  if (changes && previousTag) {
    const link = `**Full Changelog**: https://github.com/${repository}/compare/${previousTag}...${tag}`
    const creditsStart = changes.indexOf('## New Contributors')
    const credits = creditsStart < 0 ? '' : changes.slice(creditsStart).split('**Full Changelog**:')[0].trim()
    if (credits) {
      const compact = `${body}\n\n${credits}\n\n${link}\n`
      if (fitsDraft(compact)) return compact
    }
    const linked = `${body}\n\n${link}\n`
    if (fitsDraft(linked)) return linked
  }
  throw new Error('Release body exceeds the draft size budget. Shorten the curated release notes.')
}

function main() {
  const [builderPath, generatedNotesPath, outputPath, repository, tag, productName, previousTag] = process.argv.slice(2)
  if (!builderPath || !generatedNotesPath || !outputPath || !repository || !tag || !productName) {
    throw new Error(
      'Usage: compose-release-body.js <electron-builder.yml> <generated-notes.md> <output.md> <repository> <tag> <product-name> [previous-tag]'
    )
  }

  const body = composeReleaseBody({
    builderContent: fs.readFileSync(builderPath, 'utf8'),
    generatedNotes: generatedNotesPath === '-' ? '' : fs.readFileSync(generatedNotesPath, 'utf8'),
    productName,
    repository,
    previousTag,
    tag
  })
  fs.writeFileSync(outputPath, body)
}

if (require.main === module) {
  try {
    main()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

module.exports = { composeReleaseBody }
