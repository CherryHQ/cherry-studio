import { describe, expect, it } from 'vitest'

import { readGenUi, resolveGenUiForm } from '../src'

function view(elements: unknown[]) {
  const built = readGenUi({ elements })
  if (!built) throw new Error('Nothing renders')
  return built
}

describe('lenient reading', () => {
  it('fills defaults and keeps the written values', () => {
    const { nodes } = view([{ id: 'a', type: 'Stack', props: { gap: 'lg' }, children: [] }])
    expect(nodes.a).toEqual({ id: 'a', type: 'Stack', props: { direction: 'vertical', gap: 'lg' }, children: [] })
  })

  it('ignores unknown props and replaces unknown or invalid optional tokens', () => {
    const { nodes } = view([
      { id: 'a', type: 'Badge', props: { label: 'New', tone: 'purple', glow: true } },
      { id: 'b', type: 'Text', props: { text: 'Hi', weight: 'black', align: 3 } }
    ])
    expect(nodes.a.props).toEqual({ label: 'New', tone: 'neutral' })
    expect(nodes.b.props).toEqual({ text: 'Hi', variant: 'body', tone: 'default' })
  })

  it('drops invalid nested items and keeps the rest', () => {
    const { nodes } = view([
      {
        id: 't',
        type: 'Table',
        props: {
          columns: [{ key: 'a', label: 'A', align: 'middle' }, { key: 'b' }],
          rows: [{ a: 1, b: true }]
        }
      }
    ])
    expect(nodes.t.props).toEqual({ columns: [{ key: 'a', label: 'A' }], cells: [[1]] })
  })

  it('renders the children of an unknown container in place and skips an unknown leaf', () => {
    const built = view([
      { id: 'root', type: 'Stack', props: {}, children: ['future', 'video', 'after'] },
      { id: 'future', type: 'Carousel', props: { speed: 'fast' }, children: ['one', 'two'] },
      { id: 'one', type: 'Text', props: { text: 'One' } },
      { id: 'two', type: 'Text', props: { text: 'Two' } },
      { id: 'video', type: 'Video', props: { src: 'clip.mp4' } },
      { id: 'after', type: 'Divider', props: {} }
    ])
    expect(built.root).toBe('root')
    expect(built.nodes.root.children).toEqual(['one', 'two', 'after'])
    expect(Object.keys(built.nodes).sort()).toEqual(['after', 'one', 'root', 'two'])
  })

  it('treats a known element it cannot read like an unknown one', () => {
    const built = view([
      { id: 'grid', type: 'Grid', props: { columns: 6 }, children: ['text'] },
      { id: 'text', type: 'Text', props: { text: 'Still here' } },
      { id: 'bad', type: 'Metric', props: { label: 'No value' } }
    ])
    expect(built.root).toBe('text')
    expect(Object.keys(built.nodes)).toEqual(['text'])
  })

  // Icon names only grow, so an older reader meets names it cannot draw.
  it('skips an Icon whose name it does not know and keeps its neighbors', () => {
    const built = view([
      { id: 'row', type: 'Stack', props: { direction: 'horizontal' }, children: ['icon', 'text'] },
      { id: 'icon', type: 'Icon', props: { name: 'parachute' } },
      { id: 'text', type: 'Text', props: { text: 'Skydiving' } }
    ])
    expect(built.nodes.row.children).toEqual(['text'])
  })

  it('keeps a Button whose action it does not recognize', () => {
    const { nodes } = view([{ id: 'b', type: 'Button', props: { label: 'Open', action: { url: 'x' } } }])
    expect(nodes.b.props).toEqual({ label: 'Open', variant: 'primary' })
  })

  it('renders each element once, even when listed twice or nested inside itself', () => {
    const built = view([
      { id: 'root', type: 'Stack', props: {}, children: ['a', 'a'] },
      { id: 'a', type: 'Card', props: {}, children: ['b'] },
      { id: 'b', type: 'Stack', props: {}, children: ['a'] }
    ])
    expect(built.nodes.root.children).toEqual(['a'])
    expect(built.nodes.b.children).toEqual([])
  })

  it('keeps only Tab children in Tabs', () => {
    const { nodes } = view([
      { id: 'tabs', type: 'Tabs', props: {}, children: ['one', 'text'] },
      { id: 'one', type: 'Tab', props: { label: 'One' } },
      { id: 'text', type: 'Text', props: { text: 'Stray' } }
    ])
    expect(nodes.tabs.children).toEqual(['one'])
  })

  it('prunes dropped non-Tab subtrees from elements and fields so Buttons stay sendable and loose-form Card wrapping is preserved', () => {
    const built = view([
      { id: 'tabs', type: 'Tabs', props: {}, children: ['one', 'strayCard'] },
      { id: 'one', type: 'Tab', props: { label: 'One' }, children: ['go'] },
      { id: 'go', type: 'Button', props: { label: 'Go', message: 'Continue' } },
      { id: 'strayCard', type: 'Card', props: {}, children: ['secret'] },
      { id: 'secret', type: 'Input', props: { name: 'secret', required: true } },
      { id: 'note', type: 'Input', props: { name: 'note' } }
    ])
    expect(built.nodes.tabs.children).toEqual(['one'])
    expect('strayCard' in built.nodes).toBe(false)
    expect('secret' in built.nodes).toBe(false)
    expect([...built.fields.keys()]).toEqual(['note'])
    expect(resolveGenUiForm(built, new Map()).buttons.get('go')?.message).toBe('Continue')
    expect(built.nodes[built.root].type).toBe('Card')
  })

  it('prunes non-Tab children promoted through an unreadable Tab and avoids spurious Card wrapping', () => {
    const built = view([
      { id: 'tabs', type: 'Tabs', props: {}, children: ['one', 'streamingTab'] },
      { id: 'one', type: 'Tab', props: { label: 'One' }, children: ['text'] },
      { id: 'text', type: 'Text', props: { text: 'Visible' } },
      { id: 'streamingTab', type: 'Tab', props: {}, children: ['hiddenField'] },
      { id: 'hiddenField', type: 'Input', props: { name: 'hidden', required: true } }
    ])
    expect(built.root).toBe('tabs')
    expect(Object.keys(built.nodes).sort()).toEqual(['one', 'tabs', 'text'])
    expect(built.fields.size).toBe(0)
  })

  it('does not let a dropped non-Tab field shadow a rendered field of the same name', () => {
    const built = view([
      { id: 'tabs', type: 'Tabs', props: {}, children: ['strayInput', 'one'] },
      { id: 'strayInput', type: 'Input', props: { name: 'city', required: true, defaultValue: 'Wrong' } },
      { id: 'one', type: 'Tab', props: { label: 'One' }, children: ['realInput'] },
      { id: 'realInput', type: 'Input', props: { name: 'city', defaultValue: 'Kyoto' } }
    ])
    expect('strayInput' in built.nodes).toBe(false)
    expect(built.fields.get('city')?.id).toBe('realInput')
    expect(resolveGenUiForm(built, new Map()).values.get('city')).toBe('Kyoto')
  })

  it('preserves a valid Tab promoted through an unknown wrapper inside Tabs', () => {
    const built = view([
      { id: 'tabs', type: 'Tabs', props: {}, children: ['wrapper'] },
      { id: 'wrapper', type: 'FutureGroup', props: {}, children: ['one'] },
      { id: 'one', type: 'Tab', props: { label: 'One' }, children: ['city'] },
      { id: 'city', type: 'Input', props: { name: 'city' } }
    ])
    expect(built.nodes.tabs.children).toEqual(['one'])
    expect('one' in built.nodes).toBe(true)
    expect('city' in built.nodes).toBe(true)
    expect([...built.fields.keys()]).toEqual(['city'])
  })
})

