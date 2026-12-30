#!/usr/bin/env node
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'

const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n')
const model = { id: 'fixture', provider: 'test', name: 'Fixture', contextWindow: 16000 }

const sessionArgIdx = process.argv.indexOf('--session')
let sessionFile = sessionArgIdx >= 0 ? process.argv[sessionArgIdx + 1] : null
let sessionId = 'pi-test'
let entries = []

function ensureSessionFile() {
  if (sessionFile && existsSync(sessionFile)) {
    const lines = readFileSync(sessionFile, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l))
    if (lines[0]?.type === 'session') {
      sessionId = lines[0].id
      entries = lines.slice(1)
    }
    return
  }
  const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(process.env.HOME || '/tmp', '.pi', 'agent')
  const safePath = `--${path
    .resolve(process.cwd())
    .replace(/^[/\\]/, '')
    .replace(/[/\\:]/g, '-')}--`
  const dir = path.join(agentDir, 'sessions', safePath)
  mkdirSync(dir, { recursive: true })
  sessionId = 'pi-test-' + randomUUID().slice(0, 8)
  const ts = new Date().toISOString()
  sessionFile = path.join(dir, `${ts.replace(/[:.]/g, '-')}_${sessionId}.jsonl`)
  writeFileSync(
    sessionFile,
    JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: ts, cwd: process.cwd() }) + '\n',
    'utf8'
  )
}

function appendEntry(entry) {
  ensureSessionFile()
  const parentId = entries.length > 0 ? entries[entries.length - 1].id : null
  const record = { ...entry, id: randomUUID().slice(0, 8), parentId, timestamp: new Date().toISOString() }
  entries.push(record)
  appendFileSync(sessionFile, JSON.stringify(record) + '\n', 'utf8')
  return record
}

ensureSessionFile()

for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line)
  if (request.type === 'extension_ui_response') {
    writeFileSync('ui-response.json', JSON.stringify(request))
    emit({ type: 'agent_settled' })
    continue
  }
  if (request.type === 'prompt' && request.message === 'request-error') {
    emit({
      type: 'response',
      id: request.id,
      command: request.type,
      success: false,
      error: 'Fixture RPC rejected prompt'
    })
    continue
  }
  if (request.type === 'get_session_stats' && process.env.PI_FIXTURE_STATS_LOG) {
    appendFileSync(process.env.PI_FIXTURE_STATS_LOG, 'read\n')
  }
  if (request.type === 'get_entries') {
    if (process.env.PI_FIXTURE_ENTRIES_LOG) {
      appendFileSync(process.env.PI_FIXTURE_ENTRIES_LOG, JSON.stringify({ since: request.since ?? null }) + '\n')
    }
    let sliced = entries
    if (request.since !== undefined) {
      const sinceIndex = entries.findIndex((entry) => entry.id === request.since)
      if (sinceIndex === -1) {
        emit({
          type: 'response',
          id: request.id,
          command: request.type,
          success: false,
          error: `Entry not found: ${request.since}`
        })
        continue
      }
      sliced = entries.slice(sinceIndex + 1)
    }
    emit({
      type: 'response',
      id: request.id,
      command: request.type,
      success: true,
      data: { entries: sliced, leafId: entries.length > 0 ? entries[entries.length - 1].id : null }
    })
    continue
  }
  const data =
    request.type === 'get_state'
      ? { sessionId, sessionFile, model, thinkingLevel: 'off' }
      : request.type === 'get_messages'
        ? { messages: entries.filter((e) => e.type === 'message').map((e) => e.message) }
        : request.type === 'get_available_models'
          ? { models: [model] }
          : request.type === 'get_available_thinking_levels'
            ? { levels: ['off'] }
            : request.type === 'get_session_stats'
              ? { contextUsage: { tokens: 7000, contextWindow: model.contextWindow } }
              : request.type === 'compact'
                ? { summary: '## Retained Pi workspace', tokensBefore: 8100 }
                : {}
  emit({ type: 'response', id: request.id, command: request.type, success: true, data })
  if (request.type === 'abort') emit({ type: 'agent_settled' })
  if (request.type === 'prompt') {
    const outcome = request.message
    if (outcome === 'auto-compact') {
      emit({ type: 'compaction_start', reason: 'threshold' })
      emit({ type: 'compaction_end', reason: 'threshold', result: { summary: '## Automatic Pi summary' } })
    }
    if (outcome === 'input' || outcome === 'editor') {
      emit({
        type: 'extension_ui_request',
        id: 'extension-dialog',
        method: outcome,
        title: 'Release notes',
        ...(outcome === 'input' ? { placeholder: 'Enter notes' } : { prefill: 'first\nsecond' })
      })
      continue
    }
    const end = (stopReason) =>
      emit({
        type: 'agent_end',
        messages: [
          {
            role: 'assistant',
            model: model.id,
            provider: model.provider,
            stopReason,
            ...(stopReason === 'stop'
              ? {
                  usage: { input: 3, output: 150, cacheRead: 0, cacheWrite: 5523, totalTokens: 5676, reasoning: 116 }
                }
              : request.type === 'get_session_stats'
                ? { contextUsage: { tokens: 7000, contextWindow: model.contextWindow } }
                : {}),
            errorMessage: 'Fixture provider rejected the model'
          }
        ]
      })
    if (outcome !== 'error' && outcome !== 'cancel') {
      appendEntry({ type: 'message', message: { role: 'user', content: outcome } })
      appendEntry({ type: 'message', message: { role: 'assistant', content: `Reply to: ${outcome}` } })
    }
    if (outcome === 'retry-success') end('error')
    if (outcome === 'multiple') end('stop')
    end(outcome === 'error' || outcome === 'cancel' ? 'error' : outcome === 'length' ? 'length' : 'stop')
    if (outcome === 'compacted') emit({ type: 'compaction_end' })
    if (outcome !== 'cancel') emit({ type: 'agent_settled' })
  }
}
