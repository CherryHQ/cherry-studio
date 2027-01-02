import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it, onTestFinished, vi } from 'vitest'

import { listingFiles, readChangelog } from '@cherrystudio/agent-plugin-format/listing'

import { checkListing } from '../../../../../packages/plugin-cli/src/project'
import { officialFixture } from './officialFixture'

const englishNotes = '- Show a Markdown example.'
const chineseNotes = '- 展示 Markdown 示例。'
const previousNotes = '- Initial release.'
const history = (notes: string) => `# Changelog\n\n## 1.1.0\n\n${notes}\n\n## 1.0.0\n\n${previousNotes}\n`

function listingDirectory(english: string, chinese = history(chineseNotes)) {
  const directory = mkdtempSync(join(tmpdir(), 'official-listing-'))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  for (const [language, { readme, changelog }] of Object.entries(listingFiles)) {
    writeFileSync(join(directory, readme), '# Example plugin\n\nPlugin introduction.\n')
    writeFileSync(join(directory, changelog), language === 'en' ? english : chinese)
  }
  return directory
}

it.each([
  ['four backticks with a triple fence', '````markdown', '```', '````'],
  ['six backticks with a shorter fence and longer closing fence', '``````markdown', '`````', '```````'],
  ['tildes with backticks', '~~~markdown', '```', '~~~'],
  ['long tildes with a shorter fence', '~~~~~markdown', '~~~~', '~~~~~'],
  ['backticks with a mismatched fence', '```markdown', '~~~', '```'],
  ['a fence with trailing text inside code', '```markdown', '``` example', '```'],
  ['a closing fence indented four spaces inside code', '````markdown', '    ````', '````'],
  ['indented fences', '   ````markdown', '```', '  `````\t'],
  ['ordinary backticks', '```markdown', 'example', '```'],
  ['ordinary tildes', '~~~markdown', 'example', '~~~']
])('preserves release-validated notes with %s', (_label, opening, content, closing) => {
  const notes = `${englishNotes}\n\n${opening}\n${content}\n## Template heading\n${closing}\n\n- More release notes.`
  const text = history(notes)
  expect(() => checkListing(listingDirectory(text), '1.1.0')).not.toThrow()
  expect(readChangelog(Buffer.from(text), '1.1.0')).toEqual([
    { version: '1.1.0', notes },
    { version: '1.0.0', notes: previousNotes }
  ])
})

it('does not open a backtick fence whose info string contains a backtick', () => {
  const notes = englishNotes + '\n\n```invalid`info'
  const text = history(notes)
  expect(() => checkListing(listingDirectory(text), '1.1.0')).not.toThrow()
  expect(readChangelog(Buffer.from(text), '1.1.0')).toEqual([
    { version: '1.1.0', notes },
    { version: '1.0.0', notes: previousNotes }
  ])
})

it.each([
  ['ascending versions', '## 1.0.0\n\nOld\n\n## 1.1.0\n\nNew', undefined],
  ['duplicate versions', '## 1.1.0\n\nNew\n\n## 1.1.0\n\nDuplicate', '1.1.0'],
  ['wrong latest version', history(englishNotes), '1.2.0'],
  ['missing notes before another version', '## 1.1.0\n\n## 1.0.0\n\nOld', '1.1.0'],
  ['missing final notes', '## 1.1.0\n\nNew\n\n## 1.0.0', '1.1.0']
])('continues to reject %s', (_label, text, version) => {
  expect(() => readChangelog(Buffer.from(text), version)).toThrow()
})

it.each(['en', 'zh'] as const)(
  'loads release-validated nested fences in %s on first open and from a new client',
  async (language) => {
    const { client, assets, releases } = await officialFixture()
    onTestFinished(() => vi.restoreAllMocks())
    const release = releases[1]
    const raw = `https://raw.githubusercontent.com/CherryHQ/cherry-studio/${release.sourceSha}/plugins/independent/`
    assets.set(
      'https://registry.npmjs.org/@cherrystudio%2fofficial-github/1.1.0',
      Buffer.from(
        JSON.stringify({
          name: '@cherrystudio/official-github',
          version: release.version,
          dist: { integrity: release.integrity },
          cherrySource: release.sourceSha,
          repository: { directory: 'plugins/independent' }
        })
      )
    )
    const notes = `${language === 'en' ? englishNotes : chineseNotes}\n\n\`\`\`\`markdown\n\`\`\`\n## Template heading\n\`\`\`\n\`\`\`\``
    const english = history(language === 'en' ? notes : englishNotes)
    const chinese = history(language === 'zh' ? notes : chineseNotes)
    expect(() => checkListing(listingDirectory(english, chinese), '1.1.0')).not.toThrow()
    for (const [locale, { readme, changelog }] of Object.entries(listingFiles)) {
      assets.set(raw + readme, Buffer.from('# Example plugin\n\nPlugin introduction.\n'))
      assets.set(raw + changelog, Buffer.from(locale === 'en' ? english : chinese))
    }
    for (const opening of ['first open', 'new client']) {
      const loader = client()
      for (const locale of ['en', 'zh'] as const) {
        const listing = await loader.listing(release, locale, loader.signal)
        expect(listing?.introduction?.title).toBe('Example plugin')
        expect.soft(listing?.changelog?.length ?? 0, `${locale}: ${opening}`).toBe(2)
        expect.soft(listing?.changelog, `${locale}: ${opening}`).toEqual([
          { version: '1.1.0', notes: locale === language ? notes : locale === 'en' ? englishNotes : chineseNotes },
          { version: '1.0.0', notes: previousNotes }
        ])
      }
      loader.close()
    }
    assets.set(
      raw + listingFiles[language].changelog,
      Buffer.from(history(language === 'en' ? englishNotes : chineseNotes))
    )
    const control = client()
    expect((await control.listing(release, language, control.signal))?.changelog).toEqual([
      { version: '1.1.0', notes: language === 'en' ? englishNotes : chineseNotes },
      { version: '1.0.0', notes: previousNotes }
    ])
    control.close()
  }
)
