import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'

export async function unpackRuntime(
  input: { runtimePath: string; runtimeHash: string },
  root: string,
  signal: AbortSignal
) {
  const archive = join(root, 'runtime.tgz')
  const hash = createHash('sha256')
  const source = createReadStream(input.runtimePath)
  source.on('data', (chunk) => hash.update(chunk))
  await pipeline(source, createWriteStream(archive, { flags: 'wx' }), { signal })
  if (hash.digest('hex') !== input.runtimeHash) throw new Error('Engine archive digest mismatch')
  const { extract } = await import('tar')
  // Only the verified private copy is extracted. The package contains regular files and directories.
  await extract({
    cwd: root,
    file: archive,
    strict: true,
    filter: (name, entry) =>
      'type' in entry &&
      (entry.type === 'File' || entry.type === 'Directory') &&
      name.startsWith('package/') &&
      !name.split('/').includes('..')
  })
  await rm(archive)
}
