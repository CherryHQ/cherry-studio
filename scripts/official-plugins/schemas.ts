import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import {
  catalogSchema,
  communityExtensionSchema,
  communityFieldsSchema,
  communitySchemaBase,
  extensionId,
  extensionSchema,
  namespace,
  nativeEntries,
  officialFieldsSchema,
  rootSchema,
  schemaBase
} from '../../src/main/features/plugins/package/official/contracts'
import { parseOfficialManifest } from '../../src/main/features/plugins/package/official/manifest'

// A range operator needs a numeric or wildcard operand. The CLI still applies full semver validation.
function engineRangeSyntax(community: boolean) {
  const operand = {
    type: 'string',
    pattern: '^(?![\\s\\S]*[~^<>=](?![>=v\\s]*[0-9xX*]))',
    ...(!community && { not: { pattern: '(?:^|[\\s|~^<>=])v?\\d+\\.\\d+\\.\\d+\\.' } })
  }
  return {
    type: 'object',
    properties: { engines: { type: 'object', properties: { sdk: operand, cherry: operand } } }
  }
}

export function generateSchemas(community = false): Map<string, string> {
  const sample = {
    $schema: rootSchema.$id,
    name: community ? 'alice.notes' : 'cherry.sample',
    version: '1.0.0',
    extensions: {
      [namespace]: {
        $schema: community ? `${communitySchemaBase}/extension.schema.json` : extensionId,
        engines: { sdk: '^1.0.0', cherry: community ? '>=2.3.0 <3' : '>=2.2.12 <3' },
        native: community ? { ui: nativeEntries.ui } : { server: nativeEntries.server },
        hostAccess: []
      }
    }
  }
  // Inline both contracts so the editor can validate a manifest without fetching nested schema URLs.
  const syntax = engineRangeSyntax(community)
  const generatedExtension = { ...(community ? communityExtensionSchema : extensionSchema), allOf: [syntax] }
  const embedded = { ...generatedExtension }
  const fields = { ...(community ? communityFieldsSchema : officialFieldsSchema) }
  delete fields.$schema
  delete embedded.$schema
  delete embedded.$id
  const plugin = {
    ...rootSchema,
    $id: `${schemaBase}/plugin.schema.json`,
    title: community ? 'Cherry Studio community plugin' : 'Cherry Studio official plugin',
    allOf: [
      fields,
      { type: 'object', properties: { extensions: { type: 'object', properties: { [namespace]: embedded } } } }
    ]
  }
  if (community) {
    const example = JSON.stringify(sample, null, 2) + '\n'
    return new Map([
      [
        'community.schema.json',
        JSON.stringify({ ...plugin, $id: `${communitySchemaBase}/community.schema.json` }, null, 2) + '\n'
      ],
      ['examples/community.json', example]
    ])
  }
  const files = {
    'extension.schema.json': generatedExtension,
    'plugin.schema.json': plugin,
    'catalog.schema.json': {
      ...catalogSchema,
      $id: `${schemaBase}/catalog.schema.json`,
      allOf: [{ type: 'object', properties: { releases: { type: 'array', items: syntax } } }]
    },
    'examples/minimal.json': sample
  }
  const contents = Object.entries(files).map(([path, value]) => [path, JSON.stringify(value, null, 2) + '\n'] as const)
  const artifacts = new Map<string, string>(contents)
  const github = readFileSync(resolve(__dirname, '../../plugins/github/plugin.json'))
  parseOfficialManifest(github)
  parseOfficialManifest(artifacts.get('examples/minimal.json')!)
  // The published example targets this schema snapshot. Released archives keep their original tag.
  const example = JSON.parse(github.toString('utf8'))
  example.extensions[namespace].$schema = extensionId
  artifacts.set('examples/github.json', JSON.stringify(example, null, 2) + '\n')
  return artifacts
}
