import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@application', () => ({
  application: {
    getPath: vi.fn(() => '/nonexistent')
  }
}))

vi.mock('@main/core/platform', () => ({
  isMac: false,
  isWin: false
}))

import { readKiroQuotaIdentity } from '../kiroQuotaIdentity'

const profileArn = 'arn:aws:codewhisperer:us-east-1:123456789012:profile/test-profile'
const futureExpiry = new Date(Date.now() + 60 * 60 * 1000).toISOString()

const tempDirs: string[] = []

function createTempDb(setup: (db: Database.Database) => void): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-quota-test-'))
  tempDirs.push(dir)
  const db = new Database(path.join(dir, 'data.sqlite3'))
  try {
    setup(db)
  } finally {
    db.close()
  }
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('readKiroQuotaIdentity', () => {
  it('returns identity when profile and a single unexpired token are valid', () => {
    const dir = createTempDb((db) => {
      db.exec(
        'CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT);'
      )
      db.prepare('INSERT INTO state (key, value) VALUES (?, ?)').run(
        'api.codewhisperer.profile',
        JSON.stringify({ arn: profileArn })
      )
      db.prepare('INSERT INTO auth_kv (key, value) VALUES (?, ?)').run(
        'kirocli:social:token',
        JSON.stringify({ access_token: 'valid-token', expires_at: futureExpiry, profile_arn: profileArn })
      )
    })

    expect(readKiroQuotaIdentity({ KIRO_DATA_DIR: dir })).toEqual({
      accessToken: 'valid-token',
      profileArn
    })
  })

  it('returns undefined when profile JSON is malformed', () => {
    const dir = createTempDb((db) => {
      db.exec(
        'CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT);'
      )
      db.prepare('INSERT INTO state (key, value) VALUES (?, ?)').run('api.codewhisperer.profile', '{not-json')
      db.prepare('INSERT INTO auth_kv (key, value) VALUES (?, ?)').run(
        'kirocli:social:token',
        JSON.stringify({ access_token: 'valid-token', expires_at: futureExpiry })
      )
    })

    expect(readKiroQuotaIdentity({ KIRO_DATA_DIR: dir })).toBeUndefined()
  })

  it('skips malformed token JSON and still reads a valid sibling token', () => {
    const dir = createTempDb((db) => {
      db.exec(
        'CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT);'
      )
      db.prepare('INSERT INTO state (key, value) VALUES (?, ?)').run(
        'api.codewhisperer.profile',
        JSON.stringify({ arn: profileArn })
      )
      db.prepare('INSERT INTO auth_kv (key, value) VALUES (?, ?)').run('kirocli:social:token', '{bad-json')
      db.prepare('INSERT INTO auth_kv (key, value) VALUES (?, ?)').run(
        'kirocli:odic:token',
        JSON.stringify({ access_token: 'sibling-token', expires_at: futureExpiry })
      )
    })

    expect(readKiroQuotaIdentity({ KIRO_DATA_DIR: dir })).toEqual({
      accessToken: 'sibling-token',
      profileArn
    })
  })

  it('returns undefined when required tables are missing from the SQLite database', () => {
    const dir = createTempDb((db) => {
      db.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY);')
    })

    expect(readKiroQuotaIdentity({ KIRO_DATA_DIR: dir })).toBeUndefined()
  })
})
