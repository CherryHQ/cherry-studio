import { describe, expect, it } from 'vitest'

import { projectPiToolCall, unwrapPiMcpToolResult } from '../src/tools'

describe('@cherrystudio/agent-runtime-pi-durable/tools', () => {
  it('projects lowercase Pi tools and multi-edits without altering wire names', () => {
    expect(projectPiToolCall('read', { path: '/repo/a.ts', offset: 1, limit: 10 })).toMatchObject({
      kind: 'read',
      rawName: 'read',
      filePath: '/repo/a.ts'
    })
    expect(
      projectPiToolCall('edit', {
        path: '/repo/a.ts',
        edits: [{ oldText: 'a', newText: 'b' }]
      })
    ).toMatchObject({
      kind: 'multi_edit',
      rawName: 'edit',
      filePath: '/repo/a.ts',
      edits: [{ oldString: 'a', newString: 'b' }]
    })
    expect(projectPiToolCall('codemode', { code: 'return 1', description: 'Run script' })).toMatchObject({
      kind: 'custom',
      customType: 'pi:codemode',
      fallback: { kind: 'generic', title: 'Run script', category: 'shell' }
    })
    expect(
      projectPiToolCall('message_subagent', { id: 'child-1', message: 'Continue inspection' }, 'Delivered')
    ).toMatchObject({
      kind: 'subagent_control',
      rawName: 'message_subagent',
      action: 'message',
      targetIds: ['child-1'],
      message: 'Continue inspection',
      output: 'Delivered'
    })
    expect(projectPiToolCall('stop_subagent', { id: 'child-1' }, 'Stopped')).toMatchObject({
      kind: 'subagent_control',
      rawName: 'stop_subagent',
      action: 'stop',
      targetIds: ['child-1'],
      output: 'Stopped'
    })
  })

  it('unwraps Pi MCP structuredContent and bare content arrays', () => {
    expect(unwrapPiMcpToolResult({ structuredContent: { ok: true } })).toEqual({ ok: true })
    expect(unwrapPiMcpToolResult([{ type: 'text', text: 'hi' }])).toEqual({
      content: [{ type: 'text', text: 'hi' }]
    })
  })

  it('extracts 1-based hunk line offsets from Pi EditToolDetails.patch and ignores error outputs', () => {
    const singlePatch = [
      'Index: /repo/a.ts',
      '===================================================================',
      '--- /repo/a.ts',
      '+++ /repo/a.ts',
      '@@ -40,3 +40,3 @@',
      ' const keep = true',
      '-const x = 1',
      '+const x = 2',
      '\\ No newline at end of file'
    ].join('\n')

    expect(
      projectPiToolCall(
        'edit',
        { path: '/repo/a.ts', edits: [{ oldText: 'const x = 1', newText: 'const x = 2' }] },
        {
          content: [{ type: 'text', text: 'Successfully replaced 1 block(s) in /repo/a.ts.' }],
          details: { diff: '...', patch: singlePatch, firstChangedLine: 41 }
        }
      )
    ).toMatchObject({
      kind: 'multi_edit',
      filePath: '/repo/a.ts',
      edits: [
        {
          oldString: 'const keep = true\nconst x = 1',
          newString: 'const keep = true\nconst x = 2',
          oldStartLine: 40,
          newStartLine: 40
        }
      ]
    })

    const multiPatch = [
      '--- /repo/b.ts',
      '+++ /repo/b.ts',
      '@@ -5,2 +5,3 @@',
      '+// header',
      ' const first = 1',
      ' const second = 2',
      '@@ -25,2 +26,2 @@',
      '-const tail = 1',
      '+const tail = 9',
      ' export { tail }'
    ].join('\n')

    expect(
      projectPiToolCall(
        'edit',
        {
          path: '/repo/b.ts',
          edits: [
            { oldText: 'const first = 1', newText: '// header\nconst first = 1' },
            { oldText: 'const tail = 1', newText: 'const tail = 9' }
          ]
        },
        { diff: '...', patch: multiPatch, firstChangedLine: 5 }
      )
    ).toMatchObject({
      kind: 'multi_edit',
      filePath: '/repo/b.ts',
      edits: [
        {
          oldString: 'const first = 1\nconst second = 2',
          newString: '// header\nconst first = 1\nconst second = 2',
          oldStartLine: 5,
          newStartLine: 5
        },
        {
          oldString: 'const tail = 1\nexport { tail }',
          newString: 'const tail = 9\nexport { tail }',
          oldStartLine: 25,
          newStartLine: 26
        }
      ]
    })

    const errorProjection = projectPiToolCall(
      'edit',
      { path: '/repo/a.ts', oldText: 'old', newText: 'new' },
      {
        isError: true,
        content: [{ type: 'text', text: 'Failed' }],
        details: { patch: singlePatch }
      }
    )
    expect(errorProjection).toMatchObject({
      kind: 'edit',
      filePath: '/repo/a.ts',
      oldString: 'old',
      newString: 'new'
    })
    expect((errorProjection as { oldStartLine?: number }).oldStartLine).toBeUndefined()
  })
})
