import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { readChangesets } from '@changesets/read'
import { fromMarkdown } from 'mdast-util-from-markdown'

const read = (path) => JSON.parse(readFileSync(path, 'utf8'))
const source = read('package.json')
const manifest = read('plugin.json')
if (!source.private || source.version !== manifest.version) {
  throw new Error('Start with matching plugin.json and private package.json versions')
}

const notes = { en: [], zh: [] }
const changesets = await readChangesets(process.cwd())
for (const { id, releases, summary } of changesets) {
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

const files = ['package.json', 'plugin.json', 'CHANGELOG.md', 'CHANGELOG.zh.md']
const stage = mkdtempSync(join(process.cwd(), '.cherry-version-'))
let cleanup = true
try {
  for (const file of [...files, 'README.md', 'README.zh.md']) cpSync(file, join(stage, file))
  cpSync('.changeset', join(stage, '.changeset'), { recursive: true })
  // Keep Changesets inside this independent plugin, even within a parent workspace.
  writeFileSync(join(stage, 'pnpm-workspace.yaml'), 'packages: ["."]\n')
  execFileSync(process.execPath, [fileURLToPath(import.meta.resolve('@changesets/cli/bin.js')), 'version'], {
    cwd: stage,
    stdio: 'inherit'
  })
  const { version } = read(join(stage, 'package.json'))
  if (version !== manifest.version) {
    writeFileSync(join(stage, 'plugin.json'), JSON.stringify({ ...manifest, version }, null, 2) + '\n')
    for (const [file, entries] of [
      ['CHANGELOG.md', notes.en],
      ['CHANGELOG.zh.md', notes.zh]
    ]) {
      const history = readFileSync(file, 'utf8')
      const heading = fromMarkdown(history).children.find((node) => node.type === 'heading' && node.depth === 2)
      if (!heading || !entries.length) throw new Error(`Missing release notes in ${file}`)
      const start = history.lastIndexOf('\n', heading.position.start.offset - 1) + 1
      writeFileSync(
        join(stage, file),
        history.slice(0, start) + `## ${version}\n\n${entries.join('\n\n')}\n\n` + history.slice(start)
      )
    }
  }
  const tool = new URL('../', import.meta.resolve('@cherrystudio/plugin-cli/vite'))
  const cli = new URL(read(fileURLToPath(new URL('package.json', tool))).bin['cherry-plugin'], tool)
  execFileSync(process.execPath, [fileURLToPath(cli), 'validate', stage], { stdio: 'inherit' })

  const consumed = changesets.map(({ id }) => `.changeset/${id}.md`).filter((file) => !existsSync(join(stage, file)))
  const moved = []
  try {
    for (const file of [...files, ...consumed]) {
      const backup = join(stage, '.originals', file)
      mkdirSync(dirname(backup), { recursive: true })
      renameSync(file, backup)
      moved.push(file)
      if (files.includes(file)) renameSync(join(stage, file), file)
    }
  } catch (error) {
    const failures = []
    for (const file of moved.reverse()) {
      try {
        renameSync(join(stage, '.originals', file), file)
      } catch (failure) {
        failures.push(failure)
      }
    }
    if (failures.length) {
      cleanup = false
      throw new AggregateError([error, ...failures], `Restore failed; original files retained in ${stage}/.originals`)
    }
    throw error
  }
} finally {
  if (cleanup) rmSync(stage, { recursive: true, force: true })
}
