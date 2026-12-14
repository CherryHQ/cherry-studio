import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { openReadableFileSnapshot } from '@main/utils/file'

const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-incident-logs-'))
afterAll(() => fs.rmSync(logsDir, { recursive: true, force: true }))

const KEY = 'sk-proj-abcdefghijklmnopqrstuvwxyz123456'

const mocks = vi.hoisted(() => ({
  agentType: 'claude-code',
  readTranscriptEvidence: vi.fn(),
  sessionMessages: [] as unknown[],
  provider: { id: 'openai', isEnabled: true } as Record<string, unknown>
}))

vi.mock(import('@main/utils/file'), async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, openReadableFileSnapshot: vi.fn(actual.openReadableFileSnapshot) }
})

vi.mock('@application', async () => {
  const base = (await import('@test-mocks/main/application')).mockApplicationFactory()
  return { ...base, application: { ...base.application, getPath: () => logsDir } }
})
vi.mock('@data/services/TemporaryChatService', () => ({
  temporaryChatService: { hasTopic: () => false, listMessages: () => [] }
}))
vi.mock('@data/services/AgentSessionMessageService', () => ({
  agentSessionMessageService: {
    listSessionMessages: (sessionId: string, { messageId, limit }: { messageId: string; limit: number }) => {
      const items =
        sessionId === 'session-1'
          ? (mocks.sessionMessages as { id: string }[])
          : [{ id: 'other', role: 'user', data: {} }]
      const anchor = items.findIndex((item) => item.id === messageId)
      return { items: items.slice(Math.max(anchor, 0), Math.max(anchor, 0) + limit) }
    },
    getNativeSessionId: (sessionId: string, messageId?: string) => {
      const items =
        sessionId === 'session-1' ? (mocks.sessionMessages as { id: string; runtimeResumeToken?: string }[]) : []
      return (
        (messageId ? items.find((item) => item.id === messageId) : items.find((item) => item.runtimeResumeToken))
          ?.runtimeResumeToken ?? null
      )
    }
  }
}))
vi.mock('@main/ai/messages/readConversation', () => ({
  readConversation: ({ sessionId, messageId }: { sessionId: string; messageId: string }) => ({
    source: 'agent',
    sessionId,
    message: (mocks.sessionMessages as { id: string }[]).find((message) => message.id === messageId)
  })
}))
vi.mock('@data/services/AgentSessionService', () => ({
  agentSessionService: { getById: (id: string) => ({ id, agentId: 'agent-1', workspace: { type: 'system' } }) }
}))
vi.mock('@data/services/AgentService', () => ({
  agentService: { getAgent: (id: string) => ({ id, type: mocks.agentType }) }
}))
vi.mock('@main/ai/runtime/registry', () => ({
  runtimeDriverRegistry: {
    getAgentSessionDriver: (type: string) =>
      type === 'claude-code' ? { readTranscriptEvidence: mocks.readTranscriptEvidence } : { type }
  }
}))
vi.mock('@data/services/ProviderService', () => ({ providerService: { getByProviderId: () => mocks.provider } }))
vi.mock('@data/services/ModelService', () => ({ modelService: { getByKey: () => ({ id: 'openai::gpt-4o' }) } }))
vi.mock('@main/ai/provider/endpoint', () => ({
  resolveEffectiveEndpoint: (provider: { baseUrl: string }) => ({
    endpointType: 'openai-chat-completions',
    baseUrl: provider.baseUrl
  })
}))

import { incidentLogs, incidentMessages, incidentRequest, incidentTranscript } from '../doctorIncident'

const incident = { topicId: 'agent-session:session-1', messageId: 'msg-3' }

function message(id: string, role: string, text: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    role,
    status: 'success',
    createdAt: `2026-10-09T00:00:0${id.at(-1)}.000Z`,
    data: { parts: [{ type: 'text', text }] },
    ...extra
  }
}

