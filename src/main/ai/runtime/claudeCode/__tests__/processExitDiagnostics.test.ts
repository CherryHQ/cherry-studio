import { describe, expect, it } from 'vitest'

import { serializeError } from '../../../utils/serializeError'
import {
  canSalvageClaudeOutput,
  createClaudeCodeProcessDiagnostics,
  createClaudeCodeProcessExitError,
  recordClaudeCodeProcessExit,
  resetClaudeCodeProcessDiagnostics
} from '../processExitDiagnostics'

describe('Claude Code process exit diagnostics', () => {
  it('keeps interrupted partial output without hiding unrelated failures', () => {
    expect(canSalvageClaudeOutput(new Error('interrupted'), 0, true)).toBe(true)
    expect(canSalvageClaudeOutput(new SyntaxError('Unterminated string in JSON'), 1024, false)).toBe(true)
    expect(canSalvageClaudeOutput(new SyntaxError('Unexpected end of JSON input'), 12, false)).toBe(false)
    expect(canSalvageClaudeOutput(new Error('Authentication failed'), 4096, false)).toBe(false)
    expect(canSalvageClaudeOutput(new SyntaxError('Unexpected token'), 4096, false)).toBe(false)
  })

  it.each([
    { error: null },
    { error: false },
    { error: 'SyntaxError' },
    { error: { name: 123, message: 'Unexpected end of JSON input' } },
    { error: { name: 'SyntaxError', message: ['Unexpected end of JSON input'] } }
  ])('does not salvage output from malformed diagnostics %j', ({ error }) => {
    expect(canSalvageClaudeOutput(error, 4096, false)).toBe(false)
  })

  it('keeps cancellation independent of unreadable error fields', () => {
    const error = {
      get name() {
        throw new Error('unreadable diagnostic')
      }
    }

    expect(canSalvageClaudeOutput(error, 4096, false)).toBe(false)
    expect(canSalvageClaudeOutput(error, 0, true)).toBe(true)
    expect(canSalvageClaudeOutput({ name: 'SyntaxError', message: 'Unexpected end of JSON input' }, 4096, false)).toBe(
      true
    )
  })

  it.each([
    ['Authentication failed', 'auth'],
    ['model claude-sonnet-4 was not found', 'model'],
    ['HTTP 402 billing quota exhausted', 'quota'],
    ['HTTP 403 forbidden', 'permission'],
    ['HTTP 429 rate limit exceeded', 'rate_limit'],
    ['connect ETIMEDOUT api.anthropic.com', 'network'],
    ['Connection timed out after 500 ms', 'network'],
    ['Attempt took 500 ms; HTTP 429 rate limit exceeded', 'rate_limit'],
    ['API Error: Request rejected (429) · Please retry later', 'rate_limit'],
    ['proxy certificate verification failed', 'proxy'],
    ['HTTP 503 service overloaded', 'server'],
    ['HTTP/1.1 502 Bad Gateway', 'server'],
    ['MCP server connection failed', 'mcp'],
    // Geo-blocks and oversized prompts also ship as bare 4xx; the shared ladder's precedence
    // is what keeps them out of the permission / unknown buckets.
    ['API Error: 403 {"error":{"message":"unsupported_country_region_territory"}}', 'region'],
    ['API Error: 400 prompt is too long: 210000 tokens > 200000 maximum', 'context_length']
  ] as const)('maps %s to the %s recovery category', (terminalReason, category) => {
    const diagnostics = createClaudeCodeProcessDiagnostics('known-ref')
    diagnostics.terminalReason = terminalReason
    diagnostics.exitCode = 1

    const serialized = serializeError(createClaudeCodeProcessExitError(new Error('process exited'), diagnostics))

    expect(serialized.claudeCodeExitCategory).toBe(category)
    expect(serialized.diagnosticReference).toBe('known-ref')
  })

  it('preserves runtime connection recovery without exposing private stderr', () => {
    const diagnostics = createClaudeCodeProcessDiagnostics('connection-ref')
    const stderr =
      'API Error: Unable to connect to API (ConnectionRefused); api_key=sk-ant-private https://private.example/internal'

    recordClaudeCodeProcessExit(diagnostics, 1, null, stderr)

    const serialized = serializeError(createClaudeCodeProcessExitError(new Error('process exited'), diagnostics))
    const rendererPayload = JSON.stringify(serialized)

    expect(serialized).toMatchObject({
      message: 'Claude Code process exited with code 1',
      claudeCodeExitCategory: 'network',
      diagnosticReference: 'connection-ref',
      processExitCode: 1
    })
    expect(rendererPayload).not.toContain('sk-ant-private')
    expect(rendererPayload).not.toContain('https://private.example/internal')
  })

  it('keeps an unknown raw terminal reason out of the renderer payload', () => {
    const raw = 'unexpected failure at /Users/alice/private; api_key=sk-ant-private'
    const diagnostics = createClaudeCodeProcessDiagnostics('unknown-ref')
    diagnostics.terminalReason = raw
    diagnostics.exitCode = 1

    const serialized = serializeError(createClaudeCodeProcessExitError(new Error('process exited'), diagnostics))
    const rendererPayload = JSON.stringify(serialized)

    expect(serialized).toMatchObject({
      claudeCodeExitCategory: 'unknown',
      diagnosticReference: 'unknown-ref',
      processExitCode: 1
    })
    expect(rendererPayload).not.toContain(raw)
    expect(rendererPayload).not.toContain('sk-ant-private')
    expect(rendererPayload).not.toContain('/Users/alice/private')
    expect(diagnostics.terminalReason).toBe(raw)
  })

  it('does not classify a process exit code as an HTTP status', () => {
    const diagnostics = createClaudeCodeProcessDiagnostics('exit-code-ref')

    recordClaudeCodeProcessExit(diagnostics, 429, null, 'unexpected CLI termination')

    expect(diagnostics.category).toBe('unknown')
    expect(diagnostics.terminalReason).toContain('exited with code 429')
  })

  it('clears a prior process result before a resume recovery spawns again', () => {
    const diagnostics = createClaudeCodeProcessDiagnostics('retry-ref')
    Object.assign(diagnostics, {
      terminalReason: 'first process failed',
      category: 'auth',
      exitCode: 1,
      spawnFailed: true
    })

    resetClaudeCodeProcessDiagnostics(diagnostics)

    expect(diagnostics).toEqual({ reference: 'retry-ref' })
  })
})
