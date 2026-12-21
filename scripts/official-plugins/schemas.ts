import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import {
  catalogSchema,
  extensionId,
  extensionSchema,
  namespace,
  nativeEntries,
  officialFieldsSchema,
  rootSchema,
  schemaBase
} from '../../src/main/features/plugins/package/official/contracts'
import { parseOfficialManifest } from '../../src/main/features/plugins/package/official/manifest'

const baseExtension = {
  $schema: extensionId,
  engines: { sdk: '^1.0.0', cherry: '>=2.3.0 <3' },
  native: { ui: nativeEntries.ui },
  hostAccess: []
}
const sample = {
  $schema: rootSchema.$id,
  name: 'cherry.sample',
  version: '1.0.0',
  extensions: { [namespace]: baseExtension }
}

export function generateSchemas(): Map<string, string> {
  // Inline both contracts so the editor can validate a manifest without fetching nested schema URLs.
  const embedded = { ...extensionSchema }
  const fields = { ...officialFieldsSchema }
  delete fields.$schema
  delete embedded.$schema
  delete embedded.$id
  const plugin = {
    ...rootSchema,
    $id: `${schemaBase}/plugin.schema.json`,
    title: 'Cherry Studio official plugin',
    allOf: [
      fields,
      { type: 'object', properties: { extensions: { type: 'object', properties: { [namespace]: embedded } } } }
    ]
  }
  const files = {
    'extension.schema.json': extensionSchema,
    'plugin.schema.json': plugin,
    'catalog.schema.json': { ...catalogSchema, $id: `${schemaBase}/catalog.schema.json` },
    'examples/minimal.json': sample
  }
  const contents = Object.entries(files).map(([path, value]) => [path, JSON.stringify(value, null, 2) + '\n'] as const)
  const artifacts = new Map<string, string>(contents)
  const github = readFileSync(resolve(__dirname, '../../plugins/github/plugin.json'))
  parseOfficialManifest(github)
  parseOfficialManifest(artifacts.get('examples/minimal.json')!)
  artifacts.set('examples/github.json', github.toString('utf8'))
  return artifacts
}
