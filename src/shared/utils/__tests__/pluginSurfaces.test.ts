import { describe, expect, it } from 'vitest'

import { createPluginManifestSchema } from '../pluginManifest'
import { surfaceDeclaration } from '../pluginSurfaces'

const topic = { id: 'text', titleKey: 'Text', icon: 'type' }
const field = { key: 'size', type: 'number', labelKey: 'Size', defaultValue: 28 }
const slider = { kind: 'slider', min: 16, max: 72 }
const select = {
  key: 'theme',
  type: 'select',
  labelKey: 'Theme',
  defaultValue: 'dark',
  options: [{ value: 'dark', labelKey: 'Dark' }]
}
const link = { labelKey: 'Models', control: { kind: 'settings-link', page: 'local-models' } }

describe('settings topics', () => {
  it('accepts topics from an official package, with fields on a topic or on the first page', () => {
    const settings = {
      titleKey: 'Reader',
      topics: [topic, { ...topic, id: 'voice' }],
      schema: [
        { ...field, topic: 'text' },
        { ...field, key: 'language' }
      ]
    }
    expect(surfaceDeclaration.parse({ settings }).settings).toEqual(settings)
  })

  it.each([
    ['a repeated topic', { topics: [topic, topic], schema: [] }],
    ["the host's own Permissions page", { topics: [{ ...topic, id: 'permissions' }], schema: [] }],
    ['a topic without an icon', { topics: [{ id: 'text', titleKey: 'Text' }], schema: [] }],
    ['an empty list', { topics: [], schema: [] }],
    ['a topic with a component of its own', { topics: [{ ...topic, component: 'Panel' }], schema: [] }],
    ['its own source of topic values', { topics: [topic], topicValues: 'Values', schema: [] }],
    ['leaving out its Permissions page', { topics: [topic], permissionsPage: false, schema: [] }],
    ['a field on an undeclared topic', { topics: [topic], schema: [{ ...field, topic: 'voice' }] }],
    ['a field on a topic without any topics', { schema: [{ ...field, topic: 'text' }] }]
  ])('rejects %s', (_, settings) => {
    expect(surfaceDeclaration.safeParse({ settings: { titleKey: 'Reader', ...settings } }).success).toBe(false)
  })

  it('accepts host controls that suit their entry', () => {
    const schema = [
      { ...field, topic: 'text', descriptionKey: 'Help', descriptionStyle: 'tooltip', control: slider },
      { ...select, topic: 'text', control: { kind: 'segmented' } },
      { ...link, topic: 'text' },
      link
    ]
    const settings = { titleKey: 'Reader', topics: [topic], schema }
    expect(surfaceDeclaration.parse({ settings }).settings).toEqual(settings)
  })

  it('accepts a slider with a single step between decimal fractions', () => {
    const control = { kind: 'slider', min: 0.1, max: 0.3, step: 0.2 }
    const settings = { titleKey: 'Reader', schema: [{ ...field, defaultValue: 0.1, control }] }
    expect(surfaceDeclaration.parse({ settings }).settings).toEqual(settings)
  })

  it.each([
    ['a slider for text', { ...field, type: 'string', control: slider }],
    ['a slider that cannot show its default', { ...field, defaultValue: 80, control: slider }],
    ['a slider without a range', { ...field, defaultValue: 16, control: { ...slider, max: 16 } }],
    ['a slider without room for one step', { ...field, defaultValue: 16, control: { ...slider, max: 17, step: 2 } }],
    ['segments for a number', { ...field, control: { kind: 'segmented' } }],
    ['segments without options', { ...select, options: undefined, control: { kind: 'segmented' } }],
    [
      'segments with a repeated value',
      { ...select, options: [...select.options, { value: 'dark', labelKey: 'Night' }], control: { kind: 'segmented' } }
    ],
    ['segments without the default value', { ...select, defaultValue: 'light', control: { kind: 'segmented' } }],
    ['segments with a number as default', { ...select, defaultValue: 1, control: { kind: 'segmented' } }],
    ['a control the host does not have', { ...field, control: { kind: 'dial' } }],
    ['a link with a key', { ...link, key: 'models' }],
    ['a link outside the listed pages', { ...link, control: { kind: 'settings-link', page: '/settings/data' } }],
    ['a row without a key or a control', { labelKey: 'Models' }]
  ])('rejects %s', (_, entry) => {
    expect(surfaceDeclaration.safeParse({ settings: { titleKey: 'Reader', schema: [entry] } }).success).toBe(false)
  })

  it('refuses topics and host controls in the manifest of a third-party plugin', () => {
    const manifest = createPluginManifestSchema(/^[a-z.]+$/, 'reserved')
    const parse = (settings: object) =>
      manifest.safeParse({
        id: 'example.reader',
        engines: { cherry: 1 },
        execution: 'data',
        contributes: { settings: { titleKey: 'Reader', schema: [field], ...settings } }
      }).success
    expect(parse({})).toBe(true)
    expect(parse({ topics: [topic] })).toBe(false)
    for (const entry of [
      { ...field, topic: 'text' },
      { ...field, control: slider },
      { ...field, descriptionStyle: 'tooltip' },
      link
    ])
      expect(parse({ schema: [entry] })).toBe(false)
  })
})
