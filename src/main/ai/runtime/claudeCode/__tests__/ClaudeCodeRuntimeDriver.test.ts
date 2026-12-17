import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Worker } from 'node:worker_threads'

import { getSessionMessages } from '@anthropic-ai/claude-agent-sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RuntimeForkResult } from '../../fork'
import { forkClaudeSession } from '../claudeFork'

vi.mock('../forkWorker?nodeWorker', () => ({
  default: (options: ConstructorParameters<typeof Worker>[1]) =>
    new Worker(new URL('../forkWorker.ts', import.meta.url), options)
}))

describe('Claude native forks', () => {
  it('maps UUIDs once in isolated SDK workers through a child and grandchild', async () => {
    const userUuid = '20249b48-e174-4610-84c2-af6224228290'
    let entries = [
      { type: 'user', uuid: userUuid, parentUuid: null, sessionId, message: { role: 'user', content: 'PAST_ONLY' } },
      {
        type: 'assistant',
        uuid: messageUuid,
        parentUuid: userUuid,
        sessionId,
        message: { role: 'assistant', content: [{ type: 'text', text: 'PAST_ONLY' }] }
      }
    ]
    let currentId = sessionId
    let currentUuid = messageUuid
    const parentEnv = process.env.CLAUDE_CONFIG_DIR
    for (const name of ['child', 'grandchild']) {
      const checkpoint = {
        runtime: 'claude-code',
        runtimeSessionId: currentId,
        messageUuid: currentUuid,
        configDir: directory
      }
      const worker = new Worker(new URL('../forkWorker.ts', import.meta.url), {
        workerData: {
          entries,
          checkpoint,
          checkpoints: [checkpoint],
          artifactDirectory: path.join(directory, name),
          targetCwd: directory
        },
        env: { ...process.env }
      })
      let result: RuntimeForkResult
      try {
        result = await new Promise<RuntimeForkResult>((resolve, reject) => {
          worker.once('message', (message) =>
            message.error ? reject(new Error(message.error)) : resolve(message.result)
          )
          worker.once('error', reject)
          worker.once('exit', (code) => reject(new Error('worker exited: ' + code)))
        })
      } finally {
        await worker.terminate()
      }
      const output = (await readFile(result.publish[0].source, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      const mapped = output.find((entry) => entry.forkedFrom?.messageUuid === currentUuid)
      expect(mapped).toBeDefined()
      expect(mapped.uuid).not.toBe(currentUuid)
      expect(result.checkpoints[0]).toMatchObject({ messageUuid: mapped.uuid, configDir: directory })
      expect(JSON.stringify(output)).toContain('PAST_ONLY')
      expect(process.env.CLAUDE_CONFIG_DIR).toBe(parentEnv)
      entries = output
      currentId = result.resumeToken
      currentUuid = mapped.uuid
      await rm(result.publish[0].source)
    }
  })
  const sessionId = '374c8467-e787-4c67-b890-a3d91b50dba6'
  const messageUuid = '9ad4b714-fe5d-4664-9f76-2b0cd13f4c03'
  let directory: string
  let file: string
  const entry = JSON.stringify({
    type: 'assistant',
    uuid: messageUuid,
    isSidechain: false,
    message: { content: '检查点' }
  })
  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'cherry-claude-checkpoint-test-'))
    file = path.join(directory, 'projects', 'project', sessionId + '.jsonl')
  })
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true })
  })

  function forkInput() {
    const checkpoint = {
      runtime: 'claude-code' as const,
      runtimeSessionId: sessionId,
      messageUuid,
      configDir: directory
    }
    return {
      sourceSessionId: 'source',
      targetSessionId: 'child',
      targetCwd: directory,
      artifactDirectory: path.join(directory, 'artifacts'),
      checkpoint,
      checkpoints: [checkpoint],
      signal: new AbortController().signal
    }
  }

  it('rejects malformed native checkpoints before looking for history', async () => {
    const input = forkInput()
    input.checkpoint.messageUuid = 'not-a-uuid'
    await expect(forkClaudeSession(input)).rejects.toMatchObject({ reason: 'unsupported_checkpoint' })
  })

  it('preserves the SDK-selected context when a parent appears later in the file', async () => {
    const userUuid = '20249b48-e174-4610-84c2-af6224228290'
    const replyUuid = '8ac51a42-1adb-4fe0-a139-64af7af18232'
    const user = {
      type: 'user',
      uuid: userUuid,
      parentUuid: null,
      sessionId,
      message: { role: 'user', content: 'EARLIER_INPUT' }
    }
    const reply = {
      type: 'assistant',
      uuid: replyUuid,
      parentUuid: userUuid,
      sessionId,
      message: { role: 'assistant', content: [{ type: 'text', text: 'EARLIER_REPLY' }] }
    }
    const entries = [
      reply,
      user,
      {
        type: 'assistant',
        uuid: messageUuid,
        parentUuid: replyUuid,
        sessionId,
        message: { role: 'assistant', content: [{ type: 'text', text: 'SELECTED_REPLY' }] }
      }
    ]
    await mkdir(path.dirname(file), { recursive: true })
    const source = entries.map((value) => JSON.stringify(value)).join('\n') + '\n'
    await writeFile(file, source)
    const result = await forkClaudeSession(forkInput())
    const output = (await readFile(result.publish[0].source, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    const messages = await getSessionMessages(result.resumeToken, {
      dir: directory,
      includeSystemMessages: true,
      sessionStore: {
        // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
        load: async () => structuredClone(output),
        append: async () => {
          throw new Error('Read-only history')
        }
      }
    })
    expect(messages.map((message) => (message.message as { content: unknown }).content)).toEqual([
      'EARLIER_INPUT',
      [{ type: 'text', text: 'EARLIER_REPLY' }],
      [{ type: 'text', text: 'SELECTED_REPLY' }]
    ])
    expect(messages.at(-1)?.uuid).toBe(result.checkpoints[0].messageUuid)
    expect(await readFile(file, 'utf8')).toBe(source)
  })

  it('refuses a checkpoint hidden from otherwise readable native history', async () => {
    const entries = [
      {
        type: 'user',
        uuid: '20249b48-e174-4610-84c2-af6224228290',
        parentUuid: null,
        sessionId,
        message: { role: 'user', content: 'Earlier input' }
      },
      {
        type: 'assistant',
        uuid: messageUuid,
        parentUuid: '20249b48-e174-4610-84c2-af6224228290',
        sessionId,
        isMeta: true,
        message: { role: 'assistant', content: [{ type: 'text', text: 'Hidden checkpoint' }] }
      }
    ]
    await mkdir(path.dirname(file), { recursive: true })
    const source = entries.map((value) => JSON.stringify(value)).join('\n') + '\n'
    await writeFile(file, source)
    const input = forkInput()
    await mkdir(input.artifactDirectory)
    await expect(forkClaudeSession(input)).rejects.toMatchObject({ reason: 'unsupported_checkpoint' })
    expect(await readFile(file, 'utf8')).toBe(source)
    expect(await readdir(input.artifactDirectory)).toEqual([])
  })

  describe('compacted context', () => {
    const userUuid = '20249b48-e174-4610-84c2-af6224228290'
    const replyUuid = '8ac51a42-1adb-4fe0-a139-64af7af18232'
    const boundaryUuid = '590bf21c-a5c3-413d-821e-cd33a4016d33'
    const summaryUuid = '2fcdb52e-39d4-4cc9-aee0-53db2df99c33'
    const promptUuid = '781c8715-59da-426a-8688-481660b69d16'
    const preservedSegment = { headUuid: userUuid, tailUuid: replyUuid, anchorUuid: summaryUuid }

    async function writeCompactedHistory(compactMetadata: unknown, missingLogicalParent = false) {
      const entries = [
        {
          type: 'user',
          uuid: userUuid,
          parentUuid: null,
          sessionId,
          message: { role: 'user', content: 'PRESERVED_USER' }
        },
        {
          type: 'assistant',
          uuid: replyUuid,
          parentUuid: userUuid,
          sessionId,
          message: { role: 'assistant', content: [{ type: 'text', text: 'PRESERVED_REPLY' }] }
        },
        {
          type: 'system',
          subtype: 'compact_boundary',
          uuid: boundaryUuid,
          parentUuid: null,
          logicalParentUuid: missingLogicalParent ? '706dc088-43ba-425e-ae5e-64d436fbdccb' : replyUuid,
          sessionId,
          compactMetadata
        },
        {
          type: 'user',
          uuid: summaryUuid,
          parentUuid: boundaryUuid,
          sessionId,
          isCompactSummary: true,
          message: { role: 'user', content: 'COMPACT_SUMMARY secret=24250' }
        },
        {
          type: 'user',
          uuid: promptUuid,
          parentUuid: summaryUuid,
          sessionId,
          message: { role: 'user', content: 'POST_COMPACT_PROMPT' }
        },
        {
          type: 'assistant',
          uuid: messageUuid,
          parentUuid: promptUuid,
          sessionId,
          message: { role: 'assistant', content: [{ type: 'text', text: 'POST_COMPACT_REPLY' }] }
        },
        {
          type: 'user',
          uuid: '706dc088-43ba-425e-ae5e-64d436fbdccb',
          parentUuid: messageUuid,
          sessionId,
          message: { role: 'user', content: 'FUTURE_ONLY' }
        }
      ]
      await mkdir(path.dirname(file), { recursive: true })
      const source = Buffer.from(entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n')
      await writeFile(file, source)
      return source
    }

    it.each([
      {
        name: 'preservedSegment with reordered object keys',
        compactMetadata: { preservedSegment, trigger: 'manual', preTokens: 1000 }
      },
      {
        name: 'preservedMessages and root runningTurnSends',
        compactMetadata: {
          trigger: 'manual',
          preTokens: 1000,
          preservedMessages: {
            anchorUuid: summaryUuid,
            uuids: [userUuid, replyUuid],
            allUuids: [userUuid, replyUuid]
          },
          runningTurnSends: [{ uuid: userUuid }]
        }
      },
      { name: 'verbatim metadata', compactMetadata: { trigger: 'manual', preTokens: 1000 } },
      {
        name: 'opaque UUID annotation',
        compactMetadata: { trigger: 'manual', preTokens: 1000, annotation: userUuid }
      },
      {
        name: 'opaque annotation alongside preservedSegment',
        compactMetadata: { trigger: 'manual', preTokens: 1000, preservedSegment, annotation: userUuid }
      },
      {
        name: 'nested UUID annotation key',
        compactMetadata: { trigger: 'manual', preTokens: 1000, annotation: { nested: { [userUuid]: 'retained' } } }
      },
      {
        name: 'missing logical parent with preserved context',
        compactMetadata: { trigger: 'auto', preTokens: 1000, preservedSegment },
        missingLogicalParent: true
      }
    ])('preserves loaded compacted context for $name', async ({ compactMetadata, missingLogicalParent }) => {
      const source = await writeCompactedHistory(compactMetadata, missingLogicalParent)
      const result = await forkClaudeSession(forkInput())
      const staged = await readFile(result.publish[0].source, 'utf8')
      const output = staged
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      const child = (uuid: string) => output.find((entry) => entry.forkedFrom?.messageUuid === uuid)
      const boundary = child(boundaryUuid)
      const summary = child(summaryUuid)
      expect(boundary).toMatchObject({ type: 'system', subtype: 'compact_boundary' })
      expect(summary).toMatchObject({
        parentUuid: boundary.uuid,
        isCompactSummary: true,
        message: { content: 'COMPACT_SUMMARY secret=24250' }
      })
      expect(boundary.compactMetadata).toMatchObject({ trigger: compactMetadata.trigger, preTokens: 1000 })
      expect(boundary.compactMetadata).not.toHaveProperty('runningTurnSends')
      expect(result.resumeToken).not.toBe(sessionId)
      expect(result.checkpoints).toEqual([
        { ...forkInput().checkpoint, runtimeSessionId: result.resumeToken, messageUuid: child(messageUuid).uuid }
      ])
      expect(staged).not.toContain('FUTURE_ONLY')
      expect(await readFile(file)).toEqual(source)

      const hasPreservedMessages = 'preservedSegment' in compactMetadata || 'preservedMessages' in compactMetadata
      if ('preservedSegment' in compactMetadata) {
        expect(boundary.compactMetadata.preservedSegment).toEqual({
          headUuid: child(userUuid).uuid,
          tailUuid: child(replyUuid).uuid,
          anchorUuid: summary.uuid
        })
      }
      if ('preservedMessages' in compactMetadata) {
        expect(boundary.compactMetadata.preservedMessages).toEqual({
          anchorUuid: summary.uuid,
          uuids: [child(userUuid).uuid, child(replyUuid).uuid],
          allUuids: [child(userUuid).uuid, child(replyUuid).uuid]
        })
      }
      const expectedContents = [
        'COMPACT_SUMMARY secret=24250',
        ...(hasPreservedMessages ? ['PRESERVED_USER', 'PRESERVED_REPLY'] : []),
        'POST_COMPACT_PROMPT',
        'POST_COMPACT_REPLY'
      ]
      if (hasPreservedMessages) {
        expect(output.filter((entry) => entry.message).map((entry) => entry.message.content)).toEqual([
          'PRESERVED_USER',
          [{ type: 'text', text: 'PRESERVED_REPLY' }],
          'COMPACT_SUMMARY secret=24250',
          'POST_COMPACT_PROMPT',
          [{ type: 'text', text: 'POST_COMPACT_REPLY' }]
        ])
      }
      const messages = await getSessionMessages(result.resumeToken, {
        dir: directory,
        includeSystemMessages: true,
        sessionStore: {
          async load(key) {
            // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
            return key.sessionId === result.resumeToken ? structuredClone(output) : null
          },
          async append() {
            throw new Error('Loading context must not write to the transcript')
          }
        }
      })
      expect(messages.map((entry) => entry.type)).toEqual([
        'system',
        'user',
        ...(hasPreservedMessages ? ['user', 'assistant'] : []),
        'user',
        'assistant'
      ])
      expect(
        messages
          .filter((entry) => entry.type !== 'system')
          .map((entry) => {
            const { content } = entry.message as { content: string | { type: string; text: string }[] }
            return typeof content === 'string' ? content : content.map((block) => block.text).join('')
          })
      ).toEqual(expectedContents)
    })

    it('preserves loaded compacted context with a dropped progress record', async () => {
      const progressUuid = 'a17ef839-8a1d-4f13-99e8-e9636f123456'
      const history = await writeCompactedHistory({
        trigger: 'manual',
        preTokens: 1000,
        preservedSegment,
        annotation: progressUuid
      })
      const entries = history
        .toString('utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      entries.splice(2, 0, { type: 'progress', uuid: progressUuid, parentUuid: replyUuid, sessionId })
      const source = Buffer.from(entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n')
      await writeFile(file, source)
      const input = forkInput()
      const result = await forkClaudeSession(input)
      const staged = await readFile(result.publish[0].source, 'utf8')
      const output = staged
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      const child = (uuid: string) => output.find((entry) => entry.forkedFrom?.messageUuid === uuid)
      const boundary = child(boundaryUuid)
      expect(boundary).toMatchObject({ type: 'system', subtype: 'compact_boundary' })
      expect(child(summaryUuid)).toMatchObject({ parentUuid: boundary.uuid, isCompactSummary: true })
      expect(output.filter((entry) => entry.forkedFrom?.messageUuid === progressUuid)).toEqual([])
      expect(boundary.compactMetadata.preservedSegment).toEqual({
        headUuid: child(userUuid).uuid,
        tailUuid: child(replyUuid).uuid,
        anchorUuid: child(summaryUuid).uuid
      })
      expect(staged).not.toContain('FUTURE_ONLY')
      expect(await readFile(file)).toEqual(source)
      const messages = await getSessionMessages(result.resumeToken, {
        dir: directory,
        includeSystemMessages: true,
        sessionStore: {
          async load(key) {
            // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
            return key.sessionId === result.resumeToken ? structuredClone(output) : null
          },
          async append() {
            throw new Error('Loading context must not write to the transcript')
          }
        }
      })
      expect(messages.map((entry) => entry.type)).toEqual(['system', 'user', 'user', 'assistant', 'user', 'assistant'])
      expect(
        messages
          .filter((entry) => entry.type !== 'system')
          .map((entry) => {
            const { content } = entry.message as { content: string | { type: string; text: string }[] }
            return typeof content === 'string' ? content : content.map((block) => block.text).join('')
          })
      ).toEqual([
        'COMPACT_SUMMARY secret=24250',
        'PRESERVED_USER',
        'PRESERVED_REPLY',
        'POST_COMPACT_PROMPT',
        'POST_COMPACT_REPLY'
      ])
    })

    it('preserves context with opaque metadata on a non-system record', async () => {
      const history = await writeCompactedHistory({ trigger: 'manual', preTokens: 1000, preservedSegment })
      const entries = history
        .toString('utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      entries[0].compactMetadata = { annotation: userUuid }
      const source = Buffer.from(entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n')
      await writeFile(file, source)
      const input = forkInput()
      const result = await forkClaudeSession(input)
      const output = (await readFile(result.publish[0].source, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      const messages = await getSessionMessages(result.resumeToken, {
        dir: directory,
        sessionStore: {
          // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
          load: async () => structuredClone(output),
          append: async () => {
            throw new Error('Read-only history')
          }
        }
      })
      expect(messages.map((message) => message.message)).toEqual([
        { role: 'user', content: 'COMPACT_SUMMARY secret=24250' },
        { role: 'user', content: 'PRESERVED_USER' },
        { role: 'assistant', content: [{ type: 'text', text: 'PRESERVED_REPLY' }] },
        { role: 'user', content: 'POST_COMPACT_PROMPT' },
        { role: 'assistant', content: [{ type: 'text', text: 'POST_COMPACT_REPLY' }] }
      ])
      expect(await readFile(file)).toEqual(source)
    })
  })

  it('refuses a native fork that loses context through an excluded sidechain', async () => {
    const userUuid = '20249b48-e174-4610-84c2-af6224228290'
    const sidechainUuid = '8ac51a42-1adb-4fe0-a139-64af7af18232'
    const entries = [
      {
        type: 'user',
        uuid: userUuid,
        parentUuid: null,
        sessionId,
        message: { role: 'user', content: 'REQUIRED_CONTEXT' }
      },
      {
        type: 'assistant',
        uuid: sidechainUuid,
        parentUuid: userUuid,
        sessionId,
        isSidechain: true,
        message: { role: 'assistant', content: [{ type: 'text', text: 'Sidechain only' }] }
      },
      {
        type: 'assistant',
        uuid: messageUuid,
        parentUuid: sidechainUuid,
        sessionId,
        message: { role: 'assistant', content: [{ type: 'text', text: 'Selected reply' }] }
      }
    ]
    const sourceContext = await getSessionMessages(sessionId, {
      dir: directory,
      sessionStore: {
        // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
        load: async () => structuredClone(entries),
        append: async () => {
          throw new Error('Read-only history')
        }
      }
    })
    expect(sourceContext.map((message) => (message.message as { content: unknown }).content)).toEqual([
      'REQUIRED_CONTEXT',
      [{ type: 'text', text: 'Selected reply' }]
    ])
    await mkdir(path.dirname(file), { recursive: true })
    const source = entries.map((value) => JSON.stringify(value)).join('\n') + '\n'
    await writeFile(file, source)
    const input = forkInput()
    await mkdir(input.artifactDirectory)
    await expect(forkClaudeSession(input)).rejects.toMatchObject({ reason: 'unsupported_checkpoint' })
    expect(await readFile(file, 'utf8')).toBe(source)
    expect(await readdir(input.artifactDirectory)).toEqual([])
  })

  it('refuses a fork retaining source UUIDs in replacement metadata', async () => {
    const userUuid = '20249b48-e174-4610-84c2-af6224228290'
    const entries = [
      { type: 'user', uuid: userUuid, parentUuid: null, sessionId, message: { role: 'user', content: 'Before' } },
      { type: 'content-replacement', sessionId, replacements: [{ messageUuid: userUuid, content: 'Replaced' }] },
      {
        type: 'assistant',
        uuid: messageUuid,
        parentUuid: userUuid,
        sessionId,
        message: { role: 'assistant', content: [{ type: 'text', text: 'After' }] }
      }
    ]
    await mkdir(path.dirname(file), { recursive: true })
    const source = entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n'
    await writeFile(file, source)
    await expect(forkClaudeSession(forkInput())).rejects.toMatchObject({ reason: 'unsupported_checkpoint' })
    expect(await readFile(file, 'utf8')).toBe(source)
  })

  function expectForkedCheckpoint(output: string, result: RuntimeForkResult) {
    const assistants = output
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((record) => record.type === 'assistant')
    expect(assistants).toMatchObject([
      {
        uuid: result.checkpoints[0].messageUuid,
        forkedFrom: { sessionId, messageUuid },
        message: { content: '检查点' }
      }
    ])
  }

  it.each(['\n', '\r\n'])('forks the exact UUID on demand and excludes later history (%j)', async (newline) => {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(
      file,
      entry +
        newline +
        JSON.stringify({ type: 'user', uuid: 'future-message', message: { content: 'FUTURE_ONLY' } }) +
        newline
    )
    const before = await readFile(file)
    const result = await forkClaudeSession(forkInput())
    const output = await readFile(result.publish[0].source, 'utf8')
    expect(output).not.toContain('FUTURE_ONLY')
    expectForkedCheckpoint(output, result)
    expect(result.resumeToken).not.toBe(sessionId)
    expect(await readFile(file)).toEqual(before)
  })

  it.each([
    { name: 'empty LF', framing: '\n', leading: '', newline: '\n' },
    { name: 'empty CRLF', framing: '\r\n', leading: '', newline: '\r\n' },
    { name: 'spaces and tabs', framing: '\t  \n', leading: '', newline: '\n' },
    { name: 'leading blank', framing: '\n', leading: '\n', newline: '\n' },
    { name: 'consecutive blanks', framing: '\n\n', leading: '', newline: '\n' }
  ])(
    'forks blank-framed committed history without changing source bytes or including later turns ($name)',
    async ({ framing, leading, newline }) => {
      const userUuid = '20249b48-e174-4610-84c2-af6224228290'
      const inheritedUuid = '590bf21c-a5c3-413d-821e-cd33a4016d33'
      const futureUuid = '706dc088-43ba-425e-ae5e-64d436fbdccb'
      const entries = [
        {
          type: 'user',
          uuid: userUuid,
          parentUuid: null,
          sessionId,
          message: { role: 'user', content: 'EARLIER_USER' }
        },
        {
          type: 'assistant',
          uuid: inheritedUuid,
          parentUuid: userUuid,
          sessionId,
          message: { role: 'assistant', content: [{ type: 'text', text: 'INHERITED_ASSISTANT' }] }
        },
        {
          type: 'assistant',
          uuid: messageUuid,
          parentUuid: inheritedUuid,
          sessionId,
          message: { role: 'assistant', content: [{ type: 'text', text: 'EARLIER_ASSISTANT 检查点' }] }
        },
        {
          type: 'user',
          uuid: futureUuid,
          parentUuid: messageUuid,
          sessionId,
          message: { role: 'user', content: 'FUTURE_ONLY' }
        }
      ].map((value) => JSON.stringify(value))
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(
        file,
        leading +
          entries[0] +
          newline +
          entries[1] +
          newline +
          framing +
          entries[2] +
          newline +
          newline +
          entries[3] +
          newline
      )
      const before = await readFile(file)
      const input = forkInput()
      input.checkpoints = [{ ...input.checkpoint, messageUuid: inheritedUuid }, input.checkpoint]

      const result = await forkClaudeSession(input)

      expect(result.resumeToken).not.toBe(sessionId)
      const output = await readFile(result.publish[0].source, 'utf8')
      expect(output).toContain('EARLIER_USER')
      expect(output).toContain('INHERITED_ASSISTANT')
      expect(output).toContain('EARLIER_ASSISTANT 检查点')
      expect(output).not.toContain('FUTURE_ONLY')
      expect(output).not.toContain(futureUuid)
      const assistants = output
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .filter((value) => value.type === 'assistant')
      expect(assistants.map((value) => value.forkedFrom.messageUuid)).toEqual([inheritedUuid, messageUuid])
      expect(result.checkpoints).toEqual(
        assistants.map((value) => ({
          ...input.checkpoint,
          runtimeSessionId: result.resumeToken,
          messageUuid: value.uuid
        }))
      )
      expect(await readFile(file)).toEqual(before)
    }
  )

  it.each([
    ['all blank', '\n\r\n\t  \n'],
    ['bare CR', entry + '\r'],
    ['unterminated checkpoint after a committed record', '{"type":"user"}\n' + entry]
  ])('reports missing history for %s without a committed checkpoint', async (_name, content) => {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, content)
    await expect(forkClaudeSession(forkInput())).rejects.toMatchObject({ reason: 'history_missing' })
  })

  it('forks a committed checkpoint before an incomplete tail', async () => {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, entry + '\n\n{"type":"user","message":"INCOMPLETE_TAIL')
    const before = await readFile(file)
    const result = await forkClaudeSession(forkInput())
    const output = await readFile(result.publish[0].source, 'utf8')
    expectForkedCheckpoint(output, result)
    expect(output).not.toContain('INCOMPLETE_TAIL')
    expect(await readFile(file)).toEqual(before)
  })

  it.each([
    ['missing', '', 'history_missing'],
    ['unflushed', entry, 'history_missing'],
    ['corrupt', 'invalid-json\n' + entry + '\n', 'history_corrupt']
  ])('reports %s history instead of selecting another boundary', async (_name, content, reason) => {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, content)
    await expect(forkClaudeSession(forkInput())).rejects.toMatchObject({ reason })
  })
})

describe('Claude image-limit result boundary (#20030)', () => {
  it('normalizes a provider result cap to a typed sent-aware limit error', async () => {
    const { normalizeResultImageLimitFailure } = await import('../ClaudeCodeRuntimeDriver')
    const { AgentImageLimitError } = await import('@shared/ai/agentImageLimits')

    const error = normalizeResultImageLimitFailure({ message: 'At most 1 image(s) may be provided in one prompt' }, 2)
    expect(error).toBeInstanceOf(AgentImageLimitError)
    expect(error).toMatchObject({ limit: 1, count: 2, sent: true })
    expect(error?.i18nKey).toBe('agent_image_limit_exceeded_after_send')
  })

  it('passes through unrelated result failures and unknown counts', async () => {
    const { normalizeResultImageLimitFailure } = await import('../ClaudeCodeRuntimeDriver')

    expect(normalizeResultImageLimitFailure({ message: 'boom' }, 2)).toBeUndefined()
    expect(
      normalizeResultImageLimitFailure({ message: 'At most 1 image(s) may be provided' }, undefined)
    ).toBeUndefined()
    expect(normalizeResultImageLimitFailure({ message: 'At most 2 image(s) may be provided' }, 2)).toBeUndefined()
  })

  it('emits the typed sent error at the production result boundary for a submitted two-image request', async () => {
    // Regression for inv_5b88c9c2a4d8dcec: `ClaudeSdkConnection` records the
    // submitted native-block count per input and calls `toClaudeResultError`
    // for a failed `result`. A two-image submission rejected with a one-image
    // upstream cap must arrive typed (limit/count/sent), not generic.
    const { toClaudeResultError } = await import('../imageLimitAttribution')
    const { AgentImageLimitError } = await import('@shared/ai/agentImageLimits')
    const pending = [{ inputId: 'a', count: 2 }]
    const error = toClaudeResultError(
      { message: 'At most 1 image(s) may be provided in one prompt', subtype: 'error_during_execution', errors: [] },
      pending,
      new Set()
    )
    expect(error).toBeInstanceOf(AgentImageLimitError)
    expect(error).toMatchObject({ limit: 1, count: 2, sent: true })
    expect(pending).toEqual([])
  })

  it('keeps the generic result error and preserves an unplaced steer on unrelated failures', async () => {
    const { toClaudeResultError } = await import('../imageLimitAttribution')
    const { ClaudeCodeResultError } = await import('../ClaudeRuntimeState')
    const pending = [
      { inputId: 'a', count: 2 },
      { inputId: 'b', count: 5 }
    ]
    const error = toClaudeResultError(
      { message: 'boom', subtype: 'error_during_execution', errors: [] },
      pending,
      new Set(['a'])
    )
    expect(error).toBeInstanceOf(ClaudeCodeResultError)
    expect(pending).toEqual([{ inputId: 'b', count: 5 }])
  })

  it('reports the earliest over-limit submission and preserves an unplaced steer', async () => {
    // Regression for inv_480b14d837e86406: a two-image request fails with a
    // one-image limit while a five-image steer is queued but unplaced. The
    // selector must report two and leave the steer's count intact, not report
    // five (the queued maximum) and drop it.
    const { consumePendingImageCount, normalizeResultImageLimitFailure } = await import('../ClaudeCodeRuntimeDriver')
    const pending = [2, 5]
    const count = consumePendingImageCount(pending, new Error('At most 1 image(s) may be provided in one prompt'))
    expect(count).toBe(2)
    expect(pending).toEqual([5])
    const normalized = normalizeResultImageLimitFailure(
      { message: 'At most 1 image(s) may be provided in one prompt' },
      count
    )
    expect(normalized).toMatchObject({ limit: 1, count: 2, sent: true })
  })

  it('settles the oldest submission on unrelated failures, preserving the steer for the next limit (inv_514fd05454a94c72)', async () => {
    // An unrelated failure settling a five-image request while a text steer
    // (zero) waits must drop five (FIFO, matching turn-complete `shift`), not
    // pop the steer's zero. A subsequent two-image limit failure then reports
    // two, not stale five.
    const { consumePendingImageCount, normalizeResultImageLimitFailure } = await import('../ClaudeCodeRuntimeDriver')
    const pending = [5, 0]
    const settled = consumePendingImageCount(pending, new Error('boom'))
    expect(settled).toBe(5)
    expect(pending).toEqual([0])
    pending.push(2)
    const count = consumePendingImageCount(pending, new Error('At most 1 image(s) may be provided in one prompt'))
    expect(count).toBe(2)
    expect(pending).toEqual([0])
    const normalized = normalizeResultImageLimitFailure(
      { message: 'At most 1 image(s) may be provided in one prompt' },
      count
    )
    expect(normalized).toMatchObject({ limit: 1, count: 2, sent: true })
  })

  it('preserves an unplaced steer when the placed request may have grown via tools (inv_a864552df4a4112d)', async () => {
    // A one-image request that later exceeds a one-image cap after a tool adds
    // another image leaves [1, 5] where 5 is still waiting for native
    // placement. Claiming five were sent would misattribute the failure and
    // consume the steer's entry, so the queue is preserved and the caller
    // keeps the provider's own limit text.
    const { consumePendingImageCount, normalizeResultImageLimitFailure } = await import('../ClaudeCodeRuntimeDriver')
    const pending = [1, 5]
    const count = consumePendingImageCount(pending, new Error('At most 1 image(s) may be provided in one prompt'))
    expect(count).toBeUndefined()
    expect(pending).toEqual([1, 5])
    const normalized = normalizeResultImageLimitFailure(
      { message: 'At most 1 image(s) may be provided in one prompt' },
      count
    )
    expect(normalized).toBeUndefined()
  })

  it('retires by native placement so an unplaced steer is never reported as sent (inv_848be20f7e82a473)', async () => {
    // Text-only placed request grows via tools past a one-image cap while a
    // five-image steer awaits placement: pending [{0 placed}, {5 unplaced}]
    // must retire the settled placed input but keep the provider text (not
    // report five), preserving the unplaced steer for the next limit.
    const { consumePlacedImageCount, normalizeResultImageLimitFailure } = await import('../ClaudeCodeRuntimeDriver')
    const pending = [
      { inputId: 'a', count: 0 },
      { inputId: 'b', count: 5 }
    ]
    const placed = new Set(['a'])
    const count = consumePlacedImageCount(
      pending,
      placed,
      new Error('At most 1 image(s) may be provided in one prompt')
    )
    expect(count).toBeUndefined()
    expect(pending).toEqual([{ inputId: 'b', count: 5 }])
    expect(placed.has('a')).toBe(false)
    expect(
      normalizeResultImageLimitFailure({ message: 'At most 1 image(s) may be provided in one prompt' }, count)
    ).toBeUndefined()

    // Two-image placed request fails with a one-image limit while a five-image
    // steer is unplaced: report two and preserve the steer.
    const pending2 = [
      { inputId: 'a', count: 2 },
      { inputId: 'b', count: 5 }
    ]
    const placed2 = new Set(['a'])
    const count2 = consumePlacedImageCount(
      pending2,
      placed2,
      new Error('At most 1 image(s) may be provided in one prompt')
    )
    expect(count2).toBe(2)
    expect(pending2).toEqual([{ inputId: 'b', count: 5 }])
    expect(placed2.has('a')).toBe(false)
    expect(placed2.has('b')).toBe(false)

    // Unrelated failure settles the oldest placed entry, preserving the steer.
    const pending3 = [
      { inputId: 'a', count: 5 },
      { inputId: 'b', count: 0 }
    ]
    const placed3 = new Set(['a'])
    const { consumePlacedImageCount: consume3 } = await import('../ClaudeCodeRuntimeDriver')
    expect(consume3(pending3, placed3, new Error('boom'))).toBe(5)
    expect(pending3).toEqual([{ inputId: 'b', count: 0 }])
  })

  it('attributes an ordinary follow-up via placed membership and retires unknown counts (inv_5330d70c89ab369d)', async () => {
    // Ordinary follow-up (non-steer) sends carry no `input-boundary`: the
    // driver learns placement from the `placed` fact. A two-PNG follow-up
    // that fails with a one-image cap must yield typed after-send detail.
    const { consumePlacedImageCount, normalizeResultImageLimitFailure } = await import('../ClaudeCodeRuntimeDriver')
    const followup = [{ inputId: 'followup', count: 2 }]
    const followupPlaced = new Set(['followup'])
    const followupCount = consumePlacedImageCount(
      followup,
      followupPlaced,
      new Error('At most 1 image(s) may be provided in one prompt')
    )
    expect(followupCount).toBe(2)
    expect(followup).toEqual([])
    expect(followupPlaced.has('followup')).toBe(false)
    expect(
      normalizeResultImageLimitFailure({ message: 'At most 1 image(s) may be provided in one prompt' }, followupCount)
    ).toMatchObject({ limit: 1, count: 2, sent: true })

    // Same follow-up when the membership batch has not propagated yet: fall
    // back to oldest-first over-limit attribution instead of a generic error.
    const late = [{ inputId: 'followup', count: 2 }]
    const latePlaced = new Set<string>([])
    expect(
      consumePlacedImageCount(late, latePlaced, new Error('At most 1 image(s) may be provided in one prompt'))
    ).toBe(2)
    expect(late).toEqual([])

    // Unknown exact count (placed request grew via tools after submission):
    // retire the settled placed input but preserve the unplaced steer and
    // keep the provider text.
    const pending = [
      { inputId: 'a', count: 1 },
      { inputId: 'b', count: 5 }
    ]
    const placed = new Set(['a'])
    const count = consumePlacedImageCount(
      pending,
      placed,
      new Error('At most 1 image(s) may be provided in one prompt')
    )
    expect(count).toBeUndefined()
    expect(pending).toEqual([{ inputId: 'b', count: 5 }])
    expect(placed.has('a')).toBe(false)
    expect(placed.has('b')).toBe(false)
    expect(
      normalizeResultImageLimitFailure({ message: 'At most 1 image(s) may be provided in one prompt' }, count)
    ).toBeUndefined()
  })

  it('keeps placed membership through outcome so a grown text request cannot misattribute to a queued steer (inv_2f01ac39775e379b)', async () => {
    // Outcome-before-result sequence (README: input outcomes precede the
    // terminal result batch): a text-only placed request grows via tools past
    // a one-image cap while a five-image steer stays queued unplaced. The
    // outcome batch must not clear placement before the result failure
    // arrives, otherwise the no-placement fallback consumes the steer's five
    // and reports it as sent.
    const { trackPlacedImageInput, consumePlacedImageCount, normalizeResultImageLimitFailure } =
      await import('../ClaudeCodeRuntimeDriver')
    const pending = [
      { inputId: 'a', count: 0 },
      { inputId: 'b', count: 5 }
    ]
    const placed = new Set<string>()
    // `requesting` membership places the text-only follow-up.
    trackPlacedImageInput(placed, 'a', { facts: ['placed'] })
    expect(placed.has('a')).toBe(true)
    // Outcome arrives before the terminal result batch: membership survives
    // (old code deleted here, causing the fallback to consume the steer's 5).
    trackPlacedImageInput(placed, 'a', { facts: ['placed'], outcome: 'failed' })
    expect(placed.has('a')).toBe(true)
    // Non-placed inputs never join membership, even with an outcome.
    trackPlacedImageInput(placed, 'b', { facts: ['accepted'], outcome: 'completed' })
    expect(placed.has('b')).toBe(false)

    const count = consumePlacedImageCount(
      pending,
      placed,
      new Error('At most 1 image(s) may be provided in one prompt')
    )
    // Retires the settled placed input, keeps the provider text (unknown exact
    // count after tool growth), and preserves the unplaced steer.
    expect(count).toBeUndefined()
    expect(pending).toEqual([{ inputId: 'b', count: 5 }])
    expect(placed.has('a')).toBe(false)
    expect(placed.has('b')).toBe(false)
    expect(
      normalizeResultImageLimitFailure({ message: 'At most 1 image(s) may be provided in one prompt' }, count)
    ).toBeUndefined()
  })

  it('retires every placed input sharing a failed response so no stale zero suppresses the next limit (inv_7da5162d4369af21)', async () => {
    const { trackPlacedImageInput, consumePlacedImageCount, normalizeResultImageLimitFailure } =
      await import('../ClaudeCodeRuntimeDriver')
    const pending = [
      { inputId: 'prompt', count: 0 },
      { inputId: 'steer', count: 0 }
    ]
    const placed = new Set<string>()
    trackPlacedImageInput(placed, 'prompt', { facts: ['placed'] })
    trackPlacedImageInput(placed, 'steer', { facts: ['placed'] })
    trackPlacedImageInput(placed, 'prompt', { facts: ['placed'], outcome: 'failed' })
    trackPlacedImageInput(placed, 'steer', { facts: ['placed'], outcome: 'failed' })
    expect(placed.has('prompt')).toBe(true)
    expect(placed.has('steer')).toBe(true)

    const settled = consumePlacedImageCount(pending, placed, new Error('boom'))
    expect(settled).toBe(0)
    expect(pending).toEqual([])
    expect(placed.size).toBe(0)

    const next = [{ inputId: 'next', count: 2 }]
    const nextPlaced = new Set(['next'])
    const nextCount = consumePlacedImageCount(
      next,
      nextPlaced,
      new Error('At most 1 image(s) may be provided in one prompt')
    )
    expect(nextCount).toBe(2)
    expect(next).toEqual([])
    expect(nextPlaced.size).toBe(0)
    expect(
      normalizeResultImageLimitFailure({ message: 'At most 1 image(s) may be provided in one prompt' }, nextCount)
    ).toMatchObject({ limit: 1, count: 2, sent: true })
  })

  it('preserves provider text when several placed image inputs share one rejected continuation (inv_03b60903696f8a05)', async () => {
    // A one-image prompt plus a two-image steer sharing one rejected native
    // response may combine to three images in the continuation, so reporting
    // the steer's two as the sent total would understate the request. Retire
    // both settled inputs but keep the provider's limit text.
    const { consumePlacedImageCount, normalizeResultImageLimitFailure } = await import('../ClaudeCodeRuntimeDriver')
    const pending = [
      { inputId: 'prompt', count: 1 },
      { inputId: 'steer', count: 2 }
    ]
    const placed = new Set(['prompt', 'steer'])
    const count = consumePlacedImageCount(
      pending,
      placed,
      new Error('At most 1 image(s) may be provided in one prompt')
    )
    expect(count).toBeUndefined()
    expect(pending).toEqual([])
    expect(placed.size).toBe(0)
    expect(
      normalizeResultImageLimitFailure({ message: 'At most 1 image(s) may be provided in one prompt' }, count)
    ).toBeUndefined()

    // A single image-carrying input among several placed entries still
    // attributes precisely: a text-only prompt plus a two-image steer fails
    // with two sent.
    const single = [
      { inputId: 'prompt', count: 0 },
      { inputId: 'steer', count: 2 }
    ]
    const singlePlaced = new Set(['prompt', 'steer'])
    const singleCount = consumePlacedImageCount(
      single,
      singlePlaced,
      new Error('At most 1 image(s) may be provided in one prompt')
    )
    expect(singleCount).toBe(2)
    expect(single).toEqual([])
    expect(singlePlaced.size).toBe(0)
    expect(
      normalizeResultImageLimitFailure({ message: 'At most 1 image(s) may be provided in one prompt' }, singleCount)
    ).toMatchObject({ limit: 1, count: 2, sent: true })
  })

  it('restores placement from an overflow snapshot so an unplaced steer is never reported as sent (inv_8a64499a864c1c6c)', async () => {
    const { restorePlacedImageInputs, consumePlacedImageCount, normalizeResultImageLimitFailure } =
      await import('../ClaudeCodeRuntimeDriver')
    const pending = [
      { inputId: 'a', count: 0 },
      { inputId: 'b', count: 2 }
    ]
    const placed = new Set<string>()
    // Snapshot recovery carries the folded placement: `a` placed, `b` queued.
    restorePlacedImageInputs(placed, pending, [
      { inputId: 'a', facts: ['accepted', 'placed'] },
      { inputId: 'b', facts: ['accepted', 'queued'] }
    ])
    expect(placed.has('a')).toBe(true)
    expect(placed.has('b')).toBe(false)
    // Stale IDs not in the pending queue never join membership.
    restorePlacedImageInputs(placed, pending, [{ inputId: 'stale', facts: ['placed'] }])
    expect(placed.has('stale')).toBe(false)

    const count = consumePlacedImageCount(
      pending,
      placed,
      new Error('At most 1 image(s) may be provided in one prompt')
    )
    // The placed text-only entry cannot explain the failure (it grew via
    // tools after submission): retire it, keep the provider text, and preserve
    // the unplaced two-image steer for the next result.
    expect(count).toBeUndefined()
    expect(pending).toEqual([{ inputId: 'b', count: 2 }])
    expect(placed.has('a')).toBe(false)
    expect(placed.has('b')).toBe(false)
    expect(
      normalizeResultImageLimitFailure({ message: 'At most 1 image(s) may be provided in one prompt' }, count)
    ).toBeUndefined()
  }, 60000)
})
