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
})
