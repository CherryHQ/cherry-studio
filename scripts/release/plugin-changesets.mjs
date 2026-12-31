import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

import { applyReleasePlan } from '@changesets/apply-release-plan'
import { assembleReleasePlan } from '@changesets/assemble-release-plan'
import { readConfig } from '@changesets/config'
import { readChangesets } from '@changesets/read'
import { getPackages } from '@manypkg/get-packages'
import { applyEdits, modify } from 'jsonc-parser'

import { parseBilingualReleaseNotes } from './hotfix-release-notes.js'

export function pluginChangesets(workspace, changesets) {
  const plugins = new Map()
  for (const { dir, packageJson } of workspace.packages) {
    const directory = relative(workspace.rootDir, dir).split(sep).join('/')
    const path = join(dir, 'plugin.json')
    if (!/^plugins\/[^/]+$/.test(directory) || !existsSync(path)) continue
    const manifest = readFileSync(path, 'utf8')
    const { version } = JSON.parse(manifest)
    if (packageJson.private !== true || packageJson.version !== version) {
      throw new Error(`${directory} must be a private workspace at plugin.json version ${version}`)
    }
    plugins.set(packageJson.name, { dir, directory, path, manifest })
  }

  const notes = new Map()
  for (const { id, releases, summary } of changesets) {
    if (!releases.some(({ name }) => plugins.has(name))) continue
    if (releases.some(({ name, type }) => !plugins.has(name) || type === 'none')) {
      throw new Error(`.changeset/${id}.md must contain only plugin releases with a version bump`)
    }
    try {
      notes.set(id, parseBilingualReleaseNotes(summary))
    } catch (error) {
      throw new Error(`.changeset/${id}.md: ${error.message}`, { cause: error })
    }
  }
  return { plugins, notes }
}

// The standard CLI leaves private changesets pending. Opt in only the plugins named in those files.
async function versionPlugins() {
  const cwd = process.cwd()
  const changesets = await readChangesets(cwd)
  if (!changesets.length) return
  const workspace = await getPackages(cwd)
  const { config, errors } = await readConfig(cwd, workspace)
  if (errors) throw new Error(errors.join('\n'))
  const { plugins, notes } = pluginChangesets(workspace, changesets)
  if (changesets.length !== notes.size) throw new Error('Unexpected pending changeset after workspace versioning')
  const selected = new Set(changesets.flatMap(({ releases }) => releases.map(({ name }) => name)))
  const settings = {
    ...config,
    changelog: false,
    privatePackages: { version: true, tag: false },
    ignore: workspace.packages.map(({ packageJson }) => packageJson.name).filter((name) => !selected.has(name))
  }
  const plan = assembleReleasePlan(changesets, workspace, settings)
  await applyReleasePlan(plan, workspace, settings)
  for (const { name, newVersion, oldVersion, changesets: ids } of plan.releases) {
    if (!selected.has(name)) continue
    const { dir, path, manifest } = plugins.get(name)
    writeFileSync(path, applyEdits(manifest, modify(manifest, ['version'], newVersion, {})))
    for (const [file, language] of [
      ['CHANGELOG.md', 'english'],
      ['CHANGELOG.zh.md', 'chinese']
    ]) {
      const history = join(dir, file)
      const text = readFileSync(history, 'utf8')
      const start = text.search(/^## /m)
      if (start < 0 || text.slice(start).split('\n')[0].trim() !== `## ${oldVersion}`) {
        throw new Error(`Expected ${history} to start at ${oldVersion}`)
      }
      const lines = ids.map((id) => `- ${notes.get(id)[language]}`).join('\n')
      writeFileSync(history, text.slice(0, start) + `## ${newVersion}\n\n${lines}\n\n` + text.slice(start))
    }
  }
}

if (import.meta.main) await versionPlugins()
