import { describe, expect, it } from 'vitest'

import { getBuiltinToolIcon } from '../builtinToolIcons'

describe('getBuiltinToolIcon', () => {
  it('assigns different icons to the Agent built-in tools', () => {
    expect(getBuiltinToolIcon('Bash')).not.toBe(getBuiltinToolIcon('Read'))
    expect(getBuiltinToolIcon('mcp__gen-ui__render_ui')).not.toBe(getBuiltinToolIcon('mcp__web-search__web_search'))
    expect(getBuiltinToolIcon('mcp__browser')).not.toBe(getBuiltinToolIcon('mcp__computer'))
  })

  it('resolves canonical plugin ids and tool-name aliases', () => {
    expect(getBuiltinToolIcon('mcp__workspace__memory')).toBe(getBuiltinToolIcon('memory'))
    expect(getBuiltinToolIcon('mcp__gen-ui__render_ui')).toBe(getBuiltinToolIcon('render_ui'))
  })

  it('falls back to the category icon and then a generic wrench', () => {
    expect(getBuiltinToolIcon('unknown_plugin_tool', 'media')).toBe(getBuiltinToolIcon('generate_image'))
    expect(getBuiltinToolIcon('unknown_plugin_tool')).toBe(getBuiltinToolIcon(''))
  })
})
