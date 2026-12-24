/**
 * Per-runtime reclamation of orphaned session state, driven by the resume-token
 * keep-set the agent orphan sweep reads from the database.
 *
 * Each layout below is taken from the runtime that owns it, not guessed:
 *  - claude — the Agent SDK's `deleteSession` removes `{id}.jsonl` plus the
 *             `{id}/` subagent-transcript directory from the projects dir
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest'

import { application } from '@application'

import { registerRuntimeDrivers } from '../registerDrivers'
import { runtimeDriverRegistry } from '../registry'

const NOW = 1_800_000_000_000
const FRESHNESS_GATE_MS = 5 * 60 * 1000
const OPTIONS = { freshnessGateMs: FRESHNESS_GATE_MS, now: NOW }
/** Older than the freshness gate, so the sweep is allowed to act. */
const STALE_SECONDS = (NOW - 60 * 60 * 1000) / 1000

let root: string

function seedFile(relativePath: string, mtimeSeconds = STALE_SECONDS): string {
  const target = path.join(root, relativePath)
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(target, 'x')
  utimesSync(target, mtimeSeconds, mtimeSeconds)
  return target
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'cs-runtime-reclaim-'))
  ;(application.getPath as Mock).mockImplementation((key: string) => path.join(root, key))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  vi.mocked(application.getPath as Mock).mockReset()
})

const GONE_ID = '11111111-1111-4111-8111-111111111111'
const LIVE_ID = '22222222-2222-4222-8222-222222222222'
const PERSONAL_ID = '33333333-3333-4333-8333-333333333333'
const PURGED_ID = '44444444-4444-4444-8444-444444444444'
const OTHER_ID = '55555555-5555-4555-8555-555555555555'

describe('claude-code reclaimOrphanSessions', () => {
  const projects = 'feature.agents.claude.projects'

  function claudeDriver() {
    runtimeDriverRegistry.clearForTest()
    registerRuntimeDrivers()
    const driver = runtimeDriverRegistry.getAgentSessionDriver('claude-code')
    if (!driver?.reclaimOrphanSessions) throw new Error('claude-code driver missing reclaimOrphanSessions')
    return driver
  }

  afterEach(() => runtimeDriverRegistry.clearForTest())

  it('removes an unclaimed UUID transcript with its subagent directory, keeping claimed ones', async () => {
    const orphan = seedFile(`${projects}/-tmp-work/${GONE_ID}.jsonl`)
    const orphanSubagents = seedFile(`${projects}/-tmp-work/${GONE_ID}/agent-1.jsonl`)
    const claimed = seedFile(`${projects}/-tmp-work/${LIVE_ID}.jsonl`)

    const { removed } = await claudeDriver().reclaimOrphanSessions!(new Set([LIVE_ID]), OPTIONS)

    expect(removed).toEqual([orphan, path.join(root, projects, '-tmp-work', GONE_ID)])
    expect(existsSync(orphanSubagents)).toBe(false)
    expect(existsSync(claimed)).toBe(true)
  })

  it('never treats non-UUID directories or files such as memory/ as resume tokens', async () => {
    const memoryFile = seedFile(`${projects}/-tmp-work/memory/MEMORY.md`)
    const sessionEnvFile = seedFile(`${projects}/-tmp-work/session-env/state.json`)
    const nonUuidJsonl = seedFile(`${projects}/-tmp-work/sessions-index.jsonl`)
    const orphan = seedFile(`${projects}/-tmp-work/${GONE_ID}.jsonl`)

    const { removed } = await claudeDriver().reclaimOrphanSessions!(new Set(), OPTIONS)

    expect(removed).toEqual([orphan])
    expect(existsSync(orphan)).toBe(false)
    expect(existsSync(memoryFile)).toBe(true)
    expect(existsSync(sessionEnvFile)).toBe(true)
    expect(existsSync(nonUuidJsonl)).toBe(true)
  })

  it("never leaves Cherry's own projects dir", async () => {
    // The Claude-login provider writes into the user's real ~/.claude by design
    // (settingsBuilder deletes CLAUDE_CONFIG_DIR for it), so that corpus is shared
    // with the user's terminal sessions and must stay untouched.
    const userHome = seedFile(`sys.home/.claude/projects/-tmp-work/${PERSONAL_ID}.jsonl`)
    seedFile(`${projects}/-tmp-work/${GONE_ID}.jsonl`)

    await claudeDriver().reclaimOrphanSessions!(new Set(), OPTIONS)

    expect(existsSync(userHome)).toBe(true)
  })

  it('preserves untracked UUID transcripts inside a surviving system-workspace project dir, and reclaims them once purged', async () => {
    const survivingSessionId = 'eacfd105-924e-4bec-940a-8f471027f98d'
    const purgedSessionId = '77777777-7777-4777-8777-777777777777'
    const liveProjectSlug = `-Users-alice-Data-Agents-system-2026-10-11-${survivingSessionId}`
    const purgedProjectSlug = `-Users-alice-Data-Agents-system-2026-10-11-${purgedSessionId}`
    const liveTranscript = seedFile(`${projects}/${liveProjectSlug}/${GONE_ID}.jsonl`)
    const purgedTranscript = seedFile(`${projects}/${purgedProjectSlug}/${OTHER_ID}.jsonl`)
    const purgedProjectDir = path.join(root, projects, purgedProjectSlug)

    const { removed } = await claudeDriver().reclaimOrphanSessions!(new Set(), {
      ...OPTIONS,
      survivingSessionIds: new Set([survivingSessionId])
    })

    expect(existsSync(liveTranscript)).toBe(true)
    expect(existsSync(purgedTranscript)).toBe(false)
    expect(existsSync(purgedProjectDir)).toBe(false)
    expect(removed).toEqual([purgedTranscript, purgedProjectDir])
  })

  it('no-ops when the runtime was never used', async () => {
    await expect(claudeDriver().reclaimOrphanSessions!(new Set(), OPTIONS)).resolves.toEqual({ removed: [] })
  })
})

