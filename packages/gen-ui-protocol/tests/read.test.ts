import { describe, expect, it } from 'vitest'
import * as z from 'zod'

import comparison from '../fixtures/comparison.json'
import dashboard from '../fixtures/dashboard.json'
import form from '../fixtures/form.json'
import pictures from '../fixtures/pictures.json'
import { buildGenUiView, composeGenUiMessage, genUiCatalog, type GenUiComponentName } from '../src'

function isToken(schema: z.ZodType): boolean {
  if (schema instanceof z.ZodDefault || schema instanceof z.ZodOptional) return isToken(schema.unwrap() as z.ZodType)
  return [z.ZodEnum, z.ZodBoolean, z.ZodNumber].some((token) => schema instanceof token)
}

function view(elements: unknown[] | string) {
  const built = buildGenUiView({ elements })
  if (!built) throw new Error('Nothing renders')
  return built
}

describe('lenient reading', () => {
  it.each(['not json', '{}'])('renders nothing for a malformed or non-array elements string: %s', (elements) => {
    expect(buildGenUiView({ elements })).toBeUndefined()
  })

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

  it.each(['array', 'encoded array'])('keeps readable children and ignores unknown components in an %s', (format) => {
    const input = [
      { id: 'root', type: 'Stack', props: {}, children: ['future', 'video', 'after'] },
      { id: 'future', type: 'Carousel', props: { speed: 'fast' }, children: ['one', 'two'] },
      { id: 'one', type: 'Text', props: { text: 'One', futureStyle: true } },
      { id: 'two', type: 'Text', props: { text: 'Two' } },
      { id: 'video', type: 'Video', props: { src: 'clip.mp4' } },
      { id: 'after', type: 'Divider', props: {} }
    ]
    const built = view(format === 'array' ? input : JSON.stringify(input))
    expect(built.elements.one.props).toMatchObject({ text: 'One' })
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

  it('prunes dropped non-Tab subtrees from elements and fields so Buttons stay sendable and loose-form Card wrapping is preserved', () => {
    const built = view([
      { id: 'tabs', type: 'Tabs', props: {}, children: ['one', 'strayCard'] },
      { id: 'one', type: 'Tab', props: { label: 'One' }, children: ['go'] },
      { id: 'go', type: 'Button', props: { label: 'Go', message: 'Continue' } },
      { id: 'strayCard', type: 'Card', props: {}, children: ['secret'] },
      { id: 'secret', type: 'Input', props: { name: 'secret', required: true } },
      { id: 'note', type: 'Input', props: { name: 'note' } }
    ])
    expect(built.elements.tabs.children).toEqual(['one'])
    expect('strayCard' in built.elements).toBe(false)
    expect('secret' in built.elements).toBe(false)
    expect([...built.fields.keys()]).toEqual(['note'])
    expect(composeGenUiMessage('Continue', built.fields, () => undefined)).toBe('Continue')
    expect(built.elements[built.root].type).toBe('Card')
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
    expect(Object.keys(built.elements).sort()).toEqual(['one', 'tabs', 'text'])
    expect(built.fields.size).toBe(0)
  })

  it('does not let a dropped non-Tab field shadow a rendered field of the same name', () => {
    const built = view([
      { id: 'tabs', type: 'Tabs', props: {}, children: ['strayInput', 'one'] },
      { id: 'strayInput', type: 'Input', props: { name: 'city', required: true, defaultValue: 'Wrong' } },
      { id: 'one', type: 'Tab', props: { label: 'One' }, children: ['realInput'] },
      { id: 'realInput', type: 'Input', props: { name: 'city', defaultValue: 'Kyoto' } }
    ])
    expect('strayInput' in built.elements).toBe(false)
    expect(built.fields.get('city')?.id).toBe('realInput')
    expect(composeGenUiMessage('Visit {city}', built.fields, () => undefined)).toBe('Visit Kyoto')
  })

  it('preserves a valid Tab promoted through an unknown wrapper inside Tabs', () => {
    const built = view([
      { id: 'tabs', type: 'Tabs', props: {}, children: ['wrapper'] },
      { id: 'wrapper', type: 'FutureGroup', props: {}, children: ['one'] },
      { id: 'one', type: 'Tab', props: { label: 'One' }, children: ['city'] },
      { id: 'city', type: 'Input', props: { name: 'city' } }
    ])
    expect(built.elements.tabs.children).toEqual(['one'])
    expect('one' in built.elements).toBe(true)
    expect('city' in built.elements).toBe(true)
    expect([...built.fields.keys()]).toEqual(['city'])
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

  const streamed = (elements: unknown[]) => buildGenUiView({ elements }, { streaming: true })

  // Catches a content prop placed before the tokens that style it, which restyles text already on screen.
  it.each(Object.entries({ comparison, dashboard, form, pictures }))(
    'keeps the look of each %s element once its content shows, when props arrive in catalog order',
    (_, { elements }) => {
      for (const { id, type, props } of elements as { id: string; type: GenUiComponentName; props: object }[]) {
        const shape = Object.entries(genUiCatalog[type].props.shape) as [string, z.ZodType][]
        // `required` only adds a mark to the label.
        const tokens = shape.filter(([key, schema]) => key !== 'required' && isToken(schema)).map(([key]) => key)
        const written = shape.map(([key]) => key).filter((key) => Object.hasOwn(props, key))
        const look = (count: number) => {
          const arrived = Object.fromEntries(
            written.slice(0, count).map((key) => [key, props[key as keyof typeof props]])
          )
          const element = streamed([{ id, type, props: arrived }])?.elements[id]
          return element && tokens.map((key) => [key, element.props[key as keyof typeof element.props]])
        }
        const final = look(written.length)
        const firstContent = written.findIndex((key) => !tokens.includes(key))
        if (firstContent < 0) continue
        for (let count = firstContent + 1; count <= written.length; count++) {
          const shown = look(count)
          if (shown) expect(shown, `${id} after ${written[count - 1]}`).toEqual(final)
        }
      }
    }
  )

  it.each([
    ['Progress', { value: 8 }],
    ['Metric', { label: 'Revenue', value: '$1' }],
    ['Badge', { label: 'Del' }],
    ['Button', { label: 'Send' }],
    ['Icon', { name: 'sun' }]
  ])('holds back a %s until the next element starts', (type, props) => {
    const card = { id: 'card', type: 'Card', props: {}, children: ['short', 'next'] }
    const short = { id: 'short', type, props }
    expect(streamed([card, short])?.elements.card.children).toEqual([])
    expect(streamed([card, short, {}])?.elements.card.children).toEqual(['short'])
  })

  it.each([
    ['Image', { aspect: 'square', src: 'https://exam' }, { aspect: 'square' }],
    ['Chart', { type: 'bar', height: 'lg', categories: ['Q1'] }, { height: 'lg' }],
    ['Chart', { type: 'bar', height: 'lg', categories: ['Q1'], series: [] }, { height: 'lg' }]
  ])('lists an unfinished %s as the last element, with the size its placeholder needs', (type, props, size) => {
    const built = streamed([{ id: 'a', type, props }])
    expect(built?.last).toBe('a')
    expect(built?.elements.a.props).toMatchObject(size)
  })

  it('counts the children of a Grid that have nothing to show yet', () => {
    const grid = { id: 'grid', type: 'Grid', props: { columns: 2 }, children: ['a', 'b', 'c'] }
    const a = { id: 'a', type: 'Text', props: { text: 'A' } }
    expect(streamed([grid])?.waiting?.get('grid')).toBe(3)
    expect(streamed([grid, a])?.waiting?.get('grid')).toBe(2)
    // A held-back Badge still leaves its cell empty.
    expect(streamed([grid, a, { id: 'b', type: 'Badge', props: { label: 'New' } }])?.waiting?.get('grid')).toBe(2)
    // A finished UI with a missing child has nothing to wait for.
    expect(view([grid, a]).waiting).toBeUndefined()
  })

  it('keeps a Grid cell waiting until its Stack has a renderable child', () => {
    const grid = { id: 'grid', type: 'Grid', props: { columns: 2 }, children: ['left', 'right'] }
    const stack = { id: 'left', type: 'Stack', props: {} }
    const left = { ...stack, children: ['a', 'b'] }
    const right = { ...stack, id: 'right', children: ['c'] }
    const text = (id: string) => ({ id, type: 'Text', props: { text: id } })

    for (const pending of [
      [stack],
      [left],
      [left, { id: 'a', type: 'Stack', props: {}, children: ['nested'] }],
      [left, { id: 'a', type: 'Metric', props: { label: 'Revenue', value: '$1' } }],
      [left, { id: 'a', type: 'Badge', props: { label: 'New' } }]
    ]) {
      const built = streamed([grid, ...pending])
      expect(built?.waiting?.get('grid')).toBe(2)
      expect(built?.elements.grid.children).toEqual([])
      expect(built?.elements.left).toBeUndefined()
    }

    const first = streamed([grid, left, text('a')])
    expect(first?.elements.grid.children).toEqual(['left'])
    expect(first?.waiting?.get('grid')).toBe(1)
    const row = [grid, left, text('a'), text('b'), right]
    expect(streamed(row)?.waiting?.get('grid')).toBe(1)
    const filled = streamed([...row, text('c')])
    expect(filled?.elements.grid.children).toEqual(['left', 'right'])
    expect(filled?.waiting?.get('grid')).toBe(0)

    const stored = view([grid, stack])
    expect(stored.elements.grid.children).toEqual(['left'])
    expect(stored.elements.left.children).toEqual([])
    expect(stored.waiting).toBeUndefined()
  })

  it('reports nothing to render while only Stacks have arrived', () => {
    const stack = { id: 'root', type: 'Stack', props: {}, children: ['a'] }
    expect(streamed([stack])).toBeUndefined()
    expect(streamed([stack, { id: 'a', type: 'Stack', props: {} }])).toBeUndefined()
    expect(streamed([stack, { id: 'a', type: 'Text', props: { text: 'A' } }])?.root).toBe('root')
  })
})