beforeEach(() => {
  // Newest first, the order the session service returns.
  mocks.sessionMessages = [
    message('msg-4', 'user', 'after the failure'),
    message('msg-3', 'assistant', '', {
      status: 'error',
      runtimeResumeToken: 'native-3',
      modelId: 'openai::gpt-4o',
      data: {
        parts: [
          {
            type: 'data-error',
            data: {
              name: 'AI_APICallError',
              message: 'Unsupported parameter: reasoning_effort',
              statusCode: 400,
              url: 'https://old.example.com/v1/chat/completions',
              requestBodyValues: {
                model: 'gpt-4o',
                reasoning_effort: 'high',
                messages: [
                  { role: 'system', content: 'be brief' },
                  { role: 'user', content: `my secret plan ${KEY}` }
                ],
                tools: [{ type: 'function', function: { name: 'web_search' } }]
              }
            }
          }
        ]
      }
    }),
    message('msg-2', 'user', `question with ${KEY}`),
    message('msg-1', 'assistant', 'earlier answer')
  ]
  mocks.provider = { id: 'openai', isEnabled: true, baseUrl: 'https://new.example.com/v1' }
  mocks.agentType = 'claude-code'
  mocks.readTranscriptEvidence.mockReset()
})

describe('incidentMessages', () => {
  it('returns the failed message and what led up to it, oldest first, never what came after', () => {
    const { messages } = incidentMessages(incident, 1) as { messages: { id: string }[] }
    expect(messages.map((item) => item.id)).toEqual(['msg-2', 'msg-3'])
  })

  it('redacts credentials inside message text', () => {
    expect(JSON.stringify(incidentMessages(incident, 5))).not.toContain(KEY)
  })

  it('reports the incident as missing instead of returning unrelated newest messages once it was deleted', () => {
    expect(incidentMessages({ ...incident, messageId: 'deleted' }, 5)).toEqual({ messages: [], missing: true })
  })

  it('finds an incident buried under more than a page of newer messages', () => {
    const newer = Array.from({ length: 60 }, (_, i) => message(`later-${i}`, 'user', 'later turn'))
    mocks.sessionMessages = [...newer, ...mocks.sessionMessages]

    const { messages } = incidentMessages(incident, 1) as { messages: { id: string }[] }
    expect(messages.map((item) => item.id)).toEqual(['msg-2', 'msg-3'])
  })
})

describe('incidentRequest', () => {
  it('describes the request without any conversation text and flags a base URL changed since the error', () => {
    const result = incidentRequest(incident) as {
      requests: { configChangedSinceError: boolean; requestShape: Record<string, unknown> }[]
    }
    const [request] = result.requests
    expect(request.configChangedSinceError).toBe(true)
    expect(request.requestShape).toMatchObject({
      messages: { count: 2, roles: { system: 1, user: 1 } },
      tools: ['web_search'],
      params: { model: 'gpt-4o', reasoning_effort: 'high' }
    })
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain('my secret plan')
    expect(serialized).not.toContain('be brief')
    expect(serialized).not.toContain(KEY)
  })

  it('does not flag a config change when the error went to the current base URL', () => {
    mocks.provider = { id: 'openai', isEnabled: true, baseUrl: 'https://old.example.com/v1' }
    const [request] = (incidentRequest(incident) as { requests: { configChangedSinceError: boolean }[] }).requests
    expect(request.configChangedSinceError).toBe(false)
  })
})

