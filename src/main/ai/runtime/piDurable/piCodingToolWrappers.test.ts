import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type ToolResultMessage
} from '@earendil-works/pi-ai'
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  type EntryRecord,
  type ToolExecutionApi
} from '@earendil-works/pi-durable'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { MemoryStorage } from '@earendil-works/pi-durable/storage/memory'
import {
  createBashTool,
  createEditTool,
  createPowerShellTool,
  createReadTool,
  createWriteTool
} from '@earendil-works/pi-durable/tools'
import { obj } from '@earendil-works/pi-schema'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { projectPiToolCall } from '@cherrystudio/agent-runtime-pi-durable/tools'

import {
  collapseCarriageReturns,
  countLines,
  formatEditDiffOutput,
  observePiShellStreamChunk,
  truncateMiddleOutput,
  wrapPiCodingTools,
  wrapPiEditTool,
  wrapPiReadTool,
  wrapPiShellTool,
  wrapPiWriteTool
} from './piCodingToolWrappers'

async function runHarnessEntries(
  cwd: string,
  tools: ReturnType<typeof wrapPiCodingTools>,
  toolName: string,
  args: Parameters<typeof fauxToolCall>[1]
): Promise<readonly EntryRecord[]> {
  const fake = fauxProvider()
  fake.setResponses([
    fauxAssistantMessage(fauxToolCall(toolName, args), { stopReason: 'toolUse' }),
    fauxAssistantMessage('done')
  ])
  const models = createModels()
  models.setProvider(fake.provider)
  const env = new NodeExecutionEnv({ cwd })
  const registry = createRegistry()
  const extension = defineExtension({ name: 'test-coding', tools })
  registry.install(extension)
  const harness = await Harness.open(new MemoryStorage(), { registry, models, env: () => env }, BACKGROUND_CONTEXT)
  try {
    const conversation = await harness.createConversation(
      {
        ownership: { kind: 'ownerless' },
        agent: {
          extensions: [extension],
          model: { provider: fake.models[0].provider, modelId: fake.models[0].id },
          cwd
        }
      },
      BACKGROUND_CONTEXT
    )
    const submission = await conversation.submit({ type: 'input', content: 'run tool' }, BACKGROUND_CONTEXT)
    harness.resume()
    await submission.wait(BACKGROUND_CONTEXT)
    const entries = await conversation.entries({ order: 'ascending' }, 100, undefined, BACKGROUND_CONTEXT)
    return entries.items
  } finally {
    await harness.close(BACKGROUND_CONTEXT)
    await env.cleanup(BACKGROUND_CONTEXT)
  }
}

async function runHarnessToolCall(
  cwd: string,
  tools: ReturnType<typeof wrapPiCodingTools>,
  toolName: string,
  args: Parameters<typeof fauxToolCall>[1]
): Promise<ToolResultMessage> {
  const entries = await runHarnessEntries(cwd, tools, toolName, args)
  const toolResult = entries
    .flatMap((entry) => entry.model ?? [])
    .find((msg): msg is ToolResultMessage => msg.role === 'toolResult')
  if (!toolResult) throw new Error('Expected a toolResult entry')
  return toolResult
}

function textOf(message: ToolResultMessage): string {
  return message.content
    .filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
}

