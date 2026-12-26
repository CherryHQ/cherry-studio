import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))

const fakeDrizzleKit = (exitCode: number) => {
  const dir = mkdtempSync(join(tmpdir(), 'generate-migrations-'))
  const log = join(dir, 'argv.log')
  writeFileSync(join(dir, 'drizzle-kit'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\nexit ${exitCode}\n`)
  chmodSync(join(dir, 'drizzle-kit'), 0o755)
  return { dir, log }
}

// oxlint-disable-next-line native-platform/explicit-tags -- The fake drizzle-kit on PATH is a POSIX shell script.
describe.skipIf(process.platform === 'win32')('scripts/db/generate-migrations.ts', () => {
  test('forwards the generate flags to drizzle-kit instead of the journal check', () => {
    const { log } = fakeDrizzleKit(0)
    const result = spawnSync('tsx', ['scripts/db/generate-migrations.ts', '--custom', '--name', 'backfill'], {
      cwd: ROOT,
      env: { ...process.env, PATH: `${join(log, '..')}${process.env.PATH ? `:${process.env.PATH}` : ''}` },
      encoding: 'utf8'
    })
    expect(result.status).toBe(0)
    expect(result.stderr).not.toContain('migration journal:')
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual([
      'generate',
      '--config',
      './migrations/sqlite-drizzle.config.ts',
      '--custom',
      '--name',
      'backfill'
    ])
  })

  test('fails with the drizzle-kit exit code when generation fails', () => {
    const { log } = fakeDrizzleKit(3)
    const result = spawnSync('tsx', ['scripts/db/generate-migrations.ts'], {
      cwd: ROOT,
      env: { ...process.env, PATH: `${join(log, '..')}:${process.env.PATH}` },
      encoding: 'utf8'
    })
    expect(result.status).toBe(3)
  })
})
