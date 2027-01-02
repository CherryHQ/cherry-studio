import semver from 'semver'

import { isReleaseVersion } from './manifest'

export const maxReadmeBytes = 32 * 1024
export const maxChangelogBytes = 64 * 1024
export const maxChangelogEntries = 100

export const listingFiles = {
  en: { readme: 'README.md', changelog: 'CHANGELOG.md' },
  zh: { readme: 'README.zh.md', changelog: 'CHANGELOG.zh.md' }
} as const

export const officialDirectory = /^plugins\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/

export interface PluginChangelogEntry {
  version: string
  notes: string
}

export function readIntroduction(bytes: Uint8Array) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replaceAll('\r\n', '\n')
  const [heading, paragraph] = text.trim().split(/\n[ \t]*\n/, 2)
  const title = heading.match(/^# ([^\n]+)$/)?.[1].trim()
  const summary = paragraph?.trim().replace(/\s+/g, ' ')
  if (!title || title.length > 80 || !summary || summary.length > 280 || summary.startsWith('#'))
    throw new Error('Expected a title and introductory paragraph in README.md')
  return { title, summary }
}

export function readChangelog(bytes: Uint8Array, expectedVersion?: string): PluginChangelogEntry[] {
  if (bytes.byteLength > maxChangelogBytes) throw new Error('Changelog exceeds size limit')
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replaceAll('\r\n', '\n')
  const entries: PluginChangelogEntry[] = []
  let currentVersion: string | undefined
  let lines: string[] = []
  let inFence = false

  const flush = () => {
    if (!currentVersion) return
    const notes = lines.join('\n').trim()
    if (!notes) throw new Error(`Missing release notes for ${currentVersion}`)
    entries.push({ version: currentVersion, notes })
  }

  for (const line of text.split('\n')) {
    if (/^ {0,3}(```|~~~)/.test(line)) {
      inFence = !inFence
    }
    const heading = !inFence ? line.match(/^##[ \t]+([^\n]+?)[ \t]*$/) : null
    if (heading) {
      flush()
      // CommonMark allows an optional closing sequence of hashes on an ATX heading, so `## 1.2.0 ##` is the same
      // heading as `## 1.2.0`. Validation follows Markdown and accepts both; the reader used to fold the closing
      // hashes into the version, fail `isReleaseVersion`, and reject the whole changelog, which left the
      // marketplace with no release notes at all.
      const version = heading[1].trim().replace(/[ \t]+#+$/, '')
      const previous = currentVersion
      if (
        !isReleaseVersion(version) ||
        (previous ? !semver.lt(version, previous) : expectedVersion !== undefined && version !== expectedVersion)
      ) {
        throw new Error(
          `Expected changelog entries in descending order${expectedVersion ? ` starting at ${expectedVersion}` : ''}`
        )
      }
      currentVersion = version
      lines = []
    } else if (currentVersion) {
      lines.push(line)
    }
  }
  flush()

  if (!entries.length) throw new Error('Expected at least one changelog entry')
  return entries.slice(0, maxChangelogEntries)
}
