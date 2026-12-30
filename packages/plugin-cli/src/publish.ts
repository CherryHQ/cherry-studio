import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { communityPackage, maxTarballBytes, readCommunityArchive } from '@cherrystudio/agent-plugin-format/archive'

import { describeArchive, readRegularFile, withInventory } from './archive'
import { npmVersion, registry } from './npmRegistry'
import { validateProject } from './project'

interface PublishOptions {
  integrity?: string
  dryRun?: boolean
  retry?: boolean
}

function upload(bytes: Buffer, name: string, version: string) {
  const cwd = mkdtempSync(join(tmpdir(), 'cherry-publish-'))
  try {
    // npm must see the checked bytes even if the input path changes while looking up an existing release.
    writeFileSync(join(cwd, 'plugin.tgz'), bytes, { flag: 'wx' })
    const scope = name.split('/')[0]
    const args = [
      'publish',
      './plugin.tgz',
      '--ignore-scripts',
      '--access',
      'public',
      '--registry=' + registry,
      '--' + scope + ':registry=' + registry,
      '--tag',
      version.includes('-') ? 'next' : 'latest'
    ]
    const windows = process.platform === 'win32'
    execFileSync(windows ? 'cmd.exe' : 'npm', windows ? ['/d', '/s', '/c', 'npm', ...args] : args, {
      cwd,
      stdio: ['inherit', 2, 2]
    })
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

export async function publishPackage(root: string, path: string, { integrity, dryRun, retry }: PublishOptions) {
  const project = validateProject(root)
  const bytes = readRegularFile(path, maxTarballBytes)
  const archive = readCommunityArchive(bytes, { integrity })
  if (!archive.files['plugin.json'].equals(project.bytes))
    throw new Error('Archive differs from the project plugin.json')
  const { pluginId, version } = archive.manifest
  const name = communityPackage(pluginId)
  const result = {
    ...describeArchive(withInventory(archive), name),
    listing: 'Separate registry review required. Community plugins are preview-only.'
  }
  if (dryRun) return { ...result, status: 'dry-run' }

  const pending = `Publication pending for ${name}@${version}. Keep the archive and check with cherry-plugin publish "${path}" --retry --integrity ${archive.integrity}`
  const existing = await npmVersion(name, version).catch((cause: unknown) => {
    throw new Error(`${pending}\n${cause instanceof Error ? cause.message : String(cause)}`, { cause })
  })
  if (existing) {
    if (existing.dist.integrity !== archive.integrity)
      throw new Error(`${name}@${version} already has different bytes. Choose a new version.`)
    return { ...result, status: 'already-published' }
  }
  if (retry) throw new Error(pending)
  try {
    upload(bytes, name, version)
  } catch (cause) {
    throw new Error(pending, { cause })
  }
  return { ...result, status: 'published' }
}
