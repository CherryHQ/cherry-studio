import { createHash } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { fromMarkdown } from 'mdast-util-from-markdown'
import semver from 'semver'

import { maxArchiveBytes } from '../../src/main/features/plugins/package/official/archive'
import {
  listingFiles,
  maxReadmeBytes,
  officialDirectory,
  readIntroduction
} from '../../src/main/features/plugins/package/official/listing'
import { isReleaseVersion, parseOfficialManifest } from '../../src/main/features/plugins/package/official/manifest'
import { readRegularFile } from './package'

function history(path: string, version: string) {
  const bytes = readRegularFile(path, 256 * 1024)
  const { children } = fromMarkdown(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  const versions: string[] = []
  let hasNotes = false
  for (const node of children) {
    if (node.type === 'heading' && node.depth === 2) {
      const [label] = node.children
      const previous = versions.at(-1)
      if (
        node.children.length !== 1 ||
        label?.type !== 'text' ||
        !isReleaseVersion(label.value) ||
        (previous ? !hasNotes || !semver.lt(label.value, previous) : label.value !== version)
      )
        throw new Error(`Expected ${path} entries in descending order starting at ${version}`)
      versions.push(label.value)
      hasNotes = false
    } else if (
      node.type === 'paragraph' ||
      (node.type === 'list' && node.children.some((item) => item.children.some((child) => child.type === 'paragraph')))
    ) {
      hasNotes = true
    }
  }
  if (!versions.length || !hasNotes)
    throw new Error(`Missing release notes in ${path} for ${versions.at(-1) ?? version}`)
  return versions
}

export function checkListing(directory: string, version: string) {
  const [english, chinese] = Object.values(listingFiles).map(({ readme, changelog }) => {
    readIntroduction(readRegularFile(join(directory, readme), maxReadmeBytes))
    return history(join(directory, changelog), version)
  })
  if (!isDeepStrictEqual(english, chinese)) throw new Error('Both changelogs must cover the same versions')
}

// Only a checked-in manifest can select a directory. Dispatch input never becomes a path.
export function releaseTarget(pluginId: string) {
  const matches: { directory: string; digest: string; version: string }[] = []
  for (const entry of readdirSync('plugins', { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const directory = `plugins/${entry.name}`
    const path = join(directory, 'plugin.json')
    if (!existsSync(path)) continue
    const source = readRegularFile(path, maxArchiveBytes)
    const manifest = parseOfficialManifest(source)
    if (manifest.pluginId !== pluginId) continue
    matches.push({ directory, version: manifest.version, digest: createHash('sha256').update(source).digest('hex') })
  }
  if (matches.length !== 1) throw new Error('Expected exactly one matching plugin ID')
  const [{ directory, digest, version }] = matches
  if (!officialDirectory.test(directory)) throw new Error('Invalid plugin source directory')
  checkListing(directory, version)
  return {
    directory,
    check(inventory: { path: string; sha256: string }[]) {
      if (inventory.find((item) => item.path === 'plugin.json')?.sha256 !== digest)
        throw new Error('Archive manifest differs from the selected plugin')
    }
  }
}
