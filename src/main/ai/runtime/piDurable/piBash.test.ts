import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { ToolExecutionApi } from '@earendil-works/pi-durable'
import { createBashTool } from '@earendil-works/pi-durable/tools'
import { Parser } from '@vscode/tree-sitter-wasm'
import { afterEach, describe, expect, it, vi } from 'vitest'

import * as shellGrammar from '@main/ai/utils/shellGrammar'

import { buildPiBashOptions } from './piShell'

async function runBash(command: string, platform: NodeJS.Platform = 'win32', background = false) {
  const launches: string[] = []
  const tool = createBashTool({
    ...buildPiBashOptions(undefined, platform),
    background: async (script, options) => {
      launches.push(script)
      return options.runInBackground
        ? { ok: true, value: { status: 'running', executionId: 'job', outputCursor: 0 } }
        : { ok: true, value: { exitCode: 7 } }
    }
  })
  const api = {
    env: { cwd: process.cwd() },
    taskId: 'task',
    callId: 'call',
    diagnostic: () => {},
    retainedOutput: () => ({ text: '', truncated: false })
  } as unknown as ToolExecutionApi
  const result = await tool.execute({ command, run_in_background: background }, api, BACKGROUND_CONTEXT)
  return { launches, result }
}

describe('Pi Git Bash output on Windows', () => {
  afterEach(() => vi.restoreAllMocks())

  it('does not parse existing null sinks, ordinary words or oversized commands', async () => {
    const initialize = vi.spyOn(shellGrammar, 'initializeCommandParser')
    for (const command of [
      'echo null >/dev/null',
      'echo null >null',
      'echo text >nul.txt',
      'echo >nul # ' + 'x'.repeat(65_536)
    ]) {
      expect((await runBash(command)).launches).toEqual([command])
    }
    expect(initialize).not.toHaveBeenCalled()
  })

  it('passes the original command through if the grammar is unavailable', async () => {
    vi.spyOn(shellGrammar, 'initializeCommandParser').mockRejectedValueOnce(new Error('Missing grammar'))
    expect((await runBash('echo text >nul')).launches).toEqual(['echo text >nul'])
  })

  it('disposes the parser and passes the original command through if parsing throws', async () => {
    const dispose = vi.spyOn(Parser.prototype, 'delete')
    vi.spyOn(Parser.prototype, 'parse').mockImplementationOnce(() => {
      throw new Error('Parser failed')
    })
    expect((await runBash('echo text >nul')).launches).toEqual(['echo text >nul'])
    expect(dispose).toHaveBeenCalledOnce()
  })

  it.each([
    ['> nul', '> /dev/null'],
    ['>> NUL', '>> /dev/null'],
    ['1>nul', '1>/dev/null'],
    ['2>nul', '2>/dev/null'],
    ['2>>nul', '2>>/dev/null'],
    ['>|nul', '>|/dev/null'],
    ['&>nul', '&>/dev/null'],
    ['&>>NuL', '&>>/dev/null']
  ])('discards output redirected with %s without swallowing a command failure', async (redirect, expected) => {
    const { launches, result } = await runBash(`printf test ${redirect}; exit 7`)
    expect(launches).toEqual([`printf test ${expected}; exit 7`])
    expect(result).toMatchObject({ isError: true, structuredOutput: { exitCode: 7 } })
  })

  it('prepares multiple destinations at their original offsets before starting a background command', async () => {
    const { launches, result } = await runBash("echo '你好🍒 > nul' >nul 2>&1 && echo ok 2>>NUL", 'win32', true)
    expect(launches).toEqual(["echo '你好🍒 > nul' >/dev/null 2>&1 && echo ok 2>>/dev/null"])
    expect(result.structuredOutput).toMatchObject({ status: 'running', executionId: 'job' })
  })

  it('leaves quoted text, comments, here-documents, input and other filenames alone', async () => {
    const command = [
      `echo 'a > nul' "nul" mynul > "nul" # > nul`,
      'cat <<EOF',
      '> nul',
      'EOF',
      'cat <nul >nul.txt 2>>nul-backup',
      'printf nul > ./nul'
    ].join('\n')
    expect((await runBash(command)).launches).toEqual([command])
  })

  it.each(['linux', 'darwin'] as const)('keeps nul as an ordinary filename on %s', async (platform) => {
    expect((await runBash('echo text >nul', platform)).launches).toEqual(['echo text >nul'])
  })

  it('keeps an incomplete command intact for Bash to diagnose', async () => {
    const command = 'echo ok >nul; if true; then :'
    expect((await runBash(command)).launches).toEqual([command])
  })
})
