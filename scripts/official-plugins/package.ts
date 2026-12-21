import {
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
import { join, resolve } from 'node:path'

import {
  inspectOfficialArchive,
  maxArchiveBytes,
  maxArchiveEntries,
  packOfficialArchive
} from '../../src/main/features/plugins/package/official/archive'

function readRegularFile(path: string, limit: number) {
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

/** Read a completed, local build tree. Downloaded packages go directly to the byte verifier. */
export function packageDirectory(root: string, output: string) {
  const files = new Map<string, Buffer>()
  let remaining = maxArchiveBytes
  function visit(dir: string, prefix: string, depth: number) {
    if (depth > 2 || !lstatSync(dir).isDirectory()) throw new Error('Expected a package directory without links')
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      const name = prefix + entry.name
      if (entry.isDirectory()) {
        visit(path, name + '/', depth + 1)
      } else {
        if (files.size >= maxArchiveEntries) throw new Error('Too many package files')
        const bytes = readRegularFile(path, remaining)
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
  const packed = packOfficialArchive(files)
  const inspected = inspectOfficialArchive(packed.bytes, { sha256: packed.sha256 })
  mkdirSync(output, { recursive: true })
  const path = join(output, inspected.fileName)
  const staging = mkdtempSync(join(output, '.pack-'))
  try {
    const temporary = join(staging, 'payload')
    writeFileSync(temporary, packed.bytes, { flag: 'wx' })
    // Publish only complete bytes. Unlike rename, link fails if another packer won the same name.
    linkSync(temporary, path)
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
  return { path, sha256: inspected.sha256, inventory: inspected.inventory }
}

export function verifyPackage(path: string, sha256?: string) {
  const result = inspectOfficialArchive(readRegularFile(path, maxArchiveBytes), { sha256 })
  return { fileName: result.fileName, sha256: result.sha256, inventory: result.inventory }
}
