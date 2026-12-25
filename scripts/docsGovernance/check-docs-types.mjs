/** Run TypeScript 7.1 compile-time documentation verification via `tsconfig.docs.json`. */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { nativeTypeScriptCli } from '../typescript-native.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const MAPPER_SRC_DIR = join(ROOT, 'packages/docs-content-mapper/src')
const MAPPER_DIST_CLI = join(ROOT, 'packages/docs-content-mapper/dist/cli.mjs')

function newestMtimeMs(dir) {
  let newest = 0
  if (!existsSync(dir)) return newest
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      newest = Math.max(newest, newestMtimeMs(full))
    } else if (entry.isFile()) {
      newest = Math.max(newest, statSync(full).mtimeMs)
    }
  }
  return newest
}

function needsMapperBuild() {
  if (!existsSync(MAPPER_DIST_CLI)) return true
  return newestMtimeMs(MAPPER_SRC_DIR) > statSync(MAPPER_DIST_CLI).mtimeMs
}

function runPnpm(args, options) {
  const executable = process.env.npm_execpath
  if (executable) {
    const isScript = /\.[cm]?js$/u.test(executable)
    return spawnSync(isScript ? process.execPath : executable, isScript ? [executable, ...args] : args, options)
  }
  const command = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
  return spawnSync(command, args, options)
}

export function ensureMapperBuilt(stdio = 'inherit') {
  if (!needsMapperBuild()) return 0
  const build = runPnpm(['--filter', '@cherrystudio/docs-content-mapper', 'build'], {
    cwd: ROOT,
    stdio
  })
  if (build.error) throw build.error
  return build.status ?? 1
}

export function runDocsTypecheck(configPath = join(ROOT, 'tsconfig.docs.json'), cwd = ROOT) {
  const buildStatus = ensureMapperBuilt('inherit')
  if (buildStatus !== 0) return buildStatus

  const result = spawnSync(process.execPath, [nativeTypeScriptCli, '--noEmit', '--runExternalCode', '-p', configPath], {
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
