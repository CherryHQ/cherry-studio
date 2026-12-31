import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import { maxTarballBytes } from '../../src/main/features/plugins/package/official/archive'
import { packageDirectory, readRegularFile, verifyPackage } from './package'
import { releaseTarget } from './target'

const [id, output] = process.argv.slice(2)
if (!id || !output || process.argv.length !== 4) throw new Error('Expected <plugin-id> <output-directory>')
const target = releaseTarget(id)
const work = mkdtempSync(join(tmpdir(), 'plugin-release-'))

async function build() {
  // Without a local package.json, node --run would walk up and build the host.
  if (!existsSync(join(target.directory, 'package.json'))) throw new Error('Missing plugin package.json')
  const dir = mkdtempSync(join(work, 'build-'))
  execFileSync(process.execPath, ['--run', 'build'], {
    cwd: target.directory,
    env: { ...process.env, CHERRY_PLUGIN_OUT_DIR: dir },
    stdio: 'inherit'
  })
  const packed = await packageDirectory(dir, mkdtempSync(join(work, 'pack-')), 'official', target.directory)
  target.check(packed.inventory)
  return packed
}

async function reproduce() {
  const first = await build()
  const second = await build()
  const bytes = readRegularFile(first.path, maxTarballBytes)
  if (!bytes.equals(readRegularFile(second.path, maxTarballBytes))) throw new Error('Plugin archives differ')
  verifyPackage(second.path, first.integrity)
  mkdirSync(output)
  writeFileSync(join(output, basename(first.path)), bytes, { flag: 'wx' })
  console.log(first.integrity)
}

reproduce()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
  .finally(() => rmSync(work, { recursive: true, force: true }))
