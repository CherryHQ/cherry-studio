import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { create } from 'tar'

import { npmPackage, readOfficialArchive } from '@cherrystudio/agent-plugin-format/archive'

// Build independent tar fixtures so malformed input can reach the host without passing the release CLI.
export function npmFixture(files: ReadonlyMap<string, Uint8Array>, metadata?: unknown, extra: string[] = []) {
  const cwd = mkdtempSync(join(tmpdir(), 'official-npm-'))
  try {
    const { name, version } = JSON.parse(Buffer.from(files.get('plugin.json')!).toString())
    writeFileSync(
      join(cwd, 'package.json'),
      JSON.stringify(metadata ?? { name: npmPackage({ pluginId: name }), version })
    )
    for (const [path, bytes] of files) {
      const file = join(cwd, path)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, bytes)
    }
    const file = join(cwd, 'package.tgz')
    create({ cwd, file, sync: true, gzip: true, prefix: 'package', portable: true }, [
      'package.json',
      ...files.keys(),
      ...extra
    ])
    return readFileSync(file)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

export function packFixture(files: ReadonlyMap<string, Uint8Array>, metadata?: unknown) {
  const bytes = npmFixture(files, metadata)
  return { bytes, ...readOfficialArchive(bytes) }
}
