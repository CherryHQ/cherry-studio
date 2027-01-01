import { createHash } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import packTarball from 'libnpmpack'

import {
  communityPackage,
  entryGuard,
  maxArchiveBytes,
  maxTarballBytes,
  readCommunityArchive,
  validateFiles
} from '@cherrystudio/agent-plugin-format/archive'
import { assertCapabilityEngines, parseCommunityManifest } from '@cherrystudio/agent-plugin-format/manifest'

type Archive = ReturnType<typeof readCommunityArchive>

interface PackagePolicy {
  parse: typeof parseCommunityManifest
  metadata(manifest: Archive['manifest']): { name: string; version: string }
  inspect(bytes: Uint8Array, integrity?: string): Archive
}

export const communityPolicy: PackagePolicy = {
  parse: parseCommunityManifest,
  metadata: ({ pluginId, version }) => ({ name: communityPackage(pluginId), version }),
  inspect: (bytes, integrity) => readCommunityArchive(bytes, { integrity })
}

export function withInventory(archive: Archive) {
  const inventory = Object.keys(archive.files)
    .sort()
    .map((path) => {
      const data = archive.files[path]
      return { path, length: data.byteLength, sha256: createHash('sha256').update(data).digest('hex') }
    })
  return { ...archive, inventory }
}

function writePackFile(path: string, data: string | Buffer) {
  writeFileSync(path, data)
  // npm preserves file modes in tar headers. Set the final mode after the runner's umask is applied.
  chmodSync(path, 0o644)
}

async function pack(files: Map<string, Buffer>, policy: PackagePolicy) {
  const manifest = validateFiles(files, policy.parse)
  assertCapabilityEngines(manifest.extension)
  const metadata = policy.metadata(manifest)
  const cwd = mkdtempSync(join(tmpdir(), 'cherry-npm-'))
  try {
    writePackFile(join(cwd, 'package.json'), JSON.stringify(metadata))
    for (const [path, data] of files) {
      const dest = join(cwd, path)
      mkdirSync(dirname(dest), { recursive: true })
      writePackFile(dest, data)
    }
    const bytes = await packTarball(resolve(cwd), {
      ignoreScripts: true,
      dryRun: true,
      offline: true
    })
    const archive = withInventory(policy.inspect(bytes, bytes.integrity))
    if (
      files.size !== archive.inventory.length ||
      archive.inventory.some(({ path }) => !files.get(path)?.equals(archive.files[path]))
    )
      throw new Error('Packaging changed the plugin files')
    return { bytes, ...describeArchive(archive, metadata.name) }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

export function readRegularFile(path: string, limit: number) {
  const file = lstatSync(path)
  if (!file.isFile() || file.size > limit) throw new Error(`Expected a regular file within package limits: ${path}`)
  const fd = openSync(path, 'r')
  try {
    const current = fstatSync(fd)
    if (current.dev !== file.dev || current.ino !== file.ino || current.size !== file.size)
      throw new Error('File changed during packaging')
    const data = Buffer.alloc(current.size)
    let offset = 0
    while (offset < data.length) {
      const count = readSync(fd, data, offset, data.length - offset, null)
      if (!count) throw new Error('Unexpected end of file')
      offset += count
    }
    return data
  } finally {
    closeSync(fd)
  }
}

/** Read a completed, local build tree. Downloaded packages go directly to the byte verifier. */
export async function packageDirectory(root: string, path: string, policy: PackagePolicy) {
  const files = new Map<string, Buffer>()
  const guard = entryGuard()
  let remaining = maxArchiveBytes
  function visit(dir: string, prefix: string, depth: number) {
    if (depth > 2 || !lstatSync(dir).isDirectory()) throw new Error('Expected a package directory without links')
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      const name = prefix + entry.name
      if (entry.isDirectory()) {
        visit(path, name + '/', depth + 1)
      } else {
        const bytes = readRegularFile(path, remaining)
        guard(name, bytes.length)
        remaining -= bytes.length
        files.set(name, bytes)
      }
    }
  }
  // Strip trailing '/.' and separators before lstat, but never let lexical '..' change the tree.
  const build = resolve(root)
  if (realpathSync.native(root) !== realpathSync.native(build))
    throw new Error('Expected a package directory without links')
  visit(build, '', 0)
  const { bytes, ...packed } = await pack(files, policy)
  const output = dirname(path)
  mkdirSync(output, { recursive: true })
  const staging = mkdtempSync(join(output, '.pack-'))
  try {
    const temporary = join(staging, 'payload')
    writeFileSync(temporary, bytes, { flag: 'wx' })
    // Publish only complete bytes. Unlike rename, link fails if another packer won the same name.
    linkSync(temporary, path)
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
  return { path, ...packed }
}

export function describeArchive(
  { manifest: { pluginId, version }, integrity, inventory }: ReturnType<typeof withInventory>,
  name: string
) {
  return { pluginId, package: name, version, integrity, inventory }
}

export function verifyPackage(path: string, policy: PackagePolicy, integrity?: string) {
  const archive = withInventory(policy.inspect(readRegularFile(path, maxTarballBytes), integrity))
  assertCapabilityEngines(archive.manifest.extension)
  return describeArchive(archive, policy.metadata(archive.manifest).name)
}
