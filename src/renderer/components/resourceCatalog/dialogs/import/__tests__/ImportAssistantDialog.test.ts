import { describe, expect, it } from 'vitest'

import {
  buildAssistantImportFingerprint,
  createAssistantImportFetchInit,
  isAssistantImportContentTooLarge,
  isAssistantImportResponseTooLarge,
  summarizeAssistantImportOutcomes,
  validateAssistantImportUrl
} from '../ImportAssistantDialog'

describe('ImportAssistantDialog URL guards', () => {
  it('rejects unsupported protocols', () => {
    expect(validateAssistantImportUrl('ftp://raw.githubusercontent.com/org/repo/assistant.json')).toEqual({
      ok: false,
      errorKey: 'library.import_dialog.error.unsupported_protocol'
    })
  })

  it('rejects untrusted hosts', () => {
    expect(validateAssistantImportUrl('https://example.com/assistant.json')).toEqual({
      ok: false,
      errorKey: 'library.import_dialog.error.invalid_url'
    })
  })

  it('allows raw GitHub and Gist hosts', () => {
    expect(validateAssistantImportUrl('https://raw.githubusercontent.com/org/repo/main/assistant.json')).toEqual({
      ok: true,
      url: 'https://raw.githubusercontent.com/org/repo/main/assistant.json'
    })
    expect(validateAssistantImportUrl('https://gist.githubusercontent.com/user/id/raw/assistant.json')).toEqual({
      ok: true,
      url: 'https://gist.githubusercontent.com/user/id/raw/assistant.json'
    })
  })

  it('detects oversized Content-Length responses and downloaded content', () => {
    expect(isAssistantImportResponseTooLarge(new Headers({ 'content-length': `${5 * 1024 * 1024 + 1}` }))).toBe(true)
    expect(isAssistantImportResponseTooLarge(new Headers({ 'content-length': `${5 * 1024 * 1024}` }))).toBe(false)
    expect(isAssistantImportContentTooLarge('x'.repeat(5 * 1024 * 1024 + 1))).toBe(true)
  })

  it('omits credentials and attaches an AbortSignal timeout', () => {
    const init = createAssistantImportFetchInit()
    expect(init.credentials).toBe('omit')
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  it('summarizes partial import success with the first failed draft', () => {
    const t = (key: string, values?: Record<string, unknown>) => `${key}:${JSON.stringify(values)}`

    expect(
      summarizeAssistantImportOutcomes(
        [{ kind: 'ok' }, { kind: 'failed', name: 'Broken assistant', error: 'invalid model' }],
        t
      )
    ).toEqual({
      kind: 'error',
      message:
        'library.import_dialog.partial_success:{"success":1,"failed":1,"first_name":"Broken assistant","first_error":"invalid model"}'
    })
  })
})

describe('assistant import retries', () => {
  const fingerprint = buildAssistantImportFingerprint
  const payload = {
    name: 'A',
    prompt: 'p',
    groupName: 'work',
    regularPhrases: [{ title: 'Greeting', content: 'Hello' }]
  }

  it('ignores source key order, metadata and surrounding group whitespace', () => {
    const reordered = {
      prompt: 'p',
      name: 'A',
      groupName: ' work ',
      regularPhrases: [{ content: 'Hello', title: 'Greeting', id: 'old' }]
    }
    expect(fingerprint(reordered)).toBe(fingerprint(payload))
    expect(fingerprint({ name: 'A', groupName: '  ' })).toBe(fingerprint({ name: 'A' }))
  })

  it.each([
    { prompt: 'other' },
    { groupName: 'other' },
    { emoji: '🍒' },
    { description: 'other' },
    { regularPhrases: [{ title: 'Greeting', content: 'Bye' }] }
  ])('distinguishes changes to the submitted fields %j', (change) => {
    expect(fingerprint({ ...payload, ...change })).not.toBe(fingerprint(payload))
  })

  const skipped = { kind: 'skipped' } as const
  const ok = { kind: 'ok' } as const
  const failed = { kind: 'failed', name: 'B', error: 'blank' } as const
  const t = (key: string, values?: Record<string, unknown>) => `${key}:${JSON.stringify(values)}`

  it('reports only new imports, including zero, and retains the file success message', () => {
    expect(summarizeAssistantImportOutcomes([skipped, ok], t).message).toBe('message.agents.imported:{"count":1}')
    expect(summarizeAssistantImportOutcomes([skipped], t).message).toBe('message.agents.imported:{"count":0}')
    expect(summarizeAssistantImportOutcomes([skipped], t, 'a.json').message).toBe(
      'library.import_dialog.success:{"name":"a.json"}'
    )
  })

  it('excludes skipped records from both partial and complete failures', () => {
    expect(summarizeAssistantImportOutcomes([skipped, failed], t).message).toBe(
      'library.import_dialog.failure:{"error":"blank"}'
    )
    expect(summarizeAssistantImportOutcomes([skipped, ok, failed], t).message).toBe(
      'library.import_dialog.partial_success:{"success":1,"failed":1,"first_name":"B","first_error":"blank"}'
    )
  })
})
