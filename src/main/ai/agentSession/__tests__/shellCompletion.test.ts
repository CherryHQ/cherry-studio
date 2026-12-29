import { describe, expect, it } from 'vitest'

import {
  SHELL_TASK_COMMAND_MAX_LENGTH,
  summarizeShellCommand,
  toShellCompletionItem,
  toolCallCommand
} from '../shellCompletion'

describe('summarizeShellCommand', () => {
  it('collapses newlines and runs of spaces to one line', () => {
    expect(summarizeShellCommand('  echo one\n\necho   two\t&\techo three  ')).toBe('echo one echo two & echo three')
  })

  it('drops empty commands', () => {
    expect(summarizeShellCommand('   \n\t ')).toBeUndefined()
  })

  it('keeps commands up to the limit untouched and truncates longer ones with an ellipsis', () => {
    const exact = 'a'.repeat(SHELL_TASK_COMMAND_MAX_LENGTH)
    expect(summarizeShellCommand(exact)).toBe(exact)

    const long = 'b'.repeat(SHELL_TASK_COMMAND_MAX_LENGTH + 40)
    const summary = summarizeShellCommand(long)!
    expect(summary).toHaveLength(SHELL_TASK_COMMAND_MAX_LENGTH)
    expect(summary.endsWith('…')).toBe(true)
    expect(summary.slice(0, -1)).toBe('b'.repeat(SHELL_TASK_COMMAND_MAX_LENGTH - 1))
  })
})

describe('toolCallCommand', () => {
  const dynamicTool = (toolCallId: string, input: unknown) => ({
    type: 'dynamic-tool',
    toolName: 'bash',
    toolCallId,
    state: 'running',
    input
  })

  it('reads the command off the matching dynamic-tool part', () => {
    const parts = [
      { type: 'text', text: 'working' },
      dynamicTool('call-1', { command: 'sleep 60; echo E2E_BG_OK', run_in_background: true }),
      dynamicTool('call-2', { command: 'npm test' })
    ]
    expect(toolCallCommand(parts, 'call-2')).toBe('npm test')
  })

  it('reads typed tool parts (tool-*) too', () => {
    expect(toolCallCommand([{ type: 'tool-bash', toolCallId: 'call-3', input: { command: 'ls -la' } }], 'call-3')).toBe(
      'ls -la'
    )
  })

  it('returns undefined when the call is missing, carries no command, or has an odd input', () => {
    expect(toolCallCommand([dynamicTool('call-1', { command: 'x' })], 'call-9')).toBeUndefined()
    expect(toolCallCommand([dynamicTool('call-1', { run_in_background: true })], 'call-1')).toBeUndefined()
    expect(toolCallCommand([dynamicTool('call-1', 'not-an-object')], 'call-1')).toBeUndefined()
    expect(toolCallCommand([{ type: 'text', toolCallId: 'call-1', input: { command: 'x' } }], 'call-1')).toBeUndefined()
    expect(toolCallCommand([], 'call-1')).toBeUndefined()
  })

  it('summarizes the command it returns', () => {
    expect(toolCallCommand([dynamicTool('call-1', { command: 'echo   a\n echo b' })], 'call-1')).toBe('echo a echo b')
  })
})

describe('toShellCompletionItem', () => {
  it('carries the command recorded at launch, and omits it when absent', () => {
    const state = {
      id: 'exec-1',
      outputCursor: 3,
      stopReason: 'root_exited',
      cleanup: 'confirmed',
      process: { kind: 'exited', exitCode: 0, signal: null }
    } as never
    const meta = {
      command: 'echo hi',
      cwd: 'C:/work/demo',
      startedAt: 1000,
      completedAt: 2500,
      outputTail: 'hi'
    }
    expect(toShellCompletionItem(state, 'call-1', meta)).toEqual({
      executionId: 'exec-1',
      toolCallId: 'call-1',
      command: 'echo hi',
      cwd: 'C:/work/demo',
      startedAt: 1000,
      completedAt: 2500,
      outputTail: 'hi',
      outputCursor: 3,
      stopReason: 'root_exited',
      cleanup: 'confirmed',
      process: { kind: 'exited', exitCode: 0, signal: null }
    })
    expect(toShellCompletionItem(state, 'call-1').command).toBeUndefined()
    expect(toShellCompletionItem(state, 'call-1', {}).command).toBeUndefined()
    expect('command' in toShellCompletionItem(state, 'call-1', {})).toBe(false)
    expect('startedAt' in toShellCompletionItem(state, 'call-1', { startedAt: 0 })).toBe(true)
  })
})