describe('tree shape', () => {
  it('wraps several top-level elements in a Stack', () => {
    const built = view([
      { id: 'a', type: 'Text', props: { text: 'A' } },
      { id: 'b', type: 'Divider', props: {} }
    ])
    expect(built.nodes[built.root]).toEqual({
      id: '$root',
      type: 'Stack',
      props: { direction: 'vertical', gap: 'md' },
      children: ['a', 'b']
    })
  })

  it('wraps a form without a Card in one, and leaves a carded form alone', () => {
    const loose = view([{ id: 'name', type: 'Input', props: { name: 'name' } }])
    expect(loose.nodes[loose.root]).toMatchObject({ type: 'Card', props: { padding: 'md' }, children: ['name'] })
    const carded = view([
      { id: 'card', type: 'Card', props: {}, children: ['name'] },
      { id: 'name', type: 'Input', props: { name: 'name' } }
    ])
    expect(carded.root).toBe('card')
  })

  it('picks a synthetic root ID no element uses', () => {
    const built = view([
      { id: '$root', type: 'Text', props: { text: 'A' } },
      { id: 'b', type: 'Text', props: { text: 'B' } }
    ])
    expect(built.root).toBe('$$root')
  })

  it('collects form fields by name', () => {
    const built = view([
      { id: 'card', type: 'Card', props: {}, children: ['city', 'go'] },
      { id: 'city', type: 'Input', props: { name: 'city', required: true } },
      { id: 'go', type: 'Button', props: { label: 'Go', message: 'Go to {city}' } }
    ])
    expect([...built.fields.keys()]).toEqual(['city'])
  })
})

describe('streaming input', () => {
  it('renders nothing until an element can render', () => {
    expect(readGenUi(undefined)).toBeUndefined()
    expect(readGenUi({ elements: [{ id: 'a', type: 'Sta' }] })).toBeUndefined()
  })

  it('renders arrived elements and skips children that have not arrived', () => {
    const built = view([
      { id: 'root', type: 'Card', props: { title: 'Plan' }, children: ['first', 'second'] },
      { id: 'first', type: 'Text', props: { text: 'Half a sen' } },
      { id: 'second', type: 'Tex' }
    ])
    expect(built.nodes.root.children).toEqual(['first'])
    expect(built.nodes.first.props).toMatchObject({ text: 'Half a sen' })
  })
})

