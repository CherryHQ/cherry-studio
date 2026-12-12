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
})
