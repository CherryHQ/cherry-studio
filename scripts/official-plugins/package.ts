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
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import packTarball from 'libnpmpack'

import {
  readOfficialArchive,
  maxArchiveBytes,
  entryGuard,
  maxTarballBytes,
  npmPackage,
  validateFiles
} from '../../src/main/features/plugins/package/official/archive'

export function npmMetadata(target: { pluginId: string; version: string }, sourceSha?: string) {
  return {
    name: npmPackage(target),
    version: target.version,
    repository: { type: 'git', url: 'git+https://github.com/CherryHQ/cherry-studio.git' },
    cherrySource: sourceSha
  }
}

export function inspectReleaseArchive(bytes: Uint8Array, integrity?: string) {
  const archive = readOfficialArchive(bytes, { integrity })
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

async function pack(files: Map<string, Buffer>, sourceSha?: string) {
  const manifest = validateFiles(files)
  const cwd = mkdtempSync(join(tmpdir(), 'cherry-npm-'))
  try {
    writePackFile(join(cwd, 'package.json'), JSON.stringify(npmMetadata(manifest, sourceSha)))
    for (const [path, data] of files) {
      const dest = join(cwd, path)
      mkdirSync(dirname(dest), { recursive: true })
      writePackFile(dest, data)
    }
    const bytes: Buffer & { integrity: string } = await packTarball(resolve(cwd), {
      ignoreScripts: true,
      dryRun: true,
      offline: true
    })
    const archive = inspectReleaseArchive(bytes, bytes.integrity)
    if (
      files.size !== archive.inventory.length ||
      archive.inventory.some(({ path }) => !files.get(path)?.equals(archive.files[path]))
    )
      throw new Error('Packaging changed the plugin files')
    return { bytes, integrity: archive.integrity, inventory: archive.inventory }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

export function readRegularFile(path: string, limit: number) {
  const file = lstatSync(path)
  if (!file.isFile() || file.size > limit) throw new Error('Expected a regular file within package limits')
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

function resolveOutputDirectory(path: string): string {
  try {
    // On macOS realpath can collapse 'file/..' even though the path is not traversable.
    if (!statSync(path).isDirectory()) throw new Error('Expected an output directory')
    return realpathSync.native(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const parent = dirname(path)
    if (parent === path) throw error
    const candidate = join(resolveOutputDirectory(parent), basename(path))
    // A missing prefix can hide a file or dangling link that a later '..' would erase.
    const entry = lstatSync(candidate, { throwIfNoEntry: false })
    if (entry && !entry.isDirectory()) throw error
    return candidate
  }
}

/** Read a completed, local build tree. Downloaded packages go directly to the byte verifier. */
export async function packageDirectory(root: string, output: string) {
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
  const outputDirectory = resolveOutputDirectory(output)
  if (outputDirectory !== resolveOutputDirectory(resolve(output)))
    throw new Error('Expected an output directory without ambiguous links')
  const outputPath = relative(realpathSync.native(build), outputDirectory)
  if (outputPath === '' || (outputPath !== '..' && !outputPath.startsWith('..' + sep) && !isAbsolute(outputPath)))
    throw new Error('Output directory must be outside the build directory')
  visit(build, '', 0)
  const packed = await pack(files, process.env.GITHUB_SHA)
  mkdirSync(outputDirectory, { recursive: true })
  const path = join(output, 'package.tgz')
  const staging = mkdtempSync(join(outputDirectory, '.pack-'))
  try {
    const temporary = join(staging, 'payload')
    writeFileSync(temporary, packed.bytes, { flag: 'wx' })
    // Publish only complete bytes. Unlike rename, link fails if another packer won the same name.
    linkSync(temporary, join(outputDirectory, 'package.tgz'))
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
  return { path, integrity: packed.integrity, inventory: packed.inventory }
}

export function verifyPackage(path: string, integrity?: string) {
  const result = inspectReleaseArchive(readRegularFile(path, maxTarballBytes), integrity)
  return { integrity: result.integrity, inventory: result.inventory }
}
