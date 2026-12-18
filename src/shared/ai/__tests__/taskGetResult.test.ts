import { describe, expect, it } from 'vitest'

import { parseTaskGetResult } from '../taskGetResult'

const task = { id: '7', subject: 'Inspect', status: 'completed', description: 'Check detail' }
const text = 'Task ID: 7\nSubject: Inspect\nStatus: completed\nDescription: Check detail'
const block = { type: 'text', text }
describe('parseTaskGetResult', () => {
  it.each([
    ['Claude SDK', { task }],
    ['Claude text', 'Task #7: Inspect\nStatus: completed\nDescription: Check detail'],
    ['WorkBuddy LF', text],
    ['WorkBuddy CRLF', text.replaceAll('\n', '\r\n')],
    ['string envelope', { output: text }],
    ['typed block', block],
    ['ACP content', [{ type: 'content', content: block }]],
    ['text blocks', [block]]
  ] as const)('reads %s', (_, output) => expect(parseTaskGetResult(output)).toEqual(task))

  it('leaves a whitespace-only WorkBuddy task ID undefined for fallback', () => {
    expect(parseTaskGetResult('Task ID:   \nSubject: Inspect\nStatus: completed')).toStrictEqual({
      id: undefined,
      subject: 'Inspect',
      status: 'completed',
      description: undefined
    })
  })

  it('keeps trailing WorkBuddy fields in the detail', () => {
    const extra = '\nActive Form: Inspecting\nOwner: A\nBlocks: 8\nBlocked By: 1\nMetadata: {}'
    expect(parseTaskGetResult(text + extra)).toEqual({ ...task, description: task.description + extra })
  })
  it.each([
    ['running', 'in_progress'],
    ['paused', 'in_progress'],
    ['in_progress', 'in_progress'],
    ['pending', 'pending'],
    ['failed', 'error'],
    ['killed', 'error'],
    ['stopped', 'error'],
    ['error', 'error']
  ])('maps %s to %s', (status, expected) => {
    expect(parseTaskGetResult({ task: { task_id: 7, subject: 'Inspect', status } })).toMatchObject({
      id: '7',
      status: expected
    })
  })
  it.each([
    { task, isError: true },
    { task: null },
    task,
    JSON.stringify({ task }),
    { task: { title: 'Inspect', status: 'completed' } },
    { task: { ...task, subject: ' ' } },
    { task: { ...task, status: 'deleted' } },
    { task: { ...task, status: 'unknown' } },
    'Task ID: 7\nStatus: completed\nDescription: Team output',
    'Task ID: 7\nOwner: A\nSubject: Inspect\nStatus: completed'
  ])('rejects unsupported result %#', (output) => expect(parseTaskGetResult(output)).toBeUndefined())

  it.each(['#27832', '27832', '#7', '7'])('preserves explicit subject %s across result formats', (subject) => {
    const expected = { ...task, subject }
    expect(parseTaskGetResult({ task: expected })).toEqual(expected)
    expect(parseTaskGetResult(`Task #7: ${subject}\nStatus: completed\nDescription: Check detail`)).toEqual(expected)
    expect(parseTaskGetResult(text.replace('Inspect', subject))).toEqual(expected)
  })

  it('rejects a non-string subject', () => {
    expect(parseTaskGetResult({ task: { ...task, subject: 7 } })).toBeUndefined()
  })
})
