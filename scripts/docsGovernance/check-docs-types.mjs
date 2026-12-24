/** Run TypeScript 7.1 compile-time documentation verification via `tsconfig.docs.json`. */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { nativeTypeScriptCli } from '../typescript-native.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const MAPPER_DIST_CLI = join(ROOT, 'packages/docs-content-mapper/dist/cli.mjs')

export function runDocsTypecheck(configPath = join(ROOT, 'tsconfig.docs.json'), cwd = ROOT) {
  if (!existsSync(MAPPER_DIST_CLI)) {
    const build = spawnSync('pnpm', ['--filter', '@cherrystudio/docs-content-mapper', 'build'], {
      cwd: ROOT,
      stdio: 'inherit'
    })
    if (build.error) throw build.error
    if (build.status !== 0) return build.status ?? 1
  }

  const result = spawnSync(nativeTypeScriptCli, ['--noEmit', '--runExternalCode', '-p', configPath], {
    cwd,
    stdio: 'inherit'
  })
  if (result.error) throw result.error
  return result.status ?? 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const customProjectIdx = process.argv.indexOf('-p')
  const configPath =
    customProjectIdx >= 0 && process.argv[customProjectIdx + 1]
      ? resolve(process.argv[customProjectIdx + 1])
      : join(ROOT, 'tsconfig.docs.json')
  process.exitCode = runDocsTypecheck(configPath)
}