describe('claude-code reclaimPurgedSessions', () => {
  const projects = 'feature.agents.claude.projects'

  function claudeDriver() {
    runtimeDriverRegistry.clearForTest()
    registerRuntimeDrivers()
    const driver = runtimeDriverRegistry.getAgentSessionDriver('claude-code')
    if (!driver?.reclaimPurgedSessions) throw new Error('claude-code driver missing reclaimPurgedSessions')
    return driver
  }

  afterEach(() => runtimeDriverRegistry.clearForTest())

  it('immediately removes only the named fresh UUID transcript and directory while another token keeps the project', async () => {
    const projectDir = path.join(root, projects, '-tmp-work')
    const purged = seedFile(`${projects}/-tmp-work/${PURGED_ID}.jsonl`, NOW / 1000)
    const subagent = seedFile(`${projects}/-tmp-work/${PURGED_ID}/agent-1.jsonl`, NOW / 1000)
    const other = seedFile(`${projects}/-tmp-work/${OTHER_ID}.jsonl`, NOW / 1000)
    const memoryFile = seedFile(`${projects}/-tmp-work/memory/MEMORY.md`, NOW / 1000)

    await claudeDriver().reclaimPurgedSessions!(new Set([PURGED_ID, 'memory']))

    expect(existsSync(purged)).toBe(false)
    expect(existsSync(subagent)).toBe(false)
    expect(existsSync(other)).toBe(true)
    expect(existsSync(memoryFile)).toBe(true)
    expect(existsSync(projectDir)).toBe(true)
  })

  it('removes the project directory when its last token is reclaimed', async () => {
    const projectDir = path.join(root, projects, '-tmp-work')
    seedFile(`${projects}/-tmp-work/${PURGED_ID}.jsonl`)
    seedFile(`${projects}/-tmp-work/${PURGED_ID}/agent-1.jsonl`)

    await claudeDriver().reclaimPurgedSessions!(new Set([PURGED_ID]))

    expect(existsSync(projectDir)).toBe(false)
  })

  it('no-ops for an empty token set or a missing root', async () => {
    const untouched = seedFile(`${projects}/-tmp-work/${OTHER_ID}.jsonl`)
    await claudeDriver().reclaimPurgedSessions!(new Set())
    expect(existsSync(untouched)).toBe(true)
    rmSync(path.join(root, projects), { recursive: true })
    await expect(claudeDriver().reclaimPurgedSessions!(new Set([PURGED_ID]))).resolves.toEqual({ removed: [] })
  })
})
