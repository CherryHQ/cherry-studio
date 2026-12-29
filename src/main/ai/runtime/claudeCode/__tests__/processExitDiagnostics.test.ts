import { describe, expect, it } from 'vitest'

import { serializeError } from '../../../utils/serializeError'
import {
  canSalvageClaudeOutput,
  createClaudeCodeProcessDiagnostics,
  createClaudeCodeProcessExitError,
  recordClaudeCodeProcessExit,
  recordClaudeCodeSpawnError,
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

  it.each([
    [3221225501, 'STATUS_ILLEGAL_INSTRUCTION'],
    [-1073741795, 'STATUS_ILLEGAL_INSTRUCTION'],
    [3221225477, 'STATUS_ACCESS_VIOLATION']
  ])('names the Windows NTSTATUS exit code %i as %s', (code, name) => {
    const diagnostics = createClaudeCodeProcessDiagnostics('ntstatus-ref')
    recordClaudeCodeProcessExit(diagnostics, code, null, '')

    const error = createClaudeCodeProcessExitError(new Error('process exited'), diagnostics)

    expect(error.message).toBe(`Claude Code process exited with code ${code} (${name})`)
    expect(diagnostics.terminalReason).toContain(`(${name})`)
    expect(serializeError(error)).toMatchObject({ processExitCode: code, diagnosticReference: 'ntstatus-ref' })
  })

  it('leaves unrecognized exit codes unnamed', () => {
    const diagnostics = createClaudeCodeProcessDiagnostics('plain-exit-ref')
    recordClaudeCodeProcessExit(diagnostics, 3, null, '')

    expect(createClaudeCodeProcessExitError(new Error('process exited'), diagnostics).message).toBe(
      'Claude Code process exited with code 3'
    )
  })

  // UNKNOWN is Node's symbolic code for unmapped libuv errors (UV_UNKNOWN),
  // e.g. an unmapped Windows process-creation failure; it must survive too.
  it.each(['EPERM', 'EACCES', 'ENOENT', 'ENAMETOOLONG', 'EFTYPE', 'UNKNOWN'])(
    'preserves native spawn %s without exposing paths or stderr',
    (code) => {
      const diagnostics = createClaudeCodeProcessDiagnostics('spawn-ref')
      const error = Object.assign(new Error('spawn /Users/alice/private EPERM api_key=private'), { code })
      recordClaudeCodeSpawnError(diagnostics, error)
      const serialized = serializeError(
        createClaudeCodeProcessExitError(new Error('wrapped spawn failure'), diagnostics)
      )
      expect(serialized).toMatchObject({ code, name: 'ClaudeCodeProcessExitError', diagnosticReference: 'spawn-ref' })
      expect(JSON.stringify(serialized)).not.toContain('/Users/alice/private')
      expect(JSON.stringify(serialized)).not.toContain('api_key=private')
    }
  )

  it.each([undefined, 42, '/Users/alice/private', 'EPERM api_key=private'])(
    'does not project an absent or unstructured spawn code %s',
    (code) => {
      const diagnostics = createClaudeCodeProcessDiagnostics('spawn-ref')
      recordClaudeCodeSpawnError(diagnostics, Object.assign(new Error('spawn failed'), { code }))
      expect(serializeError(createClaudeCodeProcessExitError(new Error('wrapped'), diagnostics))).not.toHaveProperty(
        'code'
      )
    }
  )

  it('keeps spawn-failure recovery when a shell exit follows the pre-launch error', () => {
    const diagnostics = createClaudeCodeProcessDiagnostics('spawn-then-exit-ref')
    diagnostics.executable = '/runtime/claude'
    recordClaudeCodeSpawnError(
      diagnostics,
      Object.assign(new Error('spawn /runtime/claude ENOENT'), { code: 'ENOENT', syscall: 'spawn /runtime/claude' })
    )
    // The `cmd.exe` behind a synthetic Windows ENOENT can still deliver an exit; it must
    // not overwrite the spawn diagnosis or reach the renderer as an unattributed exit.
    recordClaudeCodeProcessExit(diagnostics, 1, null, 'shell noise')

    expect(diagnostics.spawnFailed).toBe(true)
    expect(diagnostics.terminalReason).toContain('Failed to spawn Claude Code process')

    const serialized = serializeError(createClaudeCodeProcessExitError(new Error('wrapped'), diagnostics))
    expect(serialized).toMatchObject({
      name: 'ClaudeCodeProcessExitError',
      message: 'Claude Code process failed to start',
      i18nKey: 'claude_code_spawn_failed',
      detailI18nKey: 'claude_code_spawn_failed_detail',
      diagnosticReference: 'spawn-then-exit-ref',
      code: 'ENOENT'
    })
    expect(serialized).not.toHaveProperty('processExitCode')
    expect(serialized).not.toHaveProperty('processExitSignal')
  })

  it('does not mistake a normal process exit for a native spawn failure', () => {
    const diagnostics = createClaudeCodeProcessDiagnostics('exit-ref')
    recordClaudeCodeProcessExit(diagnostics, 1, null, 'failed')
    expect(
      serializeError(createClaudeCodeProcessExitError(Object.assign(new Error('exit'), { code: 'EPERM' }), diagnostics))
    ).not.toHaveProperty('code')
  })

  it('clears a prior process result before a resume recovery spawns again', () => {
    const diagnostics = createClaudeCodeProcessDiagnostics('retry-ref')
    Object.assign(diagnostics, {
      terminalReason: 'first process failed',
      category: 'auth',
      exitCode: 1,
      spawnFailed: true,
      spawnErrorCode: 'EPERM'
    })

    resetClaudeCodeProcessDiagnostics(diagnostics)

    expect(diagnostics).toEqual({ reference: 'retry-ref' })
  })
})
