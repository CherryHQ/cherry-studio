export const maxReadmeBytes = 32 * 1024

export const listingFiles = {
  en: { readme: 'README.md', changelog: 'CHANGELOG.md' },
  zh: { readme: 'README.zh.md', changelog: 'CHANGELOG.zh.md' }
} as const

export const officialDirectory = /^plugins\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/

export function readIntroduction(bytes: Uint8Array) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replaceAll('\r\n', '\n')
  const [heading, paragraph] = text.trim().split(/\n[ \t]*\n/, 2)
  const title = heading.match(/^# ([^\n]+)$/)?.[1].trim()
  const summary = paragraph?.trim().replace(/\s+/g, ' ')
  if (!title || title.length > 80 || !summary || summary.length > 280 || summary.startsWith('#'))
    throw new Error('Expected a title and introductory paragraph in README.md')
  return { title, summary }
}
