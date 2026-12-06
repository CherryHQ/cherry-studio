import type { ToolExecutionOptions } from 'ai'
import { describe, expect, it } from 'vitest'

import { createGenUiToolEntry } from '../GenUiTool'

const options = { toolCallId: 'call-1', messages: [] } as ToolExecutionOptions
const { tool } = createGenUiToolEntry()

describe('render_ui (Assistant)', () => {
  // Catches a broken structure reported as rendered, which leaves the model unaware that the UI is missing.
  it('fails with the structural issues so the model can call again', async () => {
    const elements = [{ id: 'root', type: 'Stack', props: {}, children: ['missing'] }]
    await expect(tool.execute!({ elements }, options)).rejects.toThrow(
      /The UI was not rendered\. Fix these issues and call render_ui again:\n- .*missing child "missing"/
    )
  })

  it('tells the model the UI is visible instead of echoing it back', async () => {
    const input = { elements: [{ id: 't', type: 'Text', props: { text: 'Hi' } }] }
    const output = await tool.execute!(input, options)
    expect(await tool.toModelOutput!({ toolCallId: 'call-1', input, output })).toEqual({
      type: 'text',
      value: expect.stringContaining('The UI is now visible to the user.')
    })
  })
})
