import { describe, expect, it } from 'vitest'

import { collectGenUiIssues, formatGenUiIssue, type GenUiInput, genUiInputSchema, repairGenUiInput } from '../src'

const describeIssues = (input: GenUiInput) => collectGenUiIssues(input).map(formatGenUiIssue)

function issues(elements: unknown[]): string[] {
  return describeIssues(genUiInputSchema.parse({ elements }))
}

describe('encoded tool input repair', () => {
  const elements = [{ id: 't1', type: 'Text', props: { text: 'test' } }]

  it('decodes one array string without mutating the original or changing the write schema', () => {
    const input = { elements: JSON.stringify(elements) }
    expect(repairGenUiInput(input)).toEqual({ elements })
    expect(typeof input.elements).toBe('string')
    expect(genUiInputSchema.safeParse(input).success).toBe(false)
  })

  it.each([
    'not json',
    '{}',
    'null',
    '[]',
    JSON.stringify(JSON.stringify(elements)),
    JSON.stringify([{ id: 't1', type: 'Video', props: {} }]),
    JSON.stringify([{ id: 't1', type: 'Text', props: { text: 'test', color: 'red' } }]),
    JSON.stringify([{ id: 't1', type: 'Text', props: { text: 123 } }]),
    JSON.stringify([{ id: 't1', type: 'Text', props: { text: 'test' } }, null])
  ])('leaves invalid encoded content unrepaired: %s', (elements) => {
    expect(repairGenUiInput({ elements })).toBeUndefined()
  })

  it('preserves rejection of unknown top-level properties', () => {
    expect(repairGenUiInput({ elements: JSON.stringify(elements), unknown: true })).toBeUndefined()
  })
})

describe('tool input schema', () => {
  it('keeps the input as written, without filling defaults', () => {
    const input = {
      elements: [
        { id: 'a', type: 'Stack', props: {}, children: ['b'] },
        { id: 'b', type: 'Divider', props: {} }
      ]
    }
    expect(genUiInputSchema.parse(input)).toEqual(input)
  })

  it.each([
    ['an unknown component', { id: 'a', type: 'Video', props: {} }],
    ['an unknown prop', { id: 'a', type: 'Text', props: { text: 'Hi', color: 'red' } }],
    ['an unknown token value', { id: 'a', type: 'Badge', props: { label: 'New', tone: 'purple' } }],
    ['a missing required prop', { id: 'a', type: 'Button', props: { label: 'Go' } }],
    ['children on a leaf', { id: 'a', type: 'Text', props: { text: 'Hi' }, children: [] }],
    ['an extra element key', { id: 'a', type: 'Divider', props: {}, className: 'mt-4' }]
  ])('rejects %s', (_, element) => {
    expect(genUiInputSchema.safeParse({ elements: [element] }).success).toBe(false)
  })
})

