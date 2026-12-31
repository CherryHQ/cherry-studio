import { describe, expect, it, vi } from 'vitest'

import { hasOversizedPatchLine, projectPiToolCall } from '../src/tools'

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

  it.each([
    ['marked', '@@ -1 +1 @@\n-old line\n+new line', true],
    ['long line', '@@ -1 +1 @@\n-' + '“'.repeat(16 * 1024 + 1) + '\n+new line', false],
    ['large patch', '@@ -1 +1 @@\n-old line\n+new line\n' + 'x'.repeat(1024).concat('\n').repeat(512), false]
  ] as const)('falls back to local edits without splitting a %s result', (_name, patch, diffTruncated) => {
    const input = { path: 'file', edits: [{ oldText: 'old', newText: 'new' }] }
    const split = String.prototype.split
    let scanned = false
    const spy = vi.spyOn(String.prototype, 'split').mockImplementation(function (this: string, separator, limit) {
      if (this === patch) scanned = true
      return Reflect.apply(split, this, [separator, limit])
    })
    try {
      const call = projectPiToolCall('edit', input, { details: { patch, diffTruncated } })
      expect(scanned).toBe(false)
      expect(call).toMatchObject({ kind: 'multi_edit', partial: true, edits: [{ oldString: 'old', newString: 'new' }] })
    } finally {
      spy.mockRestore()
    }
  })

  it('excludes only the unified diff marker from the source line limit', () => {
    const line = 'x'.repeat(16384)
    for (const marker of ['-', '+', ' ']) {
      expect(hasOversizedPatchLine(marker + line)).toBe(false)
      expect(hasOversizedPatchLine(marker + line + 'x')).toBe(true)
    }
    expect(hasOversizedPatchLine(line + 'x')).toBe(true)
  })

  const edit = { oldText: 'old', newText: 'new' }
  const truncated = { details: { diffTruncated: true } }
  it.each([edit, JSON.stringify(edit), JSON.stringify([edit])])('projects SDK-repaired edits %j', (edits) => {
    expect(projectPiToolCall('edit', { path: 'file', edits }, truncated)).toMatchObject({
      kind: 'multi_edit',
      partial: true,
      edits: [{ oldString: 'old', newString: 'new' }]
    })
  })

  it('appends the legacy replacement after the requested edits when a completed edit lacks a patch', () => {
    expect(projectPiToolCall('edit', { edits: [edit], oldText: 'x', newText: '' }, 'ok')).toMatchObject({
      kind: 'multi_edit',
      partial: true,
      edits: [
        { oldString: 'old', newString: 'new' },
        { oldString: 'x', newString: '' }
      ]
    })
  })

  it('preserves the proposed edit before approval even when the completed fallback would be omitted', () => {
    const newText = 'line\n'.repeat(14000)
    expect(projectPiToolCall('edit', { edits: [{ oldText: 'before', newText }] })).toMatchObject({
      kind: 'multi_edit',
      edits: [{ oldString: 'before', newString: newText }]
    })
  })

  it('omits oversized arguments even for legacy edits and caps the combined fallback', () => {
    const big = 'x'.repeat(1024 * 1024)
    const replacement = { oldText: big, newText: big + '!' }
    const call = projectPiToolCall('edit', { edits: [replacement] }, truncated)
    expect(Buffer.byteLength(JSON.stringify(call))).toBeLessThan(200)
    expect(call).toMatchObject({ kind: 'multi_edit', edits: [], partial: true })
    const legacy = projectPiToolCall('edit', replacement, truncated)
    expect(legacy).toMatchObject({ kind: 'edit', partial: true })
    expect(legacy).not.toHaveProperty('oldString')
    expect(legacy).not.toHaveProperty('newString')
    const pair = { oldText: 'a'.repeat(16384), newText: 'b'.repeat(16384) }
    expect(projectPiToolCall('edit', { edits: [pair, pair] }, truncated)).toHaveProperty('edits.length', 2)
    expect(projectPiToolCall('edit', { edits: [pair, pair, edit] }, truncated)).toMatchObject({
      edits: [],
      partial: true
    })
    expect(
      projectPiToolCall('edit', { edits: [{ oldText: '-' + pair.oldText, newText: '' }] }, truncated)
    ).toMatchObject({ edits: [], partial: true })
  })

  it('skips JSON parsing for over-budget string arguments', () => {
    const edits = ' '.repeat(128 * 1024) + JSON.stringify(edit)
    const parse = vi.spyOn(JSON, 'parse')
    try {
      const call = projectPiToolCall('edit', { edits }, truncated)
      expect(parse).not.toHaveBeenCalledWith(edits)
      expect(call).toMatchObject({ kind: 'multi_edit', edits: [], partial: true })
    } finally {
      parse.mockRestore()
    }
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

  it('preserves deleted -- and added ++ lines inside single-hunk Pi edit patches', () => {
    const singleMarkerPatch = [
      '--- /repo/query.sql',
      '+++ /repo/query.sql',
      '@@ -1,3 +1,3 @@',
      ' SELECT 1',
      '--- old comment',
      '+++ count',
      ' FROM dual'
    ].join('\n')

    expect(
      projectPiToolCall(
        'edit',
        { path: '/repo/query.sql', oldText: '-- old comment', newText: '++ count' },
        { diff: '...', patch: singleMarkerPatch, firstChangedLine: 2 }
      )
    ).toMatchObject({
      kind: 'edit',
      filePath: '/repo/query.sql',
      oldString: 'SELECT 1\n-- old comment\nFROM dual',
      newString: 'SELECT 1\n++ count\nFROM dual',
      oldStartLine: 1,
      newStartLine: 1
    })
  })

  it('terminates multi-section Pi patches at file headers while preserving -- and ++ lines', () => {
    const multiSectionPatch = [
      'Index: /repo/query.sql',
      '===================================================================',
      '--- /repo/query.sql',
      '+++ /repo/query.sql',
      '@@ -1,3 +1,3 @@',
      ' SELECT 1',
      '--- old comment',
      '+++ count',
      ' FROM dual',
      'Index: /repo/query.sql',
      '===================================================================',
      '--- /repo/query.sql',
      '+++ /repo/query.sql',
      '@@ -10 +10 @@',
      '--- tail',
      '+++ next',
      '--- /repo/query.sql',
      '+++ /repo/query.sql',
      '@@ -20,1 +20,1 @@',
      '-x',
      '+y'
    ].join('\n')

    expect(
      projectPiToolCall(
        'edit',
        {
          path: '/repo/query.sql',
          edits: [
            { oldText: '-- old comment', newText: '++ count' },
            { oldText: '-- tail', newText: '++ next', replaceAll: true },
            { oldText: 'x', newText: 'y' }
          ]
        },
        { diff: '...', patch: multiSectionPatch, firstChangedLine: 2 }
      )
    ).toMatchObject({
      kind: 'multi_edit',
      filePath: '/repo/query.sql',
      edits: [
        {
          oldString: 'SELECT 1\n-- old comment\nFROM dual',
          newString: 'SELECT 1\n++ count\nFROM dual',
          oldStartLine: 1,
          newStartLine: 1
        },
        {
          oldString: '-- tail',
          newString: '++ next',
          oldStartLine: 10,
          newStartLine: 10,
          replaceAll: true
        },
        {
          oldString: 'x',
          newString: 'y',
          oldStartLine: 20,
          newStartLine: 20
        }
      ]
    })
  })

  it('projects aliased read, write, edit, and shell arguments with canonical precedence and without mutating input', () => {
    const readInput = { filename: '/repo/a.ts', start_line: '5', max_lines: '20' }
    expect(projectPiToolCall('read', readInput)).toMatchObject({
      kind: 'read',
      rawName: 'read',
      filePath: '/repo/a.ts',
      offset: 5,
      limit: 20
    })
    expect(readInput).toEqual({ filename: '/repo/a.ts', start_line: '5', max_lines: '20' })

    expect(projectPiToolCall('read', { path: '/repo/canonical.ts', filename: '/repo/ignored.ts' })).toMatchObject({
      kind: 'read',
      filePath: '/repo/canonical.ts'
    })

    const writeInput = { filePath: '/repo/b.ts', contents: 'hello\n' }
    expect(projectPiToolCall('write', writeInput)).toMatchObject({
      kind: 'write',
      rawName: 'write',
      filePath: '/repo/b.ts',
      content: 'hello\n'
    })
    expect(writeInput).toEqual({ filePath: '/repo/b.ts', contents: 'hello\n' })

    const editInput = { filename: '/repo/sample.ts', old_string: 'old', new_string: 'new' }
    expect(
      projectPiToolCall('edit', editInput, {
        details: { patch: '@@ -1,1 +1,1 @@\n-old\n+new\n' }
      })
    ).toMatchObject({
      kind: 'edit',
      rawName: 'edit',
      filePath: '/repo/sample.ts',
      oldString: 'old',
      newString: 'new'
    })
    expect(editInput).toEqual({ filename: '/repo/sample.ts', old_string: 'old', new_string: 'new' })

    expect(
      projectPiToolCall(
        'edit',
        {
          absolute_path: '/repo/c.ts',
          edits: [
            { old_str: 'a', new_str: 'b' },
            { old: 'c', new: 'd' }
          ]
        },
        { details: { diffTruncated: true } }
      )
    ).toMatchObject({
      kind: 'multi_edit',
      filePath: '/repo/c.ts',
      edits: [
        { oldString: 'a', newString: 'b' },
        { oldString: 'c', newString: 'd' }
      ]
    })

    const bashInput = { cmd: 'echo done', timeout_seconds: '30' }
    expect(projectPiToolCall('bash', bashInput)).toMatchObject({
      kind: 'shell',
      rawName: 'bash',
      command: 'echo done',
      timeout: 30
    })
    expect(bashInput).toEqual({ cmd: 'echo done', timeout_seconds: '30' })

    expect(projectPiToolCall('bash', { command: 'real', cmd: 'ignored' })).toMatchObject({
      kind: 'shell',
      command: 'real'
    })
  })
})
