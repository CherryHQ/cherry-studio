import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import * as nativeHistory from '../../fork/nativeHistory'
import { probeClaudeFork } from '../claudeFork'

describe('Claude fork availability', () => {
  let directory = ''
  afterEach(async () => {
    vi.restoreAllMocks()
    if (directory) await rm(directory, { recursive: true, force: true })
  })
  async function history() {
    directory = await mkdtemp(path.join(tmpdir(), 'claude-probe-'))
    const project = path.join(directory, 'projects', 'project')
    await mkdir(project, { recursive: true })
    const sessionId = randomUUID()
    const checkpoint = {
      runtime: 'claude-code' as const,
      runtimeSessionId: sessionId,
      messageUuid: randomUUID(),
      configDir: directory
    }
    const earlier = { ...checkpoint, messageUuid: randomUUID() }
    const assistant = (uuid: string) => JSON.stringify({ type: 'assistant', uuid }) + '\n'
    return {
      file: path.join(project, `${sessionId}.jsonl`),
      first: assistant(earlier.messageUuid),
      last: assistant(checkpoint.messageUuid),
      candidate: { messageId: 'selected', checkpoint, checkpoints: [earlier, checkpoint], cwd: directory }
    }
  }

  it.each([
    ['LF', '', '\n'],
    ['CRLF', '', '\r\n'],
    ['whitespace', '', '\t  \n'],
    ['leading', '\n', ''],
    ['consecutive', '', '\n\n']
  ])('accepts %s blank lines like the fork reader', async (_, leading, gap) => {
    const { file, first, last, candidate } = await history()
    await writeFile(file, leading + first + gap + last)
    expect((await probeClaudeFork([candidate])).get(candidate.messageId)).toEqual({ enabled: true })
  })

  it('rejects replacements only before inherited checkpoints and checks missing ancestors first', async () => {
    const { file, first, last, candidate } = await history()
    const replacement = '{"type":"content-replacement","replacements":[]}\n'
    await writeFile(file, replacement + first + last)
    const result = await probeClaudeFork([
      candidate,
      { ...candidate, messageId: 'alone', checkpoints: [candidate.checkpoint] },
      {
        ...candidate,
        messageId: 'missing',
        checkpoints: [...candidate.checkpoints, { ...candidate.checkpoint, messageUuid: randomUUID() }]
      }
    ])
    expect(result.get('alone')).toEqual({ enabled: true })
    expect(result.get('missing')).toEqual({ enabled: false, reason: 'history_changed' })
    expect(result.get(candidate.messageId)).toEqual({ enabled: false, reason: 'unsupported_checkpoint' })
    await writeFile(file, first + replacement + last)
    expect((await probeClaudeFork([candidate])).get(candidate.messageId)).toEqual({ enabled: true })
  })

  it.each([50, 200])('reads a shared file twice for %i candidates and preserves it', async (count) => {
    directory = await mkdtemp(path.join(tmpdir(), 'claude-probe-'))
    const project = path.join(directory, 'projects', 'project')
    await mkdir(project, { recursive: true })
    const sessionId = randomUUID()
    const ids = Array.from({ length: count }, () => randomUUID())
    const file = path.join(project, `${sessionId}.jsonl`)
    const contents =
      ids.map((uuid) => JSON.stringify({ uuid, type: 'assistant', message: '中文' })).join('\r\n') + '\r\n'
    await writeFile(file, contents)
    const checkpoint = (messageUuid: string) => ({
      runtime: 'claude-code' as const,
      runtimeSessionId: sessionId,
      messageUuid,
      configDir: directory
    })
    const candidates = ids.map((id) => ({
      messageId: id,
      checkpoint: checkpoint(id),
      checkpoints: [checkpoint(id)],
      cwd: directory
    }))
    const reads = vi.spyOn(nativeHistory, 'readForkPrefix')
    const result = await probeClaudeFork(candidates)
    expect([...result.values()]).toEqual(ids.map(() => ({ enabled: true })))
    expect(reads).toHaveBeenCalledTimes(2)
    expect(await readFile(file, 'utf8')).toBe(contents)
    expect(await readdir(project)).toEqual([`${sessionId}.jsonl`])
  })
  it('isolates later malformed rows and distinguishes missing selected and ancestor', async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'claude-probe-'))
    const project = path.join(directory, 'projects', 'project')
    await mkdir(project, { recursive: true })
    const sessionId = randomUUID(),
      selected = randomUUID(),
      missing = randomUUID()
    const checkpoint = (messageUuid: string) => ({
      runtime: 'claude-code' as const,
      runtimeSessionId: sessionId,
      messageUuid,
      configDir: directory
    })
    await writeFile(
      path.join(project, `${sessionId}.jsonl`),
      JSON.stringify({ uuid: selected, type: 'assistant' }) + '\n{bad\n'
    )
    const result = await probeClaudeFork([
      { messageId: 'early', checkpoint: checkpoint(selected), checkpoints: [checkpoint(selected)], cwd: directory },
      { messageId: 'ancestor', checkpoint: checkpoint(selected), checkpoints: [checkpoint(missing)], cwd: directory },
      { messageId: 'late', checkpoint: checkpoint(missing), checkpoints: [], cwd: directory }
    ])
    expect(result.get('early')).toEqual({ enabled: true })
    expect(result.get('ancestor')).toEqual({ enabled: false, reason: 'history_changed' })
    expect(result.get('late')).toEqual({ enabled: false, reason: 'history_corrupt' })
  })
  it('allows appended history but rejects a changed prefix', async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'claude-probe-'))
    const project = path.join(directory, 'projects', 'project')
    await mkdir(project, { recursive: true })
    const session = randomUUID(),
      id = randomUUID()
    const file = path.join(project, `${session}.jsonl`)
    const original = JSON.stringify({ uuid: id, type: 'assistant', text: '中文' }) + '\n'
    await writeFile(file, original)
    const checkpoint = {
      runtime: 'claude-code' as const,
      runtimeSessionId: session,
      messageUuid: id,
      configDir: directory
    }
    const candidate = { messageId: id, checkpoint, checkpoints: [checkpoint], cwd: directory }
    const read = nativeHistory.readForkPrefix
    let calls = 0
    const spy = vi.spyOn(nativeHistory, 'readForkPrefix').mockImplementation(async (name, length) => {
      if (++calls === 2) await writeFile(file, original + '{"extra":true}\n')
      return read(name, length)
    })
    expect((await probeClaudeFork([candidate])).get(id)).toEqual({ enabled: true })
    spy.mockRestore()
    await writeFile(file, original)
    calls = 0
    vi.spyOn(nativeHistory, 'readForkPrefix').mockImplementation(async (name, length) => {
      if (++calls === 2) await writeFile(file, original.replace('中文', '汉字'))
      return read(name, length)
    })
    expect((await probeClaudeFork([candidate])).get(id)).toEqual({ enabled: false, reason: 'history_changed' })
  })

  it('rejects duplicate non-sidechain UUIDs before or at the selected boundary', async () => {
    const { file, candidate } = await history()
    const dupUser = randomUUID()
    const selectedUuid = candidate.checkpoint.messageUuid
    const line = (entry: Record<string, unknown>) => JSON.stringify(entry) + '\n'

    await writeFile(
      file,
      line({ type: 'user', uuid: dupUser }) +
        line({ type: 'user', uuid: dupUser }) +
        line({ type: 'assistant', uuid: selectedUuid })
    )
    expect(
      (await probeClaudeFork([{ ...candidate, checkpoints: [candidate.checkpoint] }])).get(candidate.messageId)
    ).toEqual({ enabled: false, reason: 'history_corrupt' })

    await writeFile(file, line({ type: 'user', uuid: selectedUuid }) + line({ type: 'assistant', uuid: selectedUuid }))
    expect(
      (await probeClaudeFork([{ ...candidate, checkpoints: [candidate.checkpoint] }])).get(candidate.messageId)
    ).toEqual({ enabled: false, reason: 'history_corrupt' })
  })

  it('isolates duplicate non-sidechain UUIDs to candidates at or after the duplicate', async () => {
    const { file, candidate } = await history()
    const earlyUuid = candidate.checkpoints[0].messageUuid
    const lateUuid = candidate.checkpoint.messageUuid
    const dupUser = randomUUID()
    const earlyCp = candidate.checkpoints[0]
    const lateCp = candidate.checkpoint
    const line = (entry: Record<string, unknown>) => JSON.stringify(entry) + '\n'

    await writeFile(
      file,
      line({ type: 'assistant', uuid: earlyUuid }) +
        line({ type: 'user', uuid: dupUser }) +
        line({ type: 'user', uuid: dupUser }) +
        line({ type: 'assistant', uuid: lateUuid })
    )
    const userDupResult = await probeClaudeFork([
      { ...candidate, messageId: 'early', checkpoint: earlyCp, checkpoints: [earlyCp] },
      { ...candidate, messageId: 'late', checkpoint: lateCp, checkpoints: [earlyCp, lateCp] }
    ])
    expect(userDupResult.get('early')).toEqual({ enabled: true })
    expect(userDupResult.get('late')).toEqual({ enabled: false, reason: 'history_corrupt' })

    await writeFile(
      file,
      line({ type: 'assistant', uuid: earlyUuid }) +
        line({ type: 'assistant', uuid: earlyUuid }) +
        line({ type: 'assistant', uuid: lateUuid })
    )
    const assistantDupResult = await probeClaudeFork([
      { ...candidate, messageId: 'early', checkpoint: earlyCp, checkpoints: [earlyCp] },
      { ...candidate, messageId: 'late', checkpoint: lateCp, checkpoints: [earlyCp, lateCp] }
    ])
    expect(assistantDupResult.get('early')).toEqual({ enabled: true })
    expect(assistantDupResult.get('late')).toEqual({ enabled: false, reason: 'history_corrupt' })
  })

  it('ignores sidechain UUID collisions with the main chain', async () => {
    const { file, candidate } = await history()
    const sharedUuid = candidate.checkpoint.messageUuid
    const line = (entry: Record<string, unknown>) => JSON.stringify(entry) + '\n'
    await writeFile(
      file,
      line({ type: 'user', uuid: sharedUuid, isSidechain: true }) +
        line({ type: 'assistant', uuid: sharedUuid, isSidechain: false })
    )
    expect(
      (await probeClaudeFork([{ ...candidate, checkpoints: [candidate.checkpoint] }])).get(candidate.messageId)
    ).toEqual({ enabled: true })
  })

  it('keeps missing ancestors before duplicate UUIDs and duplicate UUIDs before content replacements', async () => {
    const { file, candidate } = await history()
    const earlyCp = candidate.checkpoints[0]
    const lateCp = candidate.checkpoint
    const dupUser = randomUUID()
    const missingCp = { ...lateCp, messageUuid: randomUUID() }
    const line = (entry: Record<string, unknown>) => JSON.stringify(entry) + '\n'

    await writeFile(
      file,
      line({ type: 'content-replacement', replacements: [] }) +
        line({ type: 'user', uuid: dupUser }) +
        line({ type: 'user', uuid: dupUser }) +
        line({ type: 'assistant', uuid: earlyCp.messageUuid }) +
        line({ type: 'assistant', uuid: lateCp.messageUuid })
    )
    const result = await probeClaudeFork([
      { ...candidate, messageId: 'missing-ancestor', checkpoints: [...candidate.checkpoints, missingCp] },
      { ...candidate, messageId: 'dup-and-replacement', checkpoints: [earlyCp, lateCp] }
    ])
    expect(result.get('missing-ancestor')).toEqual({ enabled: false, reason: 'history_changed' })
    expect(result.get('dup-and-replacement')).toEqual({ enabled: false, reason: 'history_corrupt' })
  })
})