describe('structural checks', () => {
  it('accepts a well-formed UI', () => {
    const input: GenUiInput = {
      elements: [
        { id: 'card', type: 'Card', props: {}, children: ['tabs', 'name', 'send'] },
        { id: 'tabs', type: 'Tabs', props: {}, children: ['one'] },
        { id: 'one', type: 'Tab', props: { label: 'One' }, children: ['text'] },
        { id: 'text', type: 'Text', props: { text: 'Hi' } },
        { id: 'name', type: 'Input', props: { name: 'name' } },
        { id: 'send', type: 'Button', props: { label: 'Send', message: 'I am {name}.' } }
      ]
    }
    expect(collectGenUiIssues(input)).toEqual([])
  })

  it('reports every structural issue', () => {
    expect(
      issues([
        { id: 'a', type: 'Stack', props: {}, children: ['b', 'ghost'] },
        { id: 'a', type: 'Divider', props: {} },
        { id: 'b', type: 'Tabs', props: {}, children: ['c'] },
        { id: 'c', type: 'Text', props: { text: 'Not a tab' } },
        { id: 'lost', type: 'Tab', props: { label: 'Lost' } },
        { id: 'x', type: 'Input', props: { name: 'city' } },
        { id: 'y', type: 'Select', props: { name: 'city', options: ['A'] } },
        { id: 'go', type: 'Button', props: { label: 'Go', message: 'Go to {city} on {date}.' } }
      ])
    ).toEqual([
      'Duplicate element ID "a".',
      'Element "a" lists missing child "ghost".',
      'Tabs "b" child "c" must be a Tab.',
      'Duplicate field name "city".',
      'Tab "lost" must be a child of a Tabs.',
      'Button "go" message references missing field {date}.'
    ])
  })

  // Icon also has a `name` prop, but only fields hold values for Button messages.
  it('treats only form fields as fields', () => {
    expect(
      issues([
        { id: 'card', type: 'Card', props: {}, children: ['icon', 'city', 'go'] },
        { id: 'icon', type: 'Icon', props: { name: 'location' } },
        { id: 'city', type: 'Input', props: { name: 'location' } },
        { id: 'go', type: 'Button', props: { label: 'Go', message: 'Go to {location} by {car}.' } }
      ])
    ).toEqual(['Button "go" message references missing field {car}.'])
  })

  // The renderer draws only a pie's first series and pairs values with categories by index.
  it('reports Chart series that do not match the categories', () => {
    expect(
      issues([
        { id: 'root', type: 'Stack', props: {}, children: ['trend', 'share'] },
        {
          id: 'trend',
          type: 'Chart',
          props: {
            type: 'line',
            categories: ['Jan', 'Feb', 'Mar'],
            series: [
              { name: 'Weight', values: [78, 77.2] },
              { name: 'Goal', values: [78, 77, 76] }
            ]
          }
        },
        {
          id: 'share',
          type: 'Chart',
          props: {
            type: 'pie',
            categories: ['Rent', 'Food'],
            series: [
              { name: 'May', values: [5200, 2300] },
              { name: 'June', values: [5200, 2100, 600] }
            ]
          }
        }
      ])
    ).toEqual([
      'Chart "trend" series "Weight" has 2 values for 3 categories; give one value per category.',
      'Chart "share" is a pie, which takes a single series; it has 2.',
      'Chart "share" series "June" has 3 values for 2 categories; give one value per category.'
    ])
  })

  // A default outside the options shows nothing selected, yet a Button would send it.
  it('reports defaults that are not among the options', () => {
    expect(
      issues([
        { id: 'form', type: 'Card', props: {}, children: ['city', 'mode', 'regions'] },
        {
          id: 'city',
          type: 'Select',
          props: { name: 'city', options: ['Paris', 'Rome'], defaultValue: 'paris' }
        },
        {
          id: 'mode',
          type: 'RadioGroup',
          props: { name: 'mode', options: ['Train', 'Car'], defaultValue: 'Car' }
        },
        {
          id: 'regions',
          type: 'CheckboxGroup',
          props: { name: 'regions', options: ['Europe', 'Asia'], defaultValue: ['Asia', 'Antarctica', 'Moon'] }
        }
      ])
    ).toEqual([
      'Field "city" default "paris" is not one of its options: "Paris", "Rome". Use one of them or leave the default out.',
      'Field "regions" defaults "Antarctica", "Moon" are not among its options: "Europe", "Asia". Use one of them or leave the default out.'
    ])
  })

  // ECharts leaves out a negative slice, so the pie would show only the positive categories.
  it('reports a negative value in a pie but not in a bar Chart', () => {
    const chart = (id: string, type: string) => ({
      id,
      type: 'Chart',
      props: { type, categories: ['Revenue', 'Refunds'], series: [{ name: 'Margin', values: [60, -20] }] }
    })
    expect(issues([chart('share', 'pie'), chart('trend', 'bar')])).toEqual([
      'Chart "share" is a pie with a negative value in series "Margin" (-20 for "Refunds"). A pie shows parts of a positive total; use a bar chart for values below zero.'
    ])
  })

  // Catches a source that no reader loads being reported as rendered.
  it('reports an Image whose source is neither an http(s) URL nor a local file', () => {
    const image = (src: string) => ({ id: `image:${src}`, type: 'Image', props: { src, alt: 'Chart' } })
    const usable = [
      'https://example.com/a.png',
      'HTTP://example.com/a.png',
      'out/a b.png',
      '/tmp/a.png',
      'C:\\out\\a.png'
    ]
    const unusable = ['data:image/png;base64,AAAA', 'file:///tmp/a.png', 'javascript:alert(1)', 'https://', '']
    const reported = issues([...usable, ...unusable].map(image))
    expect(reported).toEqual(
      unusable.map((src) => `Image "image:${src}" src must be an http(s) URL or the path of a local image file.`)
    )
  })

  it('distinguishes invalid sources from file paths and appends unsupported files in order', () => {
    const files = ['out/a.png', '/tmp/a.png', 'C:\\out\\a.png']
    const invalid = [
      'file:///tmp/a.png',
      'data:image/png;base64,AAAA',
      'javascript:alert(1)',
      '',
      'https://',
      '\\\\host\\share\\a.png',
      '//host/share/a.png'
    ]
    const input = genUiInputSchema.parse({
      elements: [...files, ...invalid, 'HTTP://example.com/a.png', 'https://example.com/a.png'].map((src) => ({
        id: 'img:' + src,
        type: 'Image',
        props: { src, alt: 'A' }
      }))
    })
    const errors = invalid.map((src) => ({ code: 'image_invalid_source', id: 'img:' + src }))
    expect(collectGenUiIssues(input)).toEqual(errors)
    expect(collectGenUiIssues(input, { localImages: true })).toEqual(errors)
    expect(collectGenUiIssues(input, { localImages: false })).toEqual([
      ...errors,
      ...files.map((src) => ({ code: 'image_file_path_unsupported', id: 'img:' + src }))
    ])
  })

  it('retains the ordered details needed to localize every structural issue', () => {
    const input = genUiInputSchema.parse({
      elements: [
        { id: 'p', type: 'Image', props: { src: 'a.png', alt: 'A' } },
        { id: 'root', type: 'Stack', props: {}, children: ['ghost', 'p', 'p', 'root'] },
        { id: 'p', type: 'Divider', props: {} },
        { id: 'tabs', type: 'Tabs', props: {}, children: ['bad'] },
        { id: 'bad', type: 'Image', props: { src: 'file:///a', alt: 'B' } },
        { id: 'tab', type: 'Tab', props: { label: 'T' } },
        { id: 'x', type: 'Input', props: { name: 'city' } },
        { id: 'y', type: 'Select', props: { name: 'city', options: ['A'], defaultValue: 'B' } },
        { id: 'send', type: 'Button', props: { label: 'Go', message: '{date}' } },
        {
          id: 'pie',
          type: 'Chart',
          props: {
            type: 'pie',
            categories: ['A'],
            series: [
              { name: 'X', values: [-2, 1] },
              { name: 'Y', values: [1] }
            ]
          }
        }
      ]
    })
    expect(collectGenUiIssues(input, { localImages: false })).toEqual([
      { code: 'duplicate_element_id', id: 'p' },
      { code: 'missing_child', id: 'root', childId: 'ghost' },
      { code: 'duplicate_child', childId: 'p' },
      { code: 'tabs_invalid_child', id: 'tabs', childId: 'bad' },
      { code: 'duplicate_field_name', name: 'city' },
      { code: 'element_cycle', id: 'root' },
      { code: 'image_invalid_source', id: 'bad' },
      { code: 'tab_outside_tabs', id: 'tab' },
      { code: 'field_default_outside_options', name: 'city', invalidDefaults: ['B'], options: ['A'] },
      { code: 'button_missing_field', id: 'send', fieldName: 'date' },
      { code: 'pie_multiple_series', id: 'pie', count: 2 },
      { code: 'chart_series_length_mismatch', id: 'pie', seriesName: 'X', valueCount: 2, categoryCount: 1 },
      { code: 'pie_negative_value', id: 'pie', seriesName: 'X', value: -2, category: 'A' },
      { code: 'image_file_path_unsupported', id: 'p' }
    ])
    expect(formatGenUiIssue({ code: 'image_invalid_source', id: 'bad' })).toBe(
      'Image "bad" src must be an http(s) URL or the path of a local image file.'
    )
    expect(formatGenUiIssue({ code: 'image_file_path_unsupported', id: 'p' })).toBe(
      'Image "p" src is a file path, which this conversation cannot show; use an http(s) URL or leave the Image out.'
    )
  })

  it('reports an element listed twice and a cycle once', () => {
    expect(
      issues([
        { id: 'root', type: 'Stack', props: {}, children: ['text', 'text'] },
        { id: 'text', type: 'Text', props: { text: 'Twice' } },
        { id: 'a', type: 'Stack', props: {}, children: ['b'] },
        { id: 'b', type: 'Card', props: {}, children: ['c'] },
        { id: 'c', type: 'Stack', props: {}, children: ['a'] }
      ])
    ).toEqual(['Element "text" is listed as a child more than once.', 'Element "a" is nested inside itself.'])
  })
})
