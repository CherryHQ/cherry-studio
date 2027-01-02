import { describe, expect, it } from 'vitest'

import { createPluginManifestSchema } from '../pluginManifest'
import { surfaceDeclaration } from '../pluginSurfaces'

const topic = { id: 'text', titleKey: 'Text', icon: 'type' }
const field = { key: 'size', type: 'number', labelKey: 'Size', defaultValue: 28 }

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
    ['a field on an undeclared topic', { topics: [topic], schema: [{ ...field, topic: 'voice' }] }],
    ['a field on a topic without any topics', { schema: [{ ...field, topic: 'text' }] }]
  ])('rejects %s', (_, settings) => {
    expect(surfaceDeclaration.safeParse({ settings: { titleKey: 'Reader', ...settings } }).success).toBe(false)
  })

  it('refuses topics in the manifest of a third-party plugin', () => {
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
    expect(parse({ schema: [{ ...field, topic: 'text' }] })).toBe(false)
  })
})
