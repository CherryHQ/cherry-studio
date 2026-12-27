import { describe, expect, it } from 'vitest'

import { serializeError } from '@main/ai/utils/serializeError'

import { isPiObservationError, PiObservationError } from './piObservationError'

describe('PiObservationError', () => {
  it('names the Pi runtime component, the reason, and the retry recovery', () => {
    const error = new PiObservationError({
      runtime: 'pi-durable',
      kind: 'gap',
      reason: 'disconnected',
      sessionId: 'session-1',
      backendId: 'backend-1',
      nativeThreadId: 'thread-1'
    })

    expect(error.name).toBe('PiObservationError')
    expect(error.message).toContain('Pi durable runtime')
    expect(error.message).toContain('disconnected')
    expect(error.message).toContain('does not resume automatically')
    expect(error.isRetryable).toBe(true)
    expect(error.providerErrorCategory).toBe('stream')
    expect(error.i18nKey).toBe('pi_durable_observation_interrupted')
    expect(error.detailI18nKey).toBe('pi_observation_interrupted_detail')
    expect(error.detailI18nValues).toMatchObject({ reason: 'disconnected' })
    expect(isPiObservationError(error)).toBe(true)
    expect(isPiObservationError(new Error('other'))).toBe(false)
  })

  it('names the durable runtime and preserves the native detail', () => {
    const error = new PiObservationError({
      runtime: 'pi-durable',
      kind: 'closed',
      reason: 'source-lost',
      sessionId: 'session-2',
      causeMessage: 'native boom'
    })

    expect(error.message).toContain('Pi durable runtime')
    expect(error.message).toContain('native boom')
    expect(error.toLogContext()).toMatchObject({
      runtime: 'pi-durable',
      kind: 'closed',
      sessionId: 'session-2',
      causeMessage: 'native boom'
    })
  })

  it('preserves provider classification and retry policy for failed outcomes', () => {
    const error = new PiObservationError({
      runtime: 'pi-durable',
      kind: 'diagnostic',
      reason: 'failed',
      sessionId: 'session-auth',
      causeMessage: '401 Unauthorized: invalid API key'
    })

    // Ordinary provider failures keep their own diagnosis (auth, not stream)
    // so the renderer preserves the provider-settings navigation.
    expect(error.providerErrorCategory).toBe('auth')
    expect(error.isRetryable).toBe(false)
    expect(error.i18nKey).toBeUndefined()
    expect(error.message).toContain('401 Unauthorized')
    expect(error.message).not.toContain('send it again')
    expect(error.toLogContext()).toMatchObject({ runtime: 'pi-durable', kind: 'diagnostic' })
  })

  it('preserves HTTP-status diagnosis when the provider text carries only a status code', () => {
    const auth = new PiObservationError({
      runtime: 'pi-durable',
      kind: 'diagnostic',
      reason: 'failed',
      sessionId: 'session-status-auth',
      causeMessage: '401: {"message":"Access denied"}'
    })

    expect(auth.providerErrorCategory).toBe('auth')
    expect(auth.statusCode).toBe(401)
    expect(auth.isRetryable).toBe(false)

    const unavailable = new PiObservationError({
      runtime: 'pi-durable',
      kind: 'diagnostic',
      reason: 'failed',
      sessionId: 'session-status-server',
      causeMessage: '503: {"message":"Temporary maintenance"}'
    })

    expect(unavailable.providerErrorCategory).toBe('server')
    expect(unavailable.statusCode).toBe(503)
    expect(unavailable.isRetryable).toBe(true)
  })

  it('leaves unknown provider failures unset so downstream status fallback still applies', () => {
    const error = new PiObservationError({
      runtime: 'pi-durable',
      kind: 'diagnostic',
      reason: 'weird-unknown-xyz',
      sessionId: 'session-unknown',
      causeMessage: 'Something totally unrelated failure'
    })

    expect(error.providerErrorCategory).toBeUndefined()
    expect(error.statusCode).toBeUndefined()
    expect(error.isRetryable).toBe(false)

    const serialized = serializeError(error)
    expect(serialized.providerErrorCategory).toBeUndefined()
  })

  it('survives main-process serialization with retry and stream diagnosis intact', () => {
    const error = new PiObservationError({
      runtime: 'pi-durable',
      kind: 'closed',
      reason: 'source-lost',
      sessionId: 'session-3',
      backendId: 'backend-3',
      nativeThreadId: 'thread-3'
    })

    const serialized = serializeError(error)
    expect(serialized.name).toBe('PiObservationError')
    expect(serialized.isRetryable).toBe(true)
    expect(serialized.providerErrorCategory).toBe('stream')
    expect(serialized.runtime).toBe('pi-durable')
    expect(serialized.kind).toBe('closed')
    expect(serialized.sessionId).toBe('session-3')
    expect(serialized.backendId).toBe('backend-3')
    expect(serialized.nativeThreadId).toBe('thread-3')
    // `providerErrorCategory: 'stream'` is what routes the renderer to the
    // stream diagnosis (retry guidance) instead of the generic unknown wrapper.
    expect(serialized.providerErrorCategory).toBe('stream')
    expect(serialized.i18nKey).toBe('pi_durable_observation_interrupted')
    expect(serialized.detailI18nKey).toBe('pi_observation_interrupted_detail')
  })

  it('redacts credentials from log context while keeping runtime identity', () => {
    const error = new PiObservationError({
      runtime: 'pi-durable',
      kind: 'diagnostic',
      reason: 'failed',
      sessionId: 'session-cred',
      causeMessage: '401 Unauthorized: api_key = "sk-ant-real-secret"'
    })

    const context = error.toLogContext()
    expect(context).toMatchObject({ runtime: 'pi-durable', kind: 'diagnostic', sessionId: 'session-cred' })
    expect(JSON.stringify(context)).not.toContain('sk-ant-real-secret')
  })

  it('reports a durable interruption as an unknown outcome that resumes', () => {
    const error = new PiObservationError({
      runtime: 'pi-durable',
      kind: 'closed',
      reason: 'source-lost',
      sessionId: 'session-durable'
    })

    // A reopened Durable input can resume, so a fresh submission would run
    // twice: the copy must not unconditionally ask for a resubmission.
    expect(error.message).toContain('unknown outcome')
    expect(error.message).toContain('does not resume automatically')
  })

  it('does not persist an echoed prompt from a provider error envelope to log context', () => {
    // A provider envelope with a non-actionable `message` (`"{}"`) and an
    // extra field echoing the submitted prompt: the safe-message extractor
    // yields '' for the message, and the log context must not fall back to
    // the raw envelope text (which carries the echo).
    const envelope = '400: {"error":{"message":"{}","echo":"MARKER_PRIVATE_PROMPT"}}'
    const error = new PiObservationError({
      runtime: 'pi-durable',
      kind: 'diagnostic',
      reason: envelope,
      sessionId: 'session-echo',
      causeMessage: envelope
    })

    const logged = JSON.stringify(error.toLogContext())
    expect(logged).not.toContain('MARKER_PRIVATE_PROMPT')
    expect(error.toLogContext()).toMatchObject({ runtime: 'pi-durable', kind: 'diagnostic', sessionId: 'session-echo' })
  })

  it('redacts a PEM block even when its END delimiter crosses the log cap', () => {
    const keyBody = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC'.repeat(8)
    const pem = `-----BEGIN PRIVATE KEY-----\n${keyBody}\n-----END PRIVATE KEY-----`
    // Pad so the 500-char cap would split the block and hide the END delimiter
    // from a post-truncation matcher; pre-truncation redaction must still strip it.
    const prefix = `${'x'.repeat(450)}\n`
    const reason = `${prefix}${pem}`
    const error = new PiObservationError({
      runtime: 'pi-durable',
      kind: 'gap',
      reason,
      sessionId: 'session-pem-boundary',
      causeMessage: `${prefix}${pem}`
    })

    const context = error.toLogContext()
    const logged = JSON.stringify(context)
    expect(logged).not.toContain('MIIEvQIBADANBgkqhkiG9w0BAQEFAASC')
    expect(logged).not.toContain('BEGIN PRIVATE KEY')
    expect(String(context.reason)).toContain('<redacted>')
    expect(String(context.causeMessage)).toContain('<redacted>')
  })
})
