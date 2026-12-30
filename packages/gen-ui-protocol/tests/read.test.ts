import { describe, expect, it } from 'vitest'
import * as z from 'zod'

import comparison from '../fixtures/comparison.json'
import dashboard from '../fixtures/dashboard.json'
import form from '../fixtures/form.json'
import pictures from '../fixtures/pictures.json'
import { genUiCatalog, type GenUiComponentName, type GenUiDocument, readGenUi, resolveGenUiForm } from '../src'

function isToken(schema: z.ZodType): boolean {
  if (schema instanceof z.ZodDefault || schema instanceof z.ZodOptional) return isToken(schema.unwrap() as z.ZodType)
  return [z.ZodEnum, z.ZodBoolean, z.ZodNumber].some((token) => schema instanceof token)
}

function view(elements: unknown[] | string) {
  const built = readGenUi({ elements })
  if (!built) throw new Error('Nothing renders')
  return built
}

describe('lenient reading', () => {
  it.each(['not json', '{}'])('renders nothing for a malformed or non-array elements string: %s', (elements) => {
    expect(readGenUi({ elements })).toBeUndefined()
  })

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
    expect(nodes.t.props).toEqual({ columns: [{ key: 'a', label: 'A' }], rows: [{ a: 1 }] })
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
    expect(built.nodes.one.props).toMatchObject({ text: 'One' })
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

  it('keeps local icon hints without letting paths, URLs or unbounded text through', () => {
    const icon = (symbol: string) => view([{ id: 'i', type: 'Icon', props: { name: 'code', symbol } }]).nodes.i
    expect(icon('git-branch').props).toMatchObject({ name: 'code', symbol: 'git-branch' })
    for (const value of ['../logo', 'https://example.com/a', 'a'.repeat(65)]) {
      expect(icon(value).props).not.toHaveProperty('symbol')
    }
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

  const streamed = (elements: unknown[]) => readGenUi({ elements }, { complete: false })
  const waitingIn = (document: GenUiDocument | undefined, id: string) => {
    const grid = document?.nodes[id]
    return grid?.type === 'Grid' ? grid.props.waiting : undefined
  }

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
          const node = streamed([{ id, type, props: arrived }])?.nodes[id]
          return node && tokens.map((key) => [key, node.props[key as keyof typeof node.props]])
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
    expect(streamed([card, short])?.nodes.card.children).toEqual([])
    expect(streamed([card, short, {}])?.nodes.card.children).toEqual(['short'])
  })

  it.each([
    ['Chart', { type: 'bar' }],
    ['Chart', { type: 'bar', height: 'l' }],
    ['Chart', { type: 'ba', height: 'lg' }],
    ['Image', { aspect: 'square' }],
    ['Image', { aspect: 'square', size: 'thumb' }]
  ])('waits for a complete type and size before showing %s with %j', (type, props) => {
    expect(streamed([{ id: 'a', type, props }])).toBeUndefined()
  })

  it.each([
    ['Chart', { type: 'bar', height: 'sm' }, { height: 'sm' }],
    ['Chart', { type: 'bar', height: 'md' }, { height: 'md' }],
    ['Chart', { type: 'bar', height: 'lg' }, { height: 'lg' }],
    ['Chart', { type: 'bar', height: 'lg', title: 'Sales' }, { height: 'lg', title: 'Sales' }],
    ['Chart', { type: 'bar', height: 'lg', categories: [] }, { height: 'lg' }],
    ['Chart', { type: 'bar', title: 'Sales' }, { height: 'md' }],
    ['Chart', { type: 'bar', horizontal: true }, { height: 'md' }],
    ['Image', { aspect: 'square', size: 'thumbnail' }, { aspect: 'square', size: 'thumbnail' }],
    ['Image', { size: 'thumbnail' }, { aspect: 'auto', size: 'thumbnail' }],
    ['Image', { aspect: 'landscape', size: 'full' }, { aspect: 'landscape', size: 'full' }],
    ['Image', { aspect: 'landscape', src: 'https://exam' }, { aspect: 'landscape', size: 'full' }],
    ['Image', { src: 'https://exam' }, { aspect: 'auto', size: 'full' }],
    ['Image', { aspect: 'square', src: 'https://exam' }, { aspect: 'square' }],
    ['Chart', { type: 'bar', height: 'lg', categories: ['Q1'] }, { height: 'lg' }],
    ['Chart', { type: 'bar', height: 'lg', categories: ['Q1'], series: [] }, { height: 'lg' }]
  ])('holds a placeholder for an unfinished %s, with the size it needs', (type, props, size) => {
    const built = streamed([{ id: 'a', type, props }])
    expect(built?.nodes.a.props).toMatchObject({ ...size, pending: true })
    expect(readGenUi({ elements: [{ id: 'a', type, props }] })).toBeUndefined()
  })

  // Catches a Chart that replays its entrance for every value that arrives.
  it('holds only the Chart written last, and none once the input is complete', () => {
    const chart = (id: string) => ({
      id,
      type: 'Chart',
      props: { type: 'bar', categories: ['Q1'], series: [{ name: 'A', values: [1] }] }
    })
    const elements = [chart('a'), chart('b')]
    expect(streamed(elements)?.nodes.a.props).toMatchObject({ pending: false })
    expect(streamed(elements)?.nodes.b.props).toMatchObject({ pending: true })
    expect(view(elements).nodes.b.props).toMatchObject({ pending: false })
  })

  it('counts the children of a Grid that have nothing to show yet', () => {
    const grid = { id: 'grid', type: 'Grid', props: { columns: 2 }, children: ['a', 'b', 'c'] }
    const a = { id: 'a', type: 'Text', props: { text: 'A' } }
    expect(waitingIn(streamed([grid]), 'grid')).toBe(3)
    expect(waitingIn(streamed([grid, a]), 'grid')).toBe(2)
    // A held-back Badge still leaves its cell empty.
    expect(waitingIn(streamed([grid, a, { id: 'b', type: 'Badge', props: { label: 'New' } }]), 'grid')).toBe(2)
    // A finished UI with a missing child has nothing to wait for.
    expect(waitingIn(view([grid, a]), 'grid')).toBe(0)
  })

  it('reports nothing to render while only Stacks have arrived', () => {
    const stack = { id: 'root', type: 'Stack', props: {}, children: ['a'] }
    expect(streamed([stack])).toBeUndefined()
    expect(streamed([stack, { id: 'a', type: 'Text', props: { text: 'A' } }])?.root).toBe('root')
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
  // Catches a json-render workaround leaking into the contract every reader shares.
  it('colors Metrics and keeps Tabs, Table and Icon props as written', () => {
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
    expect(nodes.tabs.props).toEqual({})
    expect(nodes.table.props).toMatchObject({ rows: [{ a: 1, b: 'x' }] })
    expect(nodes.table.props).not.toHaveProperty('cells')
    expect(nodes.rise.props).toMatchObject({ tone: 'success' })
    expect(nodes.cost.props).toMatchObject({ tone: 'error' })
    expect(nodes.pin.props).toMatchObject({ name: 'location' })
    expect(nodes.pin.props).not.toHaveProperty('lucide')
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