describe('incidentLogs', () => {
  beforeEach(() => {
    vi.mocked(openReadableFileSnapshot).mockReset()
    for (const name of fs.readdirSync(logsDir)) fs.rmSync(path.join(logsDir, name))
  })

  function localDay(ms: number): string {
    const date = new Date(ms)
    const pad = (value: number) => String(value).padStart(2, '0')
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  }

  function writeLog(name: string, mtimeMs: number, ...entries: Record<string, unknown>[]): void {
    const file = path.join(logsDir, name)
    fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry) + '\n').join(''))
    fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000)
  }

  const incidentTime = Date.parse('2026-10-09T00:00:03.000Z')
  const prefix = `app.${localDay(incidentTime)}`

  it('marks zero matches incomplete when only another session is readable', async () => {
    writeLog(`${prefix}.1.log`, incidentTime, { sessionId: 'session-2' })
    writeLog(`${prefix}.log.1`, incidentTime, { sessionId: 'session-1' })
    const realOpen = vi.mocked(openReadableFileSnapshot).getMockImplementation()!
    vi.mocked(openReadableFileSnapshot).mockImplementation(async (target) => {
      if (target.endsWith('.log.1')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
      return realOpen(target)
    })

    await expect(incidentLogs(incident, 100)).resolves.toEqual({ count: 0, entries: [], incomplete: true })
  })

  it('returns incomplete results when all shards are unreadable', async () => {
    writeLog(`${prefix}.1.log`, incidentTime, { sessionId: 'session-1' })
    writeLog(`${prefix}.log.1`, incidentTime, { sessionId: 'session-1' })
    vi.mocked(openReadableFileSnapshot).mockRejectedValue(Object.assign(new Error('EACCES'), { code: 'EACCES' }))

    await expect(incidentLogs(incident, 100)).resolves.toEqual({ count: 0, entries: [], incomplete: true })
  })

  it('keeps matches before a mid-stream EIO and continues reading later shards', async () => {
    for (const file of [`${prefix}.log`, `${prefix}.log.1`, `${prefix}.1.log`]) {
      writeLog(file, incidentTime, { sessionId: 'session-1', message: file })
    }
    const realOpen = vi.mocked(openReadableFileSnapshot).getMockImplementation()!
    const closeSpy = vi.fn(async () => {})
    const readableFiles: string[] = []
    let openIndex = 0
    vi.mocked(openReadableFileSnapshot).mockImplementation(async (target) => {
      if (openIndex++ !== 1) {
        readableFiles.push(path.basename(target))
        return realOpen(target)
      }
      return {
        dev: 0n,
        ino: 0n,
        modifiedAt: 0,
        size: 0,
        close: closeSpy,
        createReadStream() {
          let sent = false
          return new Readable({
            read() {
              if (sent) {
                this.destroy(Object.assign(new Error('EIO'), { code: 'EIO' }))
                return
              }
              sent = true
              this.push(JSON.stringify({ sessionId: 'session-1', message: 'mid-before-eio' }) + '\n')
            }
          })
        }
      }
    })

    const result = (await incidentLogs(incident, 100)) as {
      count: number
      entries: { message: string }[]
      incomplete?: boolean
    }
    expect(result.entries.map((entry) => entry.message)).toEqual([readableFiles[0], 'mid-before-eio', readableFiles[1]])
    expect(result.count).toBe(3)
    expect(result.incomplete).toBe(true)
    expect(closeSpy).toHaveBeenCalledTimes(1)
  })

  it('rejects a log symlink pointing outside the logs directory', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-incident-outside-'))
    try {
      const outsideFile = path.join(outside, 'outside.log')
      fs.writeFileSync(outsideFile, JSON.stringify({ sessionId: 'session-1', message: 'outside-secret-marker' }) + '\n')
      fs.symlinkSync(outsideFile, path.join(logsDir, `${prefix}.log.1`))
      writeLog(`${prefix}.1.log`, incidentTime, { sessionId: 'session-1', message: 'inside-marker' })

      const result = await incidentLogs(incident, 100)
      expect(JSON.stringify(result)).not.toContain('outside-secret-marker')
      expect(result).toMatchObject({ count: 1, entries: [{ message: 'inside-marker' }], incomplete: true })
    } finally {
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it('reads every shard of the incident day even when newer days rotated more files', async () => {
    const failedAt = Date.parse('2026-10-09T00:00:03.000Z')
    const day = (offset: number) => localDay(failedAt + offset * 24 * 60 * 60 * 1000)
    const ours = { message: 'Gateway stream failed', sessionId: 'session-1', timestamp: '2026-10-09 00:00:03' }
    writeLog(`app-error.${day(0)}.log`, failedAt, ours)
    writeLog(`app.${day(0)}.log`, failedAt, { message: 'unrelated', sessionId: 'session-2' })
    for (const name of [`app.${day(2)}.log`, `app.${day(2)}.1.log`, `app-error.${day(2)}.log`, `app.${day(3)}.log`]) {
      writeLog(name, failedAt + 3 * 24 * 60 * 60 * 1000, { message: 'later turn', sessionId: 'session-1' })
    }

    const result = (await incidentLogs(incident, 100)) as { count: number; entries: Record<string, unknown>[] }

    expect(result.count).toBe(1)
    expect(result.entries[0]).toMatchObject({ file: `app-error.${day(0)}.log`, message: 'Gateway stream failed' })
  })

  it('reads the newest day once the incident message is gone', async () => {
    mocks.sessionMessages = []
    const now = Date.parse('2026-10-12T12:00:00.000Z')
    writeLog(`app.${localDay(now - 2 * 24 * 60 * 60 * 1000)}.log`, now, { message: 'older', sessionId: 'session-1' })
    writeLog(`app.${localDay(now)}.2.log`, now, { message: 'newest', sessionId: 'session-1' })

    const result = (await incidentLogs(incident, 100)) as { count: number; entries: Record<string, unknown>[] }

    expect(result.entries.map((entry) => entry.message)).toEqual(['newest'])
  })

  it('keeps only lines naming this conversation, including the API gateway hop, with keys redacted', async () => {
    // The logger writes keys alphabetically, so an id key like `agentSessionId` leads the line.
    const lines = [
      {
        level: 'debug',
        message: 'Dispatching stream request',
        timestamp: '2026-10-09 00:00:01',
        topicId: 'agent-session:session-1'
      },
      { level: 'debug', message: 'Getting session', sessionId: 'session-1', timestamp: '2026-10-09 00:00:02' },
      {
        agentSessionId: 'session-1',
        error: { message: `Authentication failed for ${KEY}`, statusCode: 401 },
        level: 'warn',
        message: 'Gateway stream failed',
        timestamp: '2026-10-09 00:00:03'
      },
      { message: 'unrelated', sessionId: 'session-2', timestamp: '2026-10-09 00:00:04' }
    ]
    fs.writeFileSync(
      path.join(logsDir, 'app.2026-10-09.log'),
      ['not json', ...lines.map((line) => JSON.stringify(line))].join('\n')
    )
    const result = (await incidentLogs(incident, 100)) as { count: number; entries: Record<string, unknown>[] }
    expect(result.count).toBe(3)
    expect(result.entries.at(-1)).toMatchObject({
      message: 'Gateway stream failed',
      level: 'warn',
      error: { statusCode: 401, message: expect.stringContaining('Authentication failed') }
    })
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain('unrelated')
    expect(serialized).not.toContain(KEY)
  })
})

describe('incidentTranscript', () => {
  it("reads the failed message's own runtime transcript, redacted", async () => {
    mocks.readTranscriptEvidence.mockImplementation(async (token: string) =>
      token === 'native-3'
        ? [{ kind: 'system', subtype: 'api_error', error: { message: `401 bad key ${KEY}` } }]
        : undefined
    )
    const result = (await incidentTranscript(incident, 60)) as { runtime: string; events: unknown[] }
    expect(result.runtime).toBe('claude-code')
    expect(result.events).toHaveLength(1)
    expect(JSON.stringify(result)).toContain('401 bad key')
    expect(JSON.stringify(result)).not.toContain(KEY)
  })

  it('says why no transcript is available instead of failing', async () => {
    mocks.agentType = 'dsh'
    expect(await incidentTranscript(incident, 60)).toEqual({ unavailable: expect.stringContaining('dsh') })
    expect(await incidentTranscript({ topicId: 'topic-1', messageId: 'm' }, 60)).toEqual({
      unavailable: expect.stringContaining('Agent sessions')
    })
  })
})
