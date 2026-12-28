import { spawnSync } from 'node:child_process'

// pnpm appends `pnpm db:migrations:generate --custom --name x` to the end of the script string, so an
// `&&`-chain would hand those flags to the journal check instead of drizzle-kit. Forward them here.
const run = (command: string, args: string[]) => {
  const result = spawnSync(command, args, { stdio: 'inherit' })
  if (result.status !== 0) process.exit(result.status ?? 1)
}

run('tsx', ['scripts/db/check-migration-journal.ts'])
run('drizzle-kit', ['generate', '--config', './migrations/sqlite-drizzle.config.ts', ...process.argv.slice(2)])
run('tsx', ['scripts/db/check-migration-journal.ts'])