describe('piCodingToolWrappers', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cherry-pi-wrappers-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  describe('argument aliasing and loud validation', () => {
    it('normalizes read aliases and reports expected parameters when path is missing', () => {
      const read = wrapPiReadTool(createReadTool())
      expect(read.prepareArguments?.({ file_path: 'a.ts', start_line: '10', max_lines: '50' })).toEqual({
        path: 'a.ts',
        offset: 10,
        limit: 50
      })
      // Canonical argument wins when both canonical and alias are provided.
      expect(read.prepareArguments?.({ path: 'real.ts', file_path: 'ignored.ts' })).toEqual({ path: 'real.ts' })
      expect(() => read.prepareArguments?.({ wrong_key: 'a.ts' })).toThrow(
        'read: missing required argument "path". Unknown argument "wrong_key". read takes: path (string, required), offset (first line, 1-based, optional), limit (number of lines, optional).'
      )
    })

    it('normalizes write aliases and reports expected parameters when required args are missing', () => {
      const write = wrapPiWriteTool(createWriteTool())
      expect(write.prepareArguments?.({ filePath: 'out.txt', contents: 'hello' })).toEqual({
        path: 'out.txt',
        content: 'hello'
      })
      expect(() => write.prepareArguments?.({ path: 'out.txt', body: 'hi' })).toThrow(
        'write: missing required argument "content". Unknown argument "body". write takes: path (string, required), content (string, required).'
      )
    })

    it('normalizes edit aliases across top-level pairs, arrays, single objects, and JSON strings', () => {
      const edit = wrapPiEditTool(createEditTool())
      expect(edit.prepareArguments?.({ file_path: 'a.ts', old_string: 'foo', new_string: 'bar' })).toEqual({
        path: 'a.ts',
        edits: [{ oldText: 'foo', newText: 'bar' }]
      })
      expect(
        edit.prepareArguments?.({
          filename: 'a.ts',
          edits: [
            { old_str: 'x', new_str: 'y' },
            { old: 'm', new: 'n' }
          ]
        })
      ).toEqual({
        path: 'a.ts',
        edits: [
          { oldText: 'x', newText: 'y' },
          { oldText: 'm', newText: 'n' }
        ]
      })
      expect(
        edit.prepareArguments?.({
          path: 'a.ts',
          edits: JSON.stringify([{ old_string: 'a', new_string: 'b' }])
        })
      ).toEqual({
        path: 'a.ts',
        edits: [{ oldText: 'a', newText: 'b' }]
      })
      expect(
        edit.prepareArguments?.({
          path: 'a.ts',
          edits: { old_string: 'single', new_string: 'updated' }
        })
      ).toEqual({
        path: 'a.ts',
        edits: [{ oldText: 'single', newText: 'updated' }]
      })
      expect(() => edit.prepareArguments?.({ path: 'a.ts' })).toThrow(
        'edit: missing required argument "edits". edit takes: path (string, required), edits (list of {oldText, newText}, required).'
      )
    })

    it('normalizes shell aliases and respects tool-specific optional parameters', () => {
      const plainBash = wrapPiShellTool(createBashTool())
      expect(plainBash.prepareArguments?.({ cmd: 'echo hi', timeout_seconds: '45' })).toEqual({
        command: 'echo hi',
        timeout: 45
      })
      expect(() => plainBash.prepareArguments?.({ run_in_background: true })).toThrow(
        'bash: missing required argument "command". Unknown argument "run_in_background". bash takes: command (string, required), timeout (seconds, optional).'
      )

      const bgBash = wrapPiShellTool(
        createBashTool({
          background: async () => ({ ok: true, value: { exitCode: 0 } })
        })
      )
      expect(bgBash.prepareArguments?.({ script: 'npm test', runInBackground: true })).toEqual({
        command: 'npm test',
        run_in_background: true
      })
      expect(() => bgBash.prepareArguments?.({ run_in_background: true })).toThrow(
        'bash: missing required argument "command". bash takes: command (string, required), timeout (seconds, optional), run_in_background (boolean, optional).'
      )

      const sandboxedBase = createBashTool()
      const sandboxedBash = wrapPiShellTool({
        ...sandboxedBase,
        parameters: {
          ...sandboxedBase.parameters,
          properties: {
            ...(sandboxedBase.parameters.properties as Record<string, object>),
            dangerouslyDisableSandbox: { type: 'boolean' }
          }
        }
      })
      expect(() => sandboxedBash.prepareArguments?.({ dangerouslyDisableSandbox: true })).toThrow(
        'bash: missing required argument "command". bash takes: command (string, required), timeout (seconds, optional), dangerouslyDisableSandbox (boolean, optional).'
      )

      const pwsh = wrapPiShellTool(createPowerShellTool())
      expect(pwsh.prepareArguments?.({ cmd: 'Get-Date', timeoutSeconds: '10' })).toEqual({
        command: 'Get-Date',
        timeout: 10
      })
      expect(pwsh.description).toContain('keep the start (1/3) and end (2/3)')
    })
  })

  describe('collapseCarriageReturns', () => {
    it('collapses progress bars, strips ANSI escapes, and preserves CRLF line endings', () => {
      expect(collapseCarriageReturns('Downloading 10%\rDownloading 50%\rDownloading 100%\n')).toBe('Downloading 100%\n')
      expect(collapseCarriageReturns('\x1b[2K\r\x1b[32m50%\x1b[0m\r\x1b[32m100%\x1b[0m\n')).toBe('100%\n')
      expect(collapseCarriageReturns('100%\r\x1b[K')).toBe('100%')
      expect(collapseCarriageReturns('line1\r\nline2\r\n')).toBe('line1\nline2\n')
      expect(collapseCarriageReturns('a\tb\n你好🚀\n')).toBe('a\tb\n你好🚀\n')
    })

    it('preserves unterminated payloads followed by merged progress updates or arbitrary CR text', () => {
      const largeJson = JSON.stringify({ payload: 'x'.repeat(28_000), end: 'TAIL_SENTINEL' })
      const curlTail = '100 28034  100 28034    0     0  35.5M      0 --:--:-- --:--:-- --:--:-- 29.7M'
      const mergedLarge = collapseCarriageReturns(
        `${largeJson}\r  0     0    0     0    0     0      0      0 --:--:-- --:--:-- --:--:--     0\r${curlTail}`
      )
      expect(mergedLarge).toContain(largeJson)
      expect(mergedLarge).toContain(curlTail)
      expect(mergedLarge).not.toContain('--:--:--     0')

      const shortJson = '{"ok":true,"pct":"50%"}'
      const mergedShort = collapseCarriageReturns(`${shortJson}\r  0 0 0 0 --:--:--\r${curlTail}`)
      expect(mergedShort).toBe(`${shortJson}\n${curlTail}`)

      // Ambiguous non-progress CR text on a combined stream is preserved instead of silently erased.
      expect(collapseCarriageReturns('first payload\rsecond payload')).toBe('first payload\nsecond payload')
    })
  })

  describe('truncateMiddleOutput', () => {
    it('returns text unchanged when within byte and line limits', () => {
      const result = truncateMiddleOutput('a\nb\nc\n', { maxBytes: 1024, maxLines: 10 })
      expect(result).toEqual({ text: 'a\nb\nc\n', truncated: false })
    })

    it('keeps 1/3 head and 2/3 tail strictly within UTF-8 byte and line limits', () => {
      const lines = Array.from({ length: 120 }, (_, i) => `line-${String(i + 1).padStart(3, '0')}: payload-内容`)
      const input = `${lines.join('\n')}\n`
      const maxBytes = 900
      const maxLines = 15
      const result = truncateMiddleOutput(input, { maxBytes, maxLines, fullPath: '/tmp/out.log' })

      expect(result.truncated).toBe(true)
      expect(Buffer.byteLength(result.text, 'utf8')).toBeLessThanOrEqual(maxBytes)
      expect(countLines(result.text)).toBeLessThanOrEqual(maxLines)
      expect(result.text).toContain('line-001:')
      expect(result.text).toContain('line-120:')
      expect(result.text).toContain('Full output (120 lines): /tmp/out.log')
      // Tail should contain roughly twice as many lines as head.
      const [headPart, tailPart] = result.text.split(/\[\.\.\. .* \.\.\.\]\n/)
      expect(countLines(tailPart)).toBeGreaterThan(countLines(headPart))
    })

    it('handles single oversized line without splitting multi-byte UTF-8 characters', () => {
      const input = '界'.repeat(400)
      const result = truncateMiddleOutput(input, { maxBytes: 300, maxLines: 10 })
      expect(result.truncated).toBe(true)
      expect(Buffer.byteLength(result.text, 'utf8')).toBeLessThanOrEqual(300)
      expect(result.text).not.toContain('\ufffd')
    })

    it('does not duplicate an oversized first line into the tail when a second line exists', () => {
      const firstLine = `START_${'x'.repeat(800)}_END`
      const input = `${firstLine}\nFINAL_LINE\n`
      const result = truncateMiddleOutput(input, { maxBytes: 500, maxLines: 10 })
      expect(result.truncated).toBe(true)
      expect(Buffer.byteLength(result.text, 'utf8')).toBeLessThanOrEqual(500)
      expect(result.text).toContain('START_')
      expect(result.text).toContain('FINAL_LINE')
      expect(result.text.match(/START_/g)).toHaveLength(1)
    })
  })

  describe('formatEditDiffOutput', () => {
    it('truncates very large patches cleanly with a read hint', () => {
      const longPatch = [
        'Index: big.ts',
        '===================================================================',
        '--- big.ts',
        '+++ big.ts',
        '@@ -1,200 +1,200 @@',
        ...Array.from({ length: 200 }, (_, i) => `+const line_${i} = '${'a'.repeat(30)}'`)
      ].join('\n')
      const formatted = formatEditDiffOutput('big.ts', 1, { patch: longPatch })
      expect(formatted).toContain('Edited big.ts (1 replacement). Changed lines (- old, + new):')
      expect(formatted).toContain('@@ -1,200 +1,200 @@')
      expect(formatted).not.toContain('Index: big.ts')
      expect(formatted).toContain('[... diff truncated; read big.ts to see the rest]')
    })

    it('surfaces diffSummary when the patch was omitted for size or line length', () => {
      const formatted = formatEditDiffOutput('min.js', 2, {
        diffTruncated: true,
        diffTruncatedReason: 'line_length',
        diffSummary: '[Diff omitted: line length (20000 chars) exceeds 16384 char limit; file size 1.0MB]'
      })
      expect(formatted).toBe(
        'Edited min.js (2 replacements). [Diff omitted: line length (20000 chars) exceeds 16384 char limit; file size 1.0MB]'
      )
    })
  })

  describe('end-to-end Harness execution', () => {
    it('returns changed lines on edit while preserving details.patch and accepting aliases', async () => {
      const file = path.join(tmpDir, 'sample.ts')
      fs.writeFileSync(file, 'const alpha = 1\nconst beta = 2\nconst gamma = 3\n', 'utf8')

      const result = await runHarnessToolCall(tmpDir, wrapPiCodingTools([createEditTool()]), 'edit', {
        file_path: 'sample.ts',
        old_string: 'const beta = 2',
        new_string: 'const beta = 42'
      })

      expect(result.isError).toBe(false)
      const text = textOf(result)
      expect(text).toContain('Edited sample.ts (1 replacement). Changed lines (- old, + new):')
      expect(text).toContain('-const beta = 2')
      expect(text).toContain('+const beta = 42')
      expect(text).not.toContain('Index: sample.ts')
      expect((result.details as { patch?: string } | undefined)?.patch).toContain('-const beta = 2')
    })

    it('returns line count and UTF-8 byte count on write and accepts aliases', async () => {
      const result = await runHarnessToolCall(tmpDir, wrapPiCodingTools([createWriteTool()]), 'write', {
        file_path: 'note.txt',
        contents: 'hello\n世界\n'
      })

      expect(result.isError).toBe(false)
      expect(textOf(result)).toBe(`Wrote note.txt (2 lines, ${Buffer.byteLength('hello\n世界\n', 'utf8')} bytes).`)
      expect(fs.readFileSync(path.join(tmpDir, 'note.txt'), 'utf8')).toBe('hello\n世界\n')
    })

    it('reads files via aliased path/start_line/max_lines and returns loud errors on missing path', async () => {
      fs.writeFileSync(path.join(tmpDir, 'lines.txt'), 'l1\nl2\nl3\nl4\n', 'utf8')

      const okResult = await runHarnessToolCall(tmpDir, wrapPiCodingTools([createReadTool()]), 'read', {
        file_path: 'lines.txt',
        start_line: '2',
        max_lines: '2'
      })
      expect(okResult.isError).toBe(false)
      expect(textOf(okResult)).toContain('l2\nl3')
      expect(textOf(okResult)).not.toContain('l1')

      const errResult = await runHarnessToolCall(tmpDir, wrapPiCodingTools([createReadTool()]), 'read', {
        target: 'lines.txt'
      })
      expect(errResult.isError).toBe(true)
      expect(textOf(errResult)).toContain('read: missing required argument "path"')
      expect(textOf(errResult)).toContain('Unknown argument "target"')
      expect(textOf(errResult)).toContain('read takes: path (string, required)')
    })

    it('collapses progress bars across chunks and preserves 1/3 head + 2/3 tail for overflowing bash output', async () => {
      const progressBash = wrapPiShellTool(
        createBashTool({
          maxBytes: 1200,
          maxLines: 20,
          background: async (_command, options, context) => {
            options.onOutput?.('step 10%', context, { stream: 'stdout' })
            options.onOutput?.('\rstep 50%\rstep 100%\n', context, { stream: 'stdout' })
            return { ok: true, value: { exitCode: 0 } }
          }
        })
      )
      const progressResult = await runHarnessToolCall(tmpDir, [progressBash], 'bash', {
        cmd: 'download --progress'
      })
      expect(progressResult.isError).toBe(false)
      expect(textOf(progressResult)).toBe('step 100%\n')

      const spillPath = path.join(tmpDir, 'overflow.log')
      const fullOutput = [
        'FIRST_ROOT_CAUSE_ERROR',
        ...Array.from({ length: 120 }, (_, i) => `mid-line-${i + 1}`),
        'FINAL_EXIT_SUMMARY'
      ].join('\n')
      fs.writeFileSync(spillPath, `${fullOutput}\n`, 'utf8')

      const overflowBash = wrapPiShellTool(
        createBashTool({
          maxBytes: 1200,
          maxLines: 20,
          background: async (_command, options, context) => {
            options.onOutput?.(`${fullOutput}\n`, context, { stream: 'stdout' })
            return { ok: true, value: { exitCode: 1, spillPath } }
          }
        })
      )
      const overflowResult = await runHarnessToolCall(tmpDir, [overflowBash], 'bash', {
        command: 'build --all'
      })
      expect(overflowResult.isError).toBe(true)
      const text = textOf(overflowResult)
      expect(text).toContain('FIRST_ROOT_CAUSE_ERROR')
      expect(text).toContain('FINAL_EXIT_SUMMARY')
      expect(text).toContain('omitted (lines')
      expect(text).toContain(`Full output (122 lines): ${spillPath}`)
      expect(text).toContain('Command exited with code 1')
      // Harness must not re-truncate our pre-bounded head+tail output.
      expect(text).not.toContain('truncated to its end')
    })

    it('reads only bounded head and tail slices when a spill file exceeds 4 MiB', async () => {
      const spillPath = path.join(tmpDir, 'huge.log')
      const chunk = `${'m'.repeat(1023)}\n`
      const stream = fs.createWriteStream(spillPath)
      stream.write('HUGE_HEAD_MARKER\n')
      for (let i = 0; i < 4500; i++) stream.write(chunk) // ~4.5 MiB
      stream.write('HUGE_TAIL_MARKER\n')
      await new Promise<void>((resolve, reject) => {
        stream.on('error', reject)
        stream.end(resolve)
      })

      const bash = wrapPiShellTool(
        createBashTool({
          maxBytes: 1500,
          maxLines: 20,
          background: async () => ({ ok: true, value: { exitCode: 0, spillPath } })
        })
      )
      const api = {
        env: { cwd: tmpDir },
        caller: 'model',
        taskId: 'task-1',
        callId: 'call-1',
        output: () => {},
        diagnostic: () => {},
        retainedOutput: () => ({ text: '', truncated: true })
      } as unknown as ToolExecutionApi

      const result = await bash.execute({ command: 'echo huge' }, api, BACKGROUND_CONTEXT)
      expect('kind' in result).toBe(false)
      if ('kind' in result) return
      const text = result.output?.map((item) => (item.type === 'text' ? item.text : '')).join('\n') ?? ''
      expect(text).toContain('HUGE_HEAD_MARKER')
      expect(text).toContain('HUGE_TAIL_MARKER')
      expect(text).toContain(`Full output: ${spillPath}`)
      expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(1500)
      expect(countLines(text)).toBeLessThanOrEqual(20)
    })

    it('preserves unterminated stdout JSON followed by stderr progress updates for direct and nested calls', async () => {
      const part1 = `{"head":"START_JSON","pad":"${'a'.repeat(39_970)}`
      const part2 = `${'b'.repeat(8_030)}","tail":"END_JSON"}`
      const fullJson = part1 + part2
      const progressFrame1 = '\r  0     0    0     0    0     0      0      0 --:--:-- --:--:-- --:--:--     0'
      const progressFrame2 = '\r100 48056  100 48056    0     0  35.5M      0 --:--:-- --:--:-- --:--:-- 29.7M'

      const curlLikeBash = wrapPiShellTool(
        createBashTool({
          background: async (_command, options, context) => {
            observePiShellStreamChunk(part1, 'stdout')
            options.onOutput?.(part1, context, { stream: 'stdout' })
            observePiShellStreamChunk(progressFrame1, 'stderr')
            options.onOutput?.(progressFrame1, context, { stream: 'stderr' })
            observePiShellStreamChunk(part2, 'stdout')
            options.onOutput?.(part2, context, { stream: 'stdout' })
            observePiShellStreamChunk(progressFrame2, 'stderr')
            options.onOutput?.(progressFrame2, context, { stream: 'stderr' })
            return { ok: true, value: { exitCode: 0 } }
          }
        })
      )

      const directResult = await runHarnessToolCall(tmpDir, [curlLikeBash], 'bash', {
        command: 'curl -N http://127.0.0.1/data.json'
      })
      expect(directResult.isError).toBe(false)
      const directText = textOf(directResult)
      expect(directText).toContain(fullJson)
      expect(directText).toContain(progressFrame2.slice(1))
      expect(directText).not.toContain('--:--:--     0')

      // Nested caller (as in codemode) must receive intact SDK structuredOutput without CR loss.
      const mergedPayload = JSON.stringify({ data: 'z'.repeat(27_000), marker: 'NESTED_COMPLETE' })
      const mergedCurlBash = wrapPiShellTool(
        createBashTool({
          background: async (_command, options, context) => {
            const combined = `${mergedPayload}${progressFrame1}${progressFrame2}`
            observePiShellStreamChunk(combined, 'stdout')
            options.onOutput?.(combined, context, { stream: 'stdout' })
            return { ok: true, value: { exitCode: 0 } }
          }
        })
      )
      const nestedCaller = defineTool({
        name: 'nested_runner',
        description: 'Calls bash as a nested tool',
        parameters: obj({}),
        async execute(_args, api, context) {
          const nested = await api.executeTool('bash', { command: 'curl -N file:///data.json 2>&1' }, context, {
            key: 'curl-1'
          })
          const value = nested.structuredOutput as { output: string; truncated: boolean; exitCode: number }
          return {
            output: [
              {
                type: 'text' as const,
                text: JSON.stringify({
                  length: value.output.length,
                  body: value.output.includes(mergedPayload),
                  truncated: value.truncated,
                  exitCode: value.exitCode
                })
              }
            ]
          }
        }
      })

      const nestedResult = await runHarnessToolCall(tmpDir, [mergedCurlBash, nestedCaller], 'nested_runner', {})
      expect(nestedResult.isError).toBe(false)
      const nestedSummary = JSON.parse(textOf(nestedResult)) as {
        length: number
        body: boolean
        truncated: boolean
        exitCode: number
      }
      expect(nestedSummary).toEqual({
        length: expect.any(Number),
        body: true,
        truncated: false,
        exitCode: 0
      })
      expect(nestedSummary.length).toBeGreaterThanOrEqual(mergedPayload.length)
    })

    it('projects completed aliased edit, write, and bash calls while preserving original transcript arguments', async () => {
      fs.writeFileSync(path.join(tmpDir, 'sample.ts'), 'const value = "old"\n', 'utf8')
      const editEntries = await runHarnessEntries(tmpDir, wrapPiCodingTools([createEditTool()]), 'edit', {
        filename: 'sample.ts',
        old_string: '"old"',
        new_string: '"new"'
      })
      const editModels = editEntries.flatMap((entry) => entry.model ?? [])
      const editCall = editModels
        .flatMap((msg) => (msg.role === 'assistant' ? msg.content : []))
        .find((part) => part.type === 'toolCall' && part.name === 'edit')
      const editResult = editModels.find((msg): msg is ToolResultMessage => msg.role === 'toolResult')
      expect(editCall?.type).toBe('toolCall')
      if (!editCall || editCall.type !== 'toolCall' || !editResult) return
      expect(editCall.arguments).toEqual({ filename: 'sample.ts', old_string: '"old"', new_string: '"new"' })
      expect(projectPiToolCall(editCall.name, editCall.arguments, editResult)).toMatchObject({
        kind: 'edit',
        filePath: 'sample.ts',
        oldString: 'const value = "old"',
        newString: 'const value = "new"'
      })

      const writeEntries = await runHarnessEntries(tmpDir, wrapPiCodingTools([createWriteTool()]), 'write', {
        filePath: 'created.ts',
        contents: 'export const x = 1\n'
      })
      const writeModels = writeEntries.flatMap((entry) => entry.model ?? [])
      const writeCall = writeModels
        .flatMap((msg) => (msg.role === 'assistant' ? msg.content : []))
        .find((part) => part.type === 'toolCall' && part.name === 'write')
      const writeResult = writeModels.find((msg): msg is ToolResultMessage => msg.role === 'toolResult')
      expect(writeCall?.type).toBe('toolCall')
      if (!writeCall || writeCall.type !== 'toolCall' || !writeResult) return
      expect(writeCall.arguments).toEqual({ filePath: 'created.ts', contents: 'export const x = 1\n' })
      expect(projectPiToolCall(writeCall.name, writeCall.arguments, writeResult)).toMatchObject({
        kind: 'write',
        filePath: 'created.ts',
        content: 'export const x = 1\n'
      })

      const bashTool = wrapPiShellTool(
        createBashTool({
          background: async (_command, options, context) => {
            options.onOutput?.('done\n', context, { stream: 'stdout' })
            return { ok: true, value: { exitCode: 0 } }
          }
        })
      )
      const bashEntries = await runHarnessEntries(tmpDir, [bashTool], 'bash', { cmd: 'echo done' })
      const bashModels = bashEntries.flatMap((entry) => entry.model ?? [])
      const bashCall = bashModels
        .flatMap((msg) => (msg.role === 'assistant' ? msg.content : []))
        .find((part) => part.type === 'toolCall' && part.name === 'bash')
      const bashResult = bashModels.find((msg): msg is ToolResultMessage => msg.role === 'toolResult')
      expect(bashCall?.type).toBe('toolCall')
      if (!bashCall || bashCall.type !== 'toolCall' || !bashResult) return
      expect(bashCall.arguments).toEqual({ cmd: 'echo done' })
      expect(projectPiToolCall(bashCall.name, bashCall.arguments, bashResult)).toMatchObject({
        kind: 'shell',
        command: 'echo done'
      })
    })
  })
})
