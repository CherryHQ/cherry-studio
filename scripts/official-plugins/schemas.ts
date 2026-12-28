import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import {
  catalogSchema,
  communityFieldsSchema,
  extensionId,
  extensionSchema,
  manifestRootSchema,
  namespace,
  nativeEntries,
  officialFieldsSchema,
  schemaBase,
  workerExtensionSchema
} from '../../src/main/features/plugins/package/official/contracts'
import { parseOfficialManifest } from '../../src/main/features/plugins/package/official/manifest'

// A range operator needs a numeric or wildcard operand. The CLI still applies full semver validation.
const engineRangeOperand = { type: 'string', pattern: '^(?![\\s\\S]*[~^<>=](?![>=v\\s]*[0-9xX*]))' }
const engineRangeSyntax = {
  type: 'object',
  properties: {
    engines: {
      type: 'object',
      properties: {
        sdk: engineRangeOperand,
        cherry: engineRangeOperand
      }
    }
  }
}

const baseExtension = {
  $schema: extensionId,
  engines: { sdk: '^1.0.0', cherry: '>=2.3.0 <3' },
  native: { ui: nativeEntries.ui },
  hostAccess: []
}
const sample = {
  name: 'cherry.sample',
  version: '1.0.0',
  extensions: { [namespace]: baseExtension }
}

export function generateWorkerSchema() {
  return JSON.stringify({ ...workerExtensionSchema, allOf: [engineRangeSyntax] }, null, 2) + '\n'
}

export function generateSchemas(community = false): Map<string, string> {
  const schema = manifestRootSchema(community)
  const example = { ...sample, $schema: community ? '../community.schema.json' : '../plugin.schema.json' }
  // Inline both contracts so the editor can validate a manifest without fetching nested schema URLs.
  const generatedExtension = { ...extensionSchema, allOf: [engineRangeSyntax] }
  const embedded = { ...generatedExtension }
  const fields = { ...(community ? communityFieldsSchema : officialFieldsSchema) }
  delete fields.$schema
  delete embedded.$schema
  delete embedded.$id
  const plugin = {
    ...schema,
    title: community ? 'Cherry Studio community plugin' : 'Cherry Studio official plugin',
    allOf: [
      fields,
      { type: 'object', properties: { extensions: { type: 'object', properties: { [namespace]: embedded } } } }
    ]
  }
  if (community) {
    const manifest = JSON.stringify({ ...example, name: 'alice.notes' }, null, 2) + '\n'
    return new Map([
      ['community.schema.json', JSON.stringify(plugin, null, 2) + '\n'],
      ['examples/community.json', manifest]
    ])
  }
  const files = {
    'extension.schema.json': generatedExtension,
    'plugin.schema.json': plugin,
    'catalog.schema.json': {
      ...catalogSchema,
      $id: `${schemaBase}/catalog.schema.json`,
      allOf: [{ type: 'object', properties: { releases: { type: 'array', items: engineRangeSyntax } } }]
    },
    'examples/minimal.json': example
  }
  const contents = Object.entries(files).map(([path, value]) => [path, JSON.stringify(value, null, 2) + '\n'] as const)
  const artifacts = new Map<string, string>(contents)
  const github = readFileSync(resolve(__dirname, '../../plugins/github/plugin.json'))
  parseOfficialManifest(github)
  parseOfficialManifest(artifacts.get('examples/minimal.json')!)
  const githubExample =
    JSON.stringify({ ...JSON.parse(github.toString('utf8')), $schema: example.$schema }, null, 2) + '\n'
  parseOfficialManifest(githubExample)
  artifacts.set('examples/github.json', githubExample)
  return artifacts
}
