import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { describe, expect, it } from 'vitest'

import { remarkSafeMath, type RemarkSafeMathOptions } from '../../plugins/remark-safe-math'

interface SimpleNode {
  type: string
  value?: string
  children?: SimpleNode[]
}

function parsePhrasing(markdown: string, options?: RemarkSafeMathOptions): Array<{ type: string; value?: string }> {
  const tree = unified().use(remarkParse).use(remarkSafeMath, options).parse(markdown) as SimpleNode
  const nodes: Array<{ type: string; value?: string }> = []
  for (const child of tree.children ?? []) {
    if (child.type === 'paragraph' && child.children) {
      for (const inline of child.children) {
        nodes.push({ type: inline.type, value: inline.value })
      }
    } else {
      nodes.push({ type: child.type, value: child.value })
    }
  }
  return nodes
}

describe('remarkSafeMath', () => {
  it('keeps currency dollar signs out of adjacent inline math', () => {
    expect(parsePhrasing('It costs US$ 50 for each $n$ item.')).toEqual([
      { type: 'text', value: 'It costs US$ 50 for each ' },
      { type: 'inlineMath', value: 'n' },
      { type: 'text', value: ' item.' }
    ])

    expect(parsePhrasing('It costs $50 for each $n$ item.')).toEqual([
      { type: 'text', value: 'It costs $50 for each ' },
      { type: 'inlineMath', value: 'n' },
      { type: 'text', value: ' item.' }
    ])

    expect(parsePhrasing('It costs US$50 for each $n$ item.')).toEqual([
      { type: 'text', value: 'It costs US$50 for each ' },
      { type: 'inlineMath', value: 'n' },
      { type: 'text', value: ' item.' }
    ])

    expect(parsePhrasing('Pay $5 $x$')).toEqual([
      { type: 'text', value: 'Pay $5 ' },
      { type: 'inlineMath', value: 'x' }
    ])

    expect(parsePhrasing('100$ and $n$')).toEqual([
      { type: 'text', value: '100$ and ' },
      { type: 'inlineMath', value: 'n' }
    ])

    expect(parsePhrasing('$5\n$x$')).toEqual([
      { type: 'text', value: '$5\n' },
      { type: 'inlineMath', value: 'x' }
    ])

    expect(parsePhrasing('$5 and $$x$$ and $y$')).toEqual([
      { type: 'text', value: '$5 and ' },
      { type: 'inlineMath', value: 'x' },
      { type: 'text', value: ' and ' },
      { type: 'inlineMath', value: 'y' }
    ])
  })

  it.each([
    '$5 to $10',
    '$5-$10',
    'US$5 to US$10',
    '$5 ($10)',
    '$5\n$10',
    'US$ 50 and US$ 60',
    '$ x + y $',
    '$\tx$',
    '$x\t$'
  ])('keeps %j as plain text without inlineMath nodes', (source) => {
    const nodes = parsePhrasing(source)
    expect(nodes.some((node) => node.type === 'inlineMath' || node.type === 'math')).toBe(false)
    expect(nodes).toEqual([{ type: 'text', value: source }])
  })

  it('preserves valid single-dollar inline math expressions', () => {
    expect(parsePhrasing('$x$')).toEqual([{ type: 'inlineMath', value: 'x' }])

    expect(parsePhrasing('$x$ and $y$')).toEqual([
      { type: 'inlineMath', value: 'x' },
      { type: 'text', value: ' and ' },
      { type: 'inlineMath', value: 'y' }
    ])

    expect(parsePhrasing('$n$th item')).toEqual([
      { type: 'inlineMath', value: 'n' },
      { type: 'text', value: 'th item' }
    ])

    expect(parsePhrasing('计算$n$的值')).toEqual([
      { type: 'text', value: '计算' },
      { type: 'inlineMath', value: 'n' },
      { type: 'text', value: '的值' }
    ])

    expect(parsePhrasing('f($x$)')).toEqual([
      { type: 'text', value: 'f(' },
      { type: 'inlineMath', value: 'x' },
      { type: 'text', value: ')' }
    ])

    expect(parsePhrasing('$a +\nb$')).toEqual([{ type: 'inlineMath', value: 'a +\nb' }])

    expect(parsePhrasing('$1$')).toEqual([{ type: 'inlineMath', value: '1' }])
  })

  it('preserves escaped dollars, code spans, and double-dollar math', () => {
    expect(parsePhrasing('\\$5 and $x$')).toEqual([
      { type: 'text', value: '$5 and ' },
      { type: 'inlineMath', value: 'x' }
    ])

    expect(parsePhrasing('\\$$x$')).toEqual([
      { type: 'text', value: '$' },
      { type: 'inlineMath', value: 'x' }
    ])

    expect(parsePhrasing('`$5` and $x$')).toEqual([
      { type: 'inlineCode', value: '$5' },
      { type: 'text', value: ' and ' },
      { type: 'inlineMath', value: 'x' }
    ])

    expect(parsePhrasing('$$x + y$$')).toEqual([{ type: 'inlineMath', value: 'x + y' }])
    expect(parsePhrasing('$$ x + y $$')).toEqual([{ type: 'inlineMath', value: 'x + y' }])
    expect(parsePhrasing('$$\nx + y\n$$')).toEqual([{ type: 'math', value: 'x + y' }])
    expect(parsePhrasing('$$price $5 \\tag{1}$$')).toEqual([{ type: 'inlineMath', value: 'price $5 \\tag{1}' }])
  })

  it('leaves single-dollar math disabled when singleDollarTextMath is false', () => {
    expect(parsePhrasing('It costs US$ 50 for each $n$ item.', { singleDollarTextMath: false })).toEqual([
      { type: 'text', value: 'It costs US$ 50 for each $n$ item.' }
    ])

    expect(parsePhrasing('$$x + y$$', { singleDollarTextMath: false })).toEqual([
      { type: 'inlineMath', value: 'x + y' }
    ])
  })
})
