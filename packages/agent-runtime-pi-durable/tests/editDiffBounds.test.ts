import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { defineExtension } from '@earendil-works/pi-durable'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { createEditTool } from '@earendil-works/pi-durable/tools'
import { expect, it, onTestFinished } from 'vitest'

import { conversationId, HistoryFold, pages } from '../src/behavior/history'
import { ContentProjection } from '../src/content'
import { openDurableHarness } from './behaviorHarness'

async function editFile(original: string, calls: { oldText: string; newText: string }[]) {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-edit-'))
  onTestFinished(() => rm(cwd, { recursive: true, force: true }))
  const path = 'minified-sample.html'
  await writeFile(join(cwd, path), original)
  const h = await openDurableHarness(() => {}, [defineExtension({ name: 'editing', tools: [createEditTool()] })], {
    env: () => new NodeExecutionEnv({ cwd })
  })
  const thread = await h.harness.createThread()
  const id = conversationId(thread)
  const before = (await stat(h.storePath)).size
  h.harness.script(thread, [
    ...calls.map((edit) => ({ text: '', toolCalls: [{ name: 'edit', args: { path, edits: [edit] } }] })),
    { text: 'Done' }
  ])
  await h.harness.sendUser(thread, 'Edit')
  await h.harness.settle()
  await h.harness.restart()
  const growth = (await stat(h.storePath)).size - before
  h.harness.script(thread, [{ text: 'Resumed' }])
  await h.harness.sendUser(thread, 'Continue')
  await h.harness.settle()
  const entries = await h
    .native()
    .commit((tx) => pages((cursor) => tx.scanEntries({ conversationId: id, order: 'ascending' }, 256, cursor)), context)
  const messages = entries.flatMap((entry) => entry.model ?? [])
  const results = messages.filter((message) => message.role === 'toolResult')
  expect(h.errors).toEqual([])
  expect(results.length).toBe(calls.length)
  expect(results.every((result) => !result.isError)).toBe(true)
  expect(messages.at(-1)).toMatchObject({ role: 'assistant', content: [{ type: 'text', text: 'Resumed' }] })
  const expected = calls.reduce((text, edit) => text.replace(edit.oldText, edit.newText), original)
  expect((await readFile(join(cwd, path), 'utf8')) === expected).toBe(true)
  return { entries, results, growth, id }
}

it('bounds three consecutive edits of a two-byte 17 MB line in SQLite and resumes the conversation', async () => {
  const line = 'var a="' + 'x'.repeat(8500000) + '“' + 'y'.repeat(8500000) + '";/*TARGET_1*//*TARGET_2*//*TARGET_3*/'
  const original = '<!DOCTYPE html>\n<html>\n<script>\n' + line + '\n</script>\n</html>\n'
  const { entries, results, growth } = await editFile(
    original,
    [1, 2, 3].map((n) => ({ oldText: `/*TARGET_${n}*/`, newText: `/*CHANGE_${n}*/` }))
  )
  expect(growth).toBeLessThan(1024 * 1024)
  expect(Buffer.byteLength(JSON.stringify(entries))).toBeLessThan(64 * 1024)
  for (const result of results) {
    expect(Buffer.byteLength(JSON.stringify(result.details))).toBeLessThan(2048)
    expect(result.details).toMatchObject({
      diffTruncated: true,
      diffTruncatedReason: 'line_length',
      diffSummary: expect.stringContaining('Diff omitted'),
      firstChangedLine: 4,
      maxLineChars: line.length,
      originalBytes: Buffer.byteLength(original)
    })
    expect(result.details).not.toHaveProperty('diff')
    expect(result.details).not.toHaveProperty('patch')
  }
}, 30000)

it('keeps a normal hunk away from a long line and bounds legacy results in both projections', async () => {
  const huge = '“'.repeat(20000)
  const { entries, results, id } = await editFile('one\nold\n3\n4\n5\n6\n' + huge + '\n', [
    { oldText: 'old', newText: 'new' }
  ])
  expect(results[0].details).toMatchObject({
    firstChangedLine: 2,
    patch: expect.stringContaining('@@ -1,6 +1,6 @@\n one\n-old\n+new\n')
  })
  expect(results[0].details).not.toHaveProperty('diff')
  const patch = `@@ -1 +1 @@\n-${huge}\n+${huge}!\n`
  const content = ContentProjection.empty()
  const fold = new HistoryFold(id)
  for (const entry of entries) {
    const legacy = {
      ...entry,
      model: entry.model?.map((message) =>
        message.role === 'toolResult' ? { ...message, details: { diff: huge, patch, firstChangedLine: 1 } } : message
      )
    }
    content.entry(legacy)
    fold.addEntry(legacy)
  }
  const item = fold.history.find((item) => item.kind === 'tool-result')
  expect(item).toBeDefined()
  expect(item).not.toHaveProperty('details')
  const part = content.tool(results[0].toolCallId)?.part
  expect(Buffer.byteLength(JSON.stringify(part))).toBeLessThan(2048)
  expect(part).toMatchObject({
    output: { details: { diffTruncated: true, originalPatchBytes: Buffer.byteLength(patch), firstChangedLine: 1 } }
  })
  const project = (details: Record<string, string>) => content.result({ ...results[0], details })?.part
  const multiline = '中\n'.repeat(70000)
  expect(project({ patch: multiline })).toMatchObject({
    output: { details: { diffTruncatedReason: 'total_size', originalPatchBytes: 280000 } }
  })
  expect(project({ diff: huge })).toMatchObject({
    output: { details: { diffTruncated: true, originalDiffBytes: 60000 } }
  })
  const small = project({ diff: huge, patch: 'short' })
  expect(small).toMatchObject({ output: { details: { patch: 'short' } } })
  expect(small).not.toHaveProperty('output.details.diff')
})

it('omits a patch over the UTF-8 byte budget even when every line fits', async () => {
  const oldText = ('“'.repeat(8000) + '\n').repeat(6)
  const { results } = await editFile(oldText, [{ oldText, newText: oldText.replaceAll('“', '中') }])
  expect(results[0].details).toMatchObject({
    diffTruncated: true,
    diffTruncatedReason: 'total_size',
    firstChangedLine: 1
  })
  expect(results[0].details).not.toHaveProperty('patch')
})

it('checks the merged line after removing a newline and the fourth context line', async () => {
  const half = 'x'.repeat(8192)
  const { results } = await editFile(half + 'A\nB' + half + '\n1\n2\n3\n4\n', [
    { oldText: 'A\nB', newText: 'C' },
    { oldText: '4', newText: 'four' }
  ])
  expect(results.map((result) => result.details)).toMatchObject([
    { diffTruncatedReason: 'line_length', maxLineChars: 16385, firstChangedLine: 1 },
    { diffTruncatedReason: 'line_length', maxLineChars: 16385, firstChangedLine: 5 }
  ])
})
