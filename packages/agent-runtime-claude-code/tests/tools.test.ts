import { describe, expect, it } from 'vitest'

import { projectClaudeToolCall } from '../src/tools'

describe('@cherrystudio/agent-runtime-claude-code/tools', () => {
  it('maps core tools and Tier 3 bespoke tools with generic fallback', () => {
    expect(projectClaudeToolCall('Edit', { file_path: '/repo/a.ts', old_string: 'x', new_string: 'y' })).toMatchObject({
      kind: 'edit',
      filePath: '/repo/a.ts',
      oldString: 'x',
      newString: 'y'
    })

    expect(
      projectClaudeToolCall('NotebookEdit', { notebook_path: '/repo/nb.ipynb', new_source: 'print(1)' })
    ).toMatchObject({
      kind: 'custom',
      customType: 'claude:notebook_edit',
      fallback: {
        kind: 'generic',
        writtenPaths: ['/repo/nb.ipynb']
      }
    })

    expect(
      projectClaudeToolCall(
        'SendMessage',
        { to: 'worker-1', message: 'Check edge cases', summary: 'Follow up worker' },
        'Sent'
      )
    ).toMatchObject({
      kind: 'subagent_control',
      rawName: 'SendMessage',
      action: 'message',
      title: 'Follow up worker',
      targetIds: ['worker-1'],
      targetLabel: 'worker-1',
      message: 'Check edge cases',
      output: 'Sent'
    })
  })

  it('extracts 1-based hunk line offsets from Claude FileEditOutput.structuredPatch', () => {
    expect(
      projectClaudeToolCall(
        'Edit',
        { file_path: '/repo/a.ts', old_string: 'const x = 1', new_string: 'const x = 2' },
        {
          filePath: '/repo/a.ts',
          oldString: 'const x = 1',
          newString: 'const x = 2',
          structuredPatch: [
            {
              oldStart: 42,
              oldLines: 3,
              newStart: 42,
              newLines: 3,
              lines: [' const keep = true', '-const x = 1', '+const x = 2', ' export { x }']
            }
          ]
        }
      )
    ).toMatchObject({
      kind: 'edit',
      filePath: '/repo/a.ts',
      oldString: 'const keep = true\nconst x = 1\nexport { x }',
      newString: 'const keep = true\nconst x = 2\nexport { x }',
      oldStartLine: 42,
      newStartLine: 42
    })

    expect(
      projectClaudeToolCall(
        'Edit',
        { file_path: '/repo/b.ts', old_string: 'v1', new_string: 'v2', replace_all: true },
        {
          structuredPatch: [
            { oldStart: 3, oldLines: 2, newStart: 3, newLines: 2, lines: ['-const a = v1', '+const a = v2'] },
            { oldStart: 30, oldLines: 2, newStart: 30, newLines: 2, lines: ['-const b = v1', '+const b = v2'] }
          ]
        }
      )
    ).toMatchObject({
      kind: 'multi_edit',
      filePath: '/repo/b.ts',
      edits: [
        { oldString: 'const a = v1', newString: 'const a = v2', oldStartLine: 3, newStartLine: 3, replaceAll: true },
        { oldString: 'const b = v1', newString: 'const b = v2', oldStartLine: 30, newStartLine: 30, replaceAll: true }
      ]
    })

    const stringOutputFallback = projectClaudeToolCall(
      'Edit',
      { file_path: '/repo/c.ts', old_string: 'old', new_string: 'new' },
      'The file /repo/c.ts has been updated.'
    )
    expect(stringOutputFallback).toMatchObject({
      kind: 'edit',
      filePath: '/repo/c.ts',
      oldString: 'old',
      newString: 'new'
    })
    expect((stringOutputFallback as { oldStartLine?: number }).oldStartLine).toBeUndefined()
  })

  it('preserves explicit recommended flags on AskUserQuestion options', () => {
    expect(
      projectClaudeToolCall('AskUserQuestion', {
        questions: [
          {
            question: 'Which option?',
            header: 'Option',
            multiSelect: false,
            options: [
              { label: 'Option A', description: 'First', recommended: true },
              { label: 'Option B', description: 'Second', isRecommended: true },
              { label: 'Option C', description: 'Third', is_recommended: true },
              { label: 'Option D', description: 'Fourth' }
            ]
          }
        ]
      })
    ).toEqual({
      kind: 'ask_user_question',
      rawName: 'AskUserQuestion',
      questions: [
        {
          question: 'Which option?',
          header: 'Option',
          multiSelect: false,
          options: [
            { label: 'Option A', description: 'First', recommended: true },
            { label: 'Option B', description: 'Second', recommended: true },
            { label: 'Option C', description: 'Third', recommended: true },
            { label: 'Option D', description: 'Fourth' }
          ]
        }
      ]
    })
  })
})
