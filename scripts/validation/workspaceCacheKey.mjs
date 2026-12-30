import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readlinkSync } from 'node:fs'

const files = execFileSync(
  'git',
  [
    'ls-files',
    '-z',
    '--deduplicate',
    '--',
    '.node-version',
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    ':(glob)tsconfig*.json',
    'patches',
    '.github/actions/setup-validation/action.yml',
    'scripts/validation/postinstall.mjs',
    'scripts/validation/workspaceCacheKey.mjs',
    ':(glob)packages/agent-runtime*/**',
    'packages/remote-protocol',
    'packages/gen-ui-protocol',
    'packages/ui',
    'packages/remote-transport',
    'packages/sandbox',
    'native/system-speech'
  ],
  { encoding: 'utf8' }
)
  .split('\0')
  .filter(Boolean)

const hash = createHash('sha256')
for (const file of files) {
  if (/(?:^|\/)(?:dist|node_modules)\//.test(file)) continue
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) continue
  const symlink = stat.isSymbolicLink()
  const content = symlink ? readlinkSync(file, { encoding: 'buffer' }) : readFileSync(file)
  hash.update(JSON.stringify([file, symlink, createHash('sha256').update(content).digest('hex')])).update('\n')
}
console.log(`key=validation-workspace-v3-${process.env.RUNNER_OS}-${process.env.RUNNER_ARCH}-${hash.digest('hex')}`)