describe('sources', () => {
  const elements = [
    { id: 'card', type: 'Card', props: { title: 'Plan' }, children: ['text'] },
    { id: 'text', type: 'Text', props: { text: 'Hello' } }
  ]

  // Streamed tool arguments arrive as text and stored ones as an object; both must read into the same document.
  it('reads tool arguments as text and as a stored input alike', () => {
    expect(readGenUi(JSON.stringify({ elements }))).toEqual(readGenUi({ elements }))
  })

  it('reads text that is still arriving as far as it goes', () => {
    const text = JSON.stringify({ elements })
    const partial = readGenUi(text.slice(0, text.indexOf('Hello') + 3), { complete: false })
    expect(partial?.nodes.text.props).toMatchObject({ text: 'Hel' })
  })

  // Catches truncated arguments of a completed call rendering as a half UI.
  it('reads nothing from complete text that does not parse', () => {
    const text = JSON.stringify({ elements })
    expect(readGenUi(text.slice(0, -2))).toBeUndefined()
    expect(readGenUi('not json')).toBeUndefined()
  })
})

describe('decisions', () => {
  // Catches a column keyed "__proto__" filling its cell with the row's prototype.
  it('leaves a "__proto__" column empty instead of reading the prototype', () => {
    const text =
      '{"elements":[{"id":"table","type":"Table","props":{"columns":[{"key":"name","label":"Name"},' +
      '{"key":"__proto__","label":"__proto__"}],"rows":[{"name":"Own","__proto__":"null"}]}}]}'
    const table = readGenUi(text)?.nodes.table
    expect(table?.type === 'Table' && table.props.cells).toEqual([['Own', null]])
  })

  it('labels Tabs, orders Table cells, colors Metrics and names Lucide icons', () => {
    const { nodes } = view([
      { id: 'tabs', type: 'Tabs', props: {}, children: ['one', 'two'] },
      { id: 'one', type: 'Tab', props: { label: 'One' } },
      { id: 'two', type: 'Tab', props: { label: 'Two' } },
      {
        id: 'table',
        type: 'Table',
        props: {
          columns: [
            { key: 'b', label: 'B' },
            { key: 'a', label: 'A' },
            { key: 'constructor', label: 'C' }
          ],
          rows: [{ a: 1, b: 'x' }]
        }
      },
      { id: 'rise', type: 'Metric', props: { label: 'Revenue', value: '$9', trend: 'up' } },
      { id: 'cost', type: 'Metric', props: { label: 'Cost', value: '$3', trend: 'up', tone: 'error' } },
      { id: 'pin', type: 'Icon', props: { name: 'location' } }
    ])
    expect(nodes.tabs.props).toEqual({ labels: ['One', 'Two'] })
    expect(nodes.table.props).toMatchObject({ cells: [['x', 1, null]] })
    expect(nodes.table.props).not.toHaveProperty('rows')
    expect(nodes.rise.props).toMatchObject({ tone: 'success' })
    expect(nodes.cost.props).toMatchObject({ tone: 'error' })
    expect(nodes.pin.props).toMatchObject({ lucide: 'map-pin' })
  })

  it.each([
    ['https://example.com/a.png', { kind: 'url', url: 'https://example.com/a.png' }],
    ['./out/a.png', { kind: 'file', path: './out/a.png' }],
    ['D:/out/a.png', { kind: 'file', path: 'D:/out/a.png' }],
    ['data:image/png;base64,AAAA', undefined],
    // Drawing a network path makes Windows send the user's credentials to that host.
    ['\\\\host\\share\\a.png', undefined],
    ['//host/share/a.png', undefined],
    ['"\\\\host\\share\\a.png', undefined]
  ])('classifies the Image source %s', (src, source) => {
    const { nodes } = view([{ id: 'img', type: 'Image', props: { src, alt: 'Picture' } }])
    expect(nodes.img.props).toMatchObject({ pending: false })
    expect(nodes.img.type === 'Image' && nodes.img.props.source).toEqual(source)
  })

  // Catches a request for every prefix of an address while the model is still writing it.
  it('holds only the Image written last while the text is still arriving', () => {
    const elements = [
      { id: 'a', type: 'Image', props: { src: 'https://example.com/a.png', alt: 'A' } },
      { id: 'b', type: 'Image', props: { src: 'https://exam', alt: 'B' } }
    ]
    const streaming = readGenUi({ elements }, { complete: false })
    expect(streaming?.nodes.a.props).toMatchObject({ pending: false })
    expect(streaming?.nodes.b.props).toMatchObject({ pending: true })
    expect(readGenUi({ elements })?.nodes.b.props).toMatchObject({ pending: false })
  })
})
