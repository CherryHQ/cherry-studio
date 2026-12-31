import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { readChangesets } from '@changesets/read'

const read = (path) => JSON.parse(readFileSync(path, 'utf8'))
const source = read('package.json')
const manifest = read('plugin.json')
if (!source.private || source.version !== manifest.version) {
  throw new Error('Start with matching plugin.json and private package.json versions')
}

const notes = { en: [], zh: [] }
for (const { id, releases, summary } of await readChangesets(process.cwd())) {
  if (!releases.length) continue
  if (
    releases.length !== 1 ||
    releases[0].name !== source.name ||
    !['patch', 'minor', 'major'].includes(releases[0].type)
  ) {
    throw new Error(`.changeset/${id}.md must select ${source.name} for a patch, minor or major release`)
  }
  const sections = /^## en[ \t]*\r?\n([\s\S]*?)\r?\n## zh[ \t]*\r?\n([\s\S]*)$/.exec(summary.trim())
  const [en, zh] = sections?.slice(1).map((section) => section.trim()) ?? []
  if (!en || !zh || /^##\s/m.test(en) || /^##\s/m.test(zh)) {
    throw new Error(`.changeset/${id}.md requires release notes under ## en followed by ## zh`)
  }
  notes.en.push(en)
  notes.zh.push(zh)
}

execFileSync(process.execPath, [fileURLToPath(import.meta.resolve('@changesets/cli/bin.js')), 'version'], {
  stdio: 'inherit'
})
const { version } = read('package.json')
if (version !== manifest.version) {
  writeFileSync('plugin.json', JSON.stringify({ ...manifest, version }, null, 2) + '\n')
  for (const [file, entries] of [
    ['CHANGELOG.md', notes.en],
    ['CHANGELOG.zh.md', notes.zh]
  ]) {
    const history = readFileSync(file, 'utf8')
    const start = history.search(/^##[ \t]/m)
    if (start < 0 || !entries.length) throw new Error(`Missing release notes in ${file}`)
    writeFileSync(file, history.slice(0, start) + `## ${version}\n\n${entries.join('\n\n')}\n\n` + history.slice(start))
  }
}
