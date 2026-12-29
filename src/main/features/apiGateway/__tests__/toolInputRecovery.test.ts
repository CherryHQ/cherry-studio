import { defineTool } from '@earendil-works/pi-durable'
import { arr, obj, opt, str } from '@earendil-works/pi-schema'
import { createTestSession, finish, gatewayModel, scriptedModel, textParts } from '@test-helpers/piGateway'
import { describe, expect, it } from 'vitest'

describe('client tool validation through the gateway', () => {
  it.each(['invalid-schema', 'unknown-tool'])('lets Pi reject and correct %s without executing it', async (failure) => {
    const executed: unknown[] = []
    const tool = defineTool({
      name: 'read_file',
      description: 'Read a file',
      parameters: obj({ path: str() }),
      async execute(args) {
        executed.push(args)
        return { output: [{ type: 'text', text: 'file contents' }] }
      }
    })
    const { model } = scriptedModel([
      [
        {
          type: 'tool-call',
          toolCallId: 'invalid-call',
          toolName: failure === 'unknown-tool' ? 'missing_tool' : 'read_file',
          input: '{"path":{"nested":true}}'
        },
        finish('tool-calls')
      ],
      [
        { type: 'tool-call', toolCallId: 'corrected-call', toolName: 'read_file', input: '{"path":"README.md"}' },
        finish('tool-calls')
      ],
      [...textParts('answer', 'recovered'), finish('stop')]
    ])
    const { upstream, requests } = gatewayModel(model)
    const { archive, prompt } = await createTestSession({ port: upstream, tools: [tool] })

    const result = await prompt('Read the file')
    const archived = await archive()

    expect(executed).toEqual([{ path: 'README.md' }])
    expect(requests).toHaveLength(3)
    expect(archived.messages.flatMap((message) => message.parts)).toContainEqual(
      expect.objectContaining({ type: 'dynamic-tool', toolCallId: 'invalid-call', state: 'output-error' })
    )
    expect(requests[1].messages).toContainEqual(
      expect.objectContaining({
        role: 'tool',
        content: expect.arrayContaining([
          expect.objectContaining({
            toolCallId: 'invalid-call',
            output: expect.objectContaining({
              value: expect.stringContaining(
                failure === 'unknown-tool' ? 'Tool missing_tool is not available' : 'expected string, got object'
              )
            })
          })
        ])
      })
    )
    expect(result?.outcome).toBe('completed')
    expect(archived.messages.findLast((message) => message.role === 'assistant')?.parts).toMatchObject([
      { type: 'text', text: 'recovered' }
    ])
  })
  it.each(['null', '[]', '[1,2]', 'false', '"Beijing"', '""', '{', '{}'])(
    'executes only valid optional tool input from the gateway: %s',
    async (input) => {
      const executed: unknown[] = []
      const tool = defineTool({
        name: 'optional_tool',
        description: 'Accepts an optional path',
        parameters: obj({ path: opt(str()) }),
        async execute(args) {
          executed.push(args)
          return { output: [{ type: 'text', text: 'done' }] }
        }
      })
      const { model } = scriptedModel([
        [{ type: 'tool-call', toolCallId: 'call', toolName: 'optional_tool', input }, finish('tool-calls')],
        [...textParts('t', 'complete'), finish('stop')]
      ])
      const { archive, prompt } = await createTestSession({ port: gatewayModel(model).upstream, tools: [tool] })
      const result = await prompt('use the optional tool')
      const archived = await archive()
      if (input === '{}') {
        expect(executed).toEqual([{}])
        expect(archived.messages.findLast((message) => message.role === 'assistant')?.parts).toMatchObject([
          { type: 'text', text: 'complete' }
        ])
      } else {
        expect(executed).toEqual([])
        expect(result?.outcome).toBe('completed')
        expect(archived.messages.flatMap((message) => message.parts)).toContainEqual(
          expect.objectContaining({ type: 'dynamic-tool', toolCallId: 'call', state: 'output-error' })
        )
        expect(archived.messages.findLast((message) => message.role === 'assistant')?.parts).toMatchObject([
          { type: 'text', text: 'complete' }
        ])
      }
    }
  )

  it.each(['[1,2]', '"Beijing"'])('recovers when streamed tool call arguments are %s', async (rawArgs) => {
    const executed: unknown[] = []
    const tool = defineTool({
      name: 'weather',
      description: 'Get weather',
      parameters: obj({ city: str() }),
      async execute(args) {
        executed.push(args)
        return { output: [{ type: 'text', text: 'sunny' }] }
      }
    })
    const { model } = scriptedModel([
      [
        { type: 'tool-input-start', id: 'call_non_obj', toolName: 'weather' },
        { type: 'tool-input-delta', id: 'call_non_obj', delta: rawArgs },
        { type: 'tool-input-end', id: 'call_non_obj' },
        { type: 'tool-call', toolCallId: 'call_non_obj', toolName: 'weather', input: rawArgs },
        finish('tool-calls')
      ],
      [
        { type: 'tool-call', toolCallId: 'call_fixed', toolName: 'weather', input: '{"city":"Beijing"}' },
        finish('tool-calls')
      ],
      [...textParts('answer', 'recovered'), finish('stop')]
    ])
    const { upstream, requests } = gatewayModel(model)
    const { archive, prompt } = await createTestSession({ port: upstream, tools: [tool] })

    const result = await prompt('Weather in Beijing')
    const archived = await archive()

    expect(executed).toEqual([{ city: 'Beijing' }])
    expect(requests).toHaveLength(3)
    expect(archived.messages.flatMap((message) => message.parts)).toContainEqual(
      expect.objectContaining({ type: 'dynamic-tool', toolCallId: 'call_non_obj', state: 'output-error' })
    )
    expect(requests[1].messages).toContainEqual(
      expect.objectContaining({
        role: 'tool',
        content: expect.arrayContaining([
          expect.objectContaining({
            toolCallId: 'call_non_obj',
            output: expect.objectContaining({
              value: expect.stringMatching(
                new RegExp(
                  `Invalid arguments for tool "weather"[\\s\\S]*Tool arguments must be a JSON object[\\s\\S]*${rawArgs.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`
                )
              )
            })
          })
        ])
      })
    )
    expect(result?.outcome).toBe('completed')
    expect(archived.messages.findLast((message) => message.role === 'assistant')?.parts).toMatchObject([
      { type: 'text', text: 'recovered' }
    ])
  })

  it('recovers when streamed tool call arguments are missing a closing brace', async () => {
    const executed: unknown[] = []
    const tool = defineTool({
      name: 'read',
      description: 'Read a file',
      parameters: obj({ path: str(), intent: opt(str()) }),
      async execute(args) {
        executed.push(args)
        return { output: [{ type: 'text', text: 'image loaded' }] }
      }
    })
    const truncatedArgs = '{"path": "/tmp/az_ax2.png", "intent": "确认辅助功能列表中 Cherry Studio 的开关状态"'
    const { model } = scriptedModel([
      [
        { type: 'tool-input-start', id: 'call_bad_json', toolName: 'read' },
        { type: 'tool-input-delta', id: 'call_bad_json', delta: '{"path": "/tmp/az_ax2.png",' },
        {
          type: 'tool-input-delta',
          id: 'call_bad_json',
          delta: ' "intent": "确认辅助功能列表中 Cherry Studio 的开关状态"'
        },
        { type: 'tool-input-end', id: 'call_bad_json' },
        { type: 'tool-call', toolCallId: 'call_bad_json', toolName: 'read', input: truncatedArgs },
        finish('tool-calls')
      ],
      [
        { type: 'tool-call', toolCallId: 'call_fixed', toolName: 'read', input: '{"path":"/tmp/az_ax2.png"}' },
        finish('tool-calls')
      ],
      [...textParts('answer', 'recovered'), finish('stop')]
    ])
    const { upstream, requests } = gatewayModel(model)
    const { archive, prompt } = await createTestSession({ port: upstream, tools: [tool] })

    const result = await prompt('Read the screenshot')
    const archived = await archive()

    expect(executed).toEqual([{ path: '/tmp/az_ax2.png' }])
    expect(requests).toHaveLength(3)
    expect(archived.messages.flatMap((message) => message.parts)).toContainEqual(
      expect.objectContaining({ type: 'dynamic-tool', toolCallId: 'call_bad_json', state: 'output-error' })
    )
    expect(requests[1].messages).toContainEqual(
      expect.objectContaining({
        role: 'tool',
        content: expect.arrayContaining([
          expect.objectContaining({
            toolCallId: 'call_bad_json',
            output: expect.objectContaining({
              value: expect.stringMatching(
                /Invalid arguments for tool "read"[\s\S]*Expected ',' or '}' after property value in JSON at position 69[\s\S]*"intent": "确认辅助功能列表中 Cherry Studio 的开关状态"/
              )
            })
          })
        ])
      })
    )
    expect(result?.outcome).toBe('completed')
    expect(archived.messages.findLast((message) => message.role === 'assistant')?.parts).toMatchObject([
      { type: 'text', text: 'recovered' }
    ])
  })

  it('recovers when streamed edit arguments truncate inside oldText (#26543)', async () => {
    const executed: unknown[] = []
    const tool = defineTool({
      name: 'edit',
      description: 'Edit a file',
      parameters: obj({ path: str(), edits: arr(obj({ oldText: str(), newText: str() })) }),
      async execute(args) {
        executed.push(args)
        return { output: [{ type: 'text', text: 'edited' }] }
      }
    })
    const truncatedArgs =
      '{"path": "src/app.py", "edits": [{"newText": "        nums.append(ORDER.index(k)+1)\\n    return \\"[\\"", "oldText": "        nums.append(ORDER.ind'
    const { model } = scriptedModel([
      [
        { type: 'tool-input-start', id: 'call_bad_edit', toolName: 'edit' },
        { type: 'tool-input-delta', id: 'call_bad_edit', delta: '{"path": "src/app.py", "edits": [' },
        {
          type: 'tool-input-delta',
          id: 'call_bad_edit',
          delta:
            '{"newText": "        nums.append(ORDER.index(k)+1)\\n    return \\"[\\"", "oldText": "        nums.append(ORDER.ind'
        },
        { type: 'tool-input-end', id: 'call_bad_edit' },
        { type: 'tool-call', toolCallId: 'call_bad_edit', toolName: 'edit', input: truncatedArgs },
        finish('tool-calls')
      ],
      [
        {
          type: 'tool-call',
          toolCallId: 'call_fixed_edit',
          toolName: 'edit',
          input: '{"path":"src/app.py","edits":[{"oldText":"old","newText":"new"}]}'
        },
        finish('tool-calls')
      ],
      [...textParts('answer', 'recovered'), finish('stop')]
    ])
    const { upstream, requests } = gatewayModel(model)
    const { archive, prompt } = await createTestSession({ port: upstream, tools: [tool] })

    const result = await prompt('Apply the edit')
    const archived = await archive()

    expect(executed).toEqual([{ path: 'src/app.py', edits: [{ oldText: 'old', newText: 'new' }] }])
    expect(requests).toHaveLength(3)
    expect(archived.messages.flatMap((message) => message.parts)).toContainEqual(
      expect.objectContaining({ type: 'dynamic-tool', toolCallId: 'call_bad_edit', state: 'output-error' })
    )
    expect(requests[1].messages).toContainEqual(
      expect.objectContaining({
        role: 'tool',
        content: expect.arrayContaining([
          expect.objectContaining({
            toolCallId: 'call_bad_edit',
            output: expect.objectContaining({
              value: expect.stringMatching(/Invalid arguments for tool "edit"[\s\S]*oldText/)
            })
          })
        ])
      })
    )
    expect(result?.outcome).toBe('completed')
    expect(archived.messages.findLast((message) => message.role === 'assistant')?.parts).toMatchObject([
      { type: 'text', text: 'recovered' }
    ])
  })
})
