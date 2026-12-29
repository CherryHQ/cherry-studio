import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// Drizzle applies a journal entry only when its `when` exceeds every `created_at` recorded in
// __drizzle_migrations, so an entry stamped before its predecessor never runs on an upgraded database.
const JOURNAL_PATH = join(__dirname, '../../migrations/sqlite-drizzle/meta/_journal.json')
const FUTURE_TOLERANCE_MS = 24 * 60 * 60 * 1000

type JournalEntry = { idx: number; when: number; tag: string }

export function checkJournal(entries: readonly JournalEntry[], now?: number): string[] {
  const errors: string[] = []
  const iso = (when: number) => new Date(when).toISOString()

  for (const [i, entry] of entries.entries()) {
    if (!Number.isSafeInteger(entry.idx) || !Number.isSafeInteger(entry.when)) {
      errors.push(`entries[${i}] (${entry.tag}) needs an integer idx and when; got ${entry.idx} and ${entry.when}`)
      continue
    }
    if (entry.idx !== i) errors.push(`entries[${i}] has idx ${entry.idx}; expected ${i}`)
    const previous = entries[i - 1]
    if (previous && entry.when <= previous.when) {
      errors.push(
        `${entry.tag} is stamped ${iso(entry.when)}, not after ${previous.tag} (${iso(previous.when)}); ` +
          `drizzle would skip it on every database that already applied ${previous.tag}. ` +
          'Regenerate it: delete its .sql, its snapshot and its meta/_journal.json entry, then re-run pnpm db:migrations:generate'
      )
    }
  }

  const last = entries.at(-1)
  // Only CI passes `now`: the machine that stamped a future entry is the one whose clock cannot be trusted.
  if (now !== undefined && last && last.when > now + FUTURE_TOLERANCE_MS) {
    errors.push(
      `${last.tag} is stamped ${iso(last.when)}, more than ${FUTURE_TOLERANCE_MS / 3_600_000}h ahead of now (${iso(now)}); ` +
        'every later migration generated on a correct clock would be skipped until then. ' +
        'Regenerate it on a machine with a correct clock'
    )
  }

  return errors
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { entries } = JSON.parse(readFileSync(JOURNAL_PATH, 'utf8')) as { entries: JournalEntry[] }
  const errors = checkJournal(entries, process.argv.includes('--future') ? Date.now() : undefined)
  for (const error of errors) console.error(`migration journal: ${error}`)
  process.exitCode = errors.length > 0 ? 1 : 0
}
