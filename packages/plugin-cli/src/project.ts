import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { fromMarkdown } from 'mdast-util-from-markdown'
import semver from 'semver'

import { listingFiles, maxReadmeBytes, readIntroduction } from '@cherrystudio/agent-plugin-format/listing'
import {
  assertCapabilityEngines,
  isReleaseVersion,
  parseCommunityManifest
} from '@cherrystudio/agent-plugin-format/manifest'

import { readRegularFile } from './archive'

function atFile<T>(path: string, read: () => T) {
  try {
    return read()
  } catch (error) {
    throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
}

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
    const guide = join(directory, readme)
    atFile(guide, () => readIntroduction(readRegularFile(guide, maxReadmeBytes)))
    const file = join(directory, changelog)
    return atFile(file, () => history(file, version))
  })
  if (!isDeepStrictEqual(english, chinese))
    throw new Error('Both changelogs must cover the same versions (CHANGELOG.md and CHANGELOG.zh.md)')
}

export function validateProject(path: string, parse = parseCommunityManifest) {
  const directory = lstatSync(path).isDirectory()
  const file = directory ? join(path, 'plugin.json') : path
  const bytes = readRegularFile(file, 256 * 1024)
  const manifest = atFile(file, () => {
    const parsed = parse(bytes)
    assertCapabilityEngines(parsed.extension)
    return parsed
  })
  if (directory) checkListing(path, manifest.version)
  return { manifest, bytes, directory }
}
