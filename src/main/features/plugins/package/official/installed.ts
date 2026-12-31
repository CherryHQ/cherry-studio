import { lstat, mkdir, readdir, readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

import { application } from '@application'
import { maxTarballBytes, readOfficialArchive } from '@cherrystudio/agent-plugin-format/archive'
import { namespace } from '@cherrystudio/agent-plugin-format/extension'
import { atomicWriteFile } from '@main/utils/file'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { officialPackageDigestSchema } from '@shared/utils/officialPluginModule'

import { validatePluginName } from '../containment'
import { officialHostAccess } from './access'
import type { OfficialPayload } from './OfficialPluginClient'

// A killed atomicWriteFile can leave a sibling temporary file. It never counts as an installed package.
const temporaryArchive = /^[a-f0-9]{128}\.tgz\.tmp-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/

export function officialRoot(id: string) {
  if (!id.startsWith('cherry.') || !validatePluginName(id)) throw new Error('Invalid official identity')
  return application.getPath('feature.plugins.packages', id)
}

export async function packagePath(id: string, digest: string) {
  const root = officialRoot(id)
  if (!officialPackageDigestSchema.safeParse(digest).success || !(await lstat(root)).isDirectory())
    throw new Error('Invalid official package path')
  return AbsoluteFilePathSchema.parse(join(root, `${digest}.tgz`))
}

export async function readPayload(id: string, digest: string): Promise<OfficialPayload> {
  const file = await packagePath(id, digest)
  const stat = await lstat(file)
  if (!stat.isFile() || stat.size > maxTarballBytes) throw new Error('Invalid official archive')
  return { bytes: await readFile(file) }
}

// A disabled package has no live server. Use the digest accepted at installation, even offline.
export async function readOfficialDisplay({
  id,
  digest,
  version
}: {
  id: string
  digest: string
  version: string | null
}) {
  const { bytes } = await readPayload(id, digest)
  const { manifest, files } = readOfficialArchive(bytes, {
    integrity: 'sha512-' + Buffer.from(digest, 'hex').toString('base64')
  })
  if (manifest.pluginId !== id || manifest.version !== version) throw new Error('Unexpected package identity')
  const prefix = namespace + '/assets/'
  const artwork: Record<string, string> = {}
  // Bound the entire set sent with the declaration and give the default icon first priority.
  let remaining = 256 * 1024
  for (const path of new Set([prefix + 'icon.svg', ...Object.keys(files)])) {
    if (!path.startsWith(prefix)) continue
    const bytes = files[path]
    if (!bytes || bytes.byteLength > remaining) continue
    remaining -= bytes.byteLength
    artwork[path.slice(prefix.length)] = 'data:image/svg+xml;base64,' + Buffer.from(bytes).toString('base64')
  }
  return {
    display: {
      displayName: manifest.displayName || id,
      shortDescription: manifest.description || undefined,
      logoDataUrl: artwork['icon.svg']
    },
    hostAccess: officialHostAccess(manifest.extension.hostAccess),
    artwork
  }
}

export async function writePayload(id: string, digest: string, bytes: Uint8Array, mode: 'install' | 'update') {
  const root = officialRoot(id)
  await mkdir(root, { recursive: true, mode: 0o700 })
  const file = await packagePath(id, digest)
  const name = basename(file)
  const entries = await readdir(root, { withFileTypes: true })
  // A portable install may own the directory even if its SQLite commit never completed.
  if (
    mode === 'install' &&
    entries.some((entry) => entry.name !== name && !(entry.isFile() && temporaryArchive.test(entry.name)))
  )
    throw new Error('Plugin identity already occupied')
  // Confirmation re-verifies the on-disk bytes. Only a newly created file belongs to this attempt.
  if (entries.some((entry) => entry.name.toLowerCase() === name)) return
  await atomicWriteFile(file, bytes, { mode: 0o600 })
  return file
}
