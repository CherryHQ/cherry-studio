import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, describe, expect, it } from 'vitest'

import { writeArchive } from '../src/backup/archive'
import { restoreBackup } from '../src/rollback/restore'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function createDatabase(path: string, body: string): void {
  const db = new DatabaseSync(path)
  db.exec(`
    CREATE TABLE message (id TEXT PRIMARY KEY NOT NULL, body TEXT, fts_rowid INTEGER);
    CREATE UNIQUE INDEX message_fts_rowid_uniq ON message (fts_rowid);
    CREATE TRIGGER message_ai AFTER INSERT ON message
    BEGIN
      UPDATE message
      SET fts_rowid = (SELECT COALESCE(MAX(fts_rowid), 0) + 1 FROM message)
      WHERE id = NEW.id;
    END;
  `)
  db.prepare('INSERT INTO message (id, body) VALUES (?, ?)').run('1', body)
  db.close()
}

describe('restoreBackup', () => {
  it('replaces the live database with the backup and quarantines the previous file', async () => {
    const root = mkdtempSync(join(tmpdir(), 'doctor-restore-'))
    roots.push(root)
    const workDir = join(root, 'work')
    const userData = join(root, 'user-data')
    const backupDir = join(root, 'backup')
    mkdirSync(workDir, { recursive: true })
    mkdirSync(userData, { recursive: true })
    mkdirSync(backupDir, { recursive: true })

    const backupDb = join(backupDir, 'backup.sqlite')
    const liveDb = join(userData, 'cherrystudio.sqlite')
    createDatabase(backupDb, 'backup')
    createDatabase(liveDb, 'live')

    const archivePath = join(root, 'backup.tar.gz')
    await writeArchive([{ name: 'db/cherrystudio.sqlite', filePath: backupDb }], archivePath)

    const result = await restoreBackup({
      archivePath,
      userData,
      dbPath: liveDb,
      bootConfigPath: join(userData, 'boot-config.json'),
      workDir
    })

    expect(result.mode).toBe('restored')
    expect(readFileSync(liveDb).equals(readFileSync(backupDb))).toBe(true)

    const quarantined = readdirSync(workDir).filter((name) => name.startsWith('quarantine-'))
    expect(quarantined).toHaveLength(1)
    const quarantineDb = join(workDir, quarantined[0], 'cherrystudio.sqlite')
    expect(existsSync(quarantineDb)).toBe(true)
    const db = new DatabaseSync(quarantineDb, { readOnly: true })
    try {
      const row = db.prepare('SELECT body FROM message WHERE id = ?').get('1') as { body: string }
      expect(row.body).toBe('live')
    } finally {
      db.close()
    }
  })
})
