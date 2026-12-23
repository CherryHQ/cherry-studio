import { describe, expect, it } from 'vitest'

import { buildGenUiView } from '../src'

function view(elements: unknown[]) {
  const built = buildGenUiView({ elements })
  if (!built) throw new Error('Nothing renders')
  return built
}

describe('lenient reading', () => {
  it('fills defaults and keeps the written values', () => {
    const { elements } = view([{ id: 'a', type: 'Stack', props: { gap: 'lg' }, children: [] }])
    expect(elements.a).toEqual({ id: 'a', type: 'Stack', props: { direction: 'vertical', gap: 'lg' }, children: [] })
  })

  it('ignores unknown props and replaces unknown or invalid optional tokens', () => {
    const { elements } = view([
      { id: 'a', type: 'Badge', props: { label: 'New', tone: 'purple', glow: true } },
      { id: 'b', type: 'Text', props: { text: 'Hi', weight: 'black', align: 3 } }
    ])
    expect(elements.a.props).toEqual({ label: 'New', tone: 'neutral' })
    expect(elements.b.props).toEqual({ text: 'Hi', variant: 'body', tone: 'default' })
  })

  it('drops invalid nested items and keeps the rest', () => {
    const { elements } = view([
      {
        id: 't',
        type: 'Table',
        props: {
          columns: [{ key: 'a', label: 'A', align: 'middle' }, { key: 'b' }],
          rows: [{ a: 1, b: true }]
        }
      }
    ])
    expect(elements.t.props).toEqual({ columns: [{ key: 'a', label: 'A' }], rows: [{ a: 1 }] })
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
    expect(built.elements.root.children).toEqual(['one', 'two', 'after'])
    expect(Object.keys(built.elements).sort()).toEqual(['after', 'one', 'root', 'two'])
  })

  it('treats a known element it cannot read like an unknown one', () => {
    const built = view([
      { id: 'grid', type: 'Grid', props: { columns: 6 }, children: ['text'] },
      { id: 'text', type: 'Text', props: { text: 'Still here' } },
      { id: 'bad', type: 'Metric', props: { label: 'No value' } }
    ])
    expect(built.root).toBe('text')
    expect(Object.keys(built.elements)).toEqual(['text'])
  })

  // Icon names only grow, so an older reader meets names it cannot draw.
  it('skips an Icon whose name it does not know and keeps its neighbors', () => {
    const built = view([
      { id: 'row', type: 'Stack', props: { direction: 'horizontal' }, children: ['icon', 'text'] },
      { id: 'icon', type: 'Icon', props: { name: 'parachute' } },
      { id: 'text', type: 'Text', props: { text: 'Skydiving' } }
    ])
    expect(built.elements.row.children).toEqual(['text'])
  })

  it('keeps a Button whose action it does not recognize', () => {
    const { elements } = view([{ id: 'b', type: 'Button', props: { label: 'Open', action: { url: 'x' } } }])
    expect(elements.b.props).toEqual({ label: 'Open', variant: 'primary' })
  })

  it('renders each element once, even when listed twice or nested inside itself', () => {
    const built = view([
      { id: 'root', type: 'Stack', props: {}, children: ['a', 'a'] },
      { id: 'a', type: 'Card', props: {}, children: ['b'] },
      { id: 'b', type: 'Stack', props: {}, children: ['a'] }
    ])
    expect(built.elements.root.children).toEqual(['a'])
    expect(built.elements.b.children).toEqual([])
  })

  it('keeps only Tab children in Tabs', () => {
    const { elements } = view([
      { id: 'tabs', type: 'Tabs', props: {}, children: ['one', 'text'] },
      { id: 'one', type: 'Tab', props: { label: 'One' } },
      { id: 'text', type: 'Text', props: { text: 'Stray' } }
    ])
    expect(elements.tabs.children).toEqual(['one'])
  })
})

describe('tree shape', () => {
  it('wraps several top-level elements in a Stack', () => {
    const built = view([
      { id: 'a', type: 'Text', props: { text: 'A' } },
      { id: 'b', type: 'Divider', props: {} }
    ])
    expect(built.elements[built.root]).toEqual({
      id: '$root',
      type: 'Stack',
      props: { direction: 'vertical', gap: 'md' },
      children: ['a', 'b']
    })
  })

  it('wraps a form without a Card in one, and leaves a carded form alone', () => {
    const loose = view([{ id: 'name', type: 'Input', props: { name: 'name' } }])
    expect(loose.elements[loose.root]).toMatchObject({ type: 'Card', props: { padding: 'md' }, children: ['name'] })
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
    expect(buildGenUiView(undefined)).toBeUndefined()
    expect(buildGenUiView({ elements: [{ id: 'a', type: 'Sta' }] })).toBeUndefined()
  })

  it('renders arrived elements and skips children that have not arrived', () => {
    const built = view([
      { id: 'root', type: 'Card', props: { title: 'Plan' }, children: ['first', 'second'] },
      { id: 'first', type: 'Text', props: { text: 'Half a sen' } },
      { id: 'second', type: 'Tex' }
    ])
    expect(built.elements.root.children).toEqual(['first'])
    expect(built.elements.first.props).toMatchObject({ text: 'Half a sen' })
  })
})
