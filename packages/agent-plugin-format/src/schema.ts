import {
  communityFieldsSchema,
  extensionId,
  extensionSchema,
  namespace,
  nativeEntries,
  officialFieldsSchema,
  rootSchema,
  schemaBase
} from './extension'

// A range operator needs a numeric or wildcard operand. The CLI still applies full semver validation.
function engineRangeSyntax() {
  const operand = {
    type: 'string',
    pattern: '^(?![\\s\\S]*[~^<>=](?![>=v\\s]*[0-9xX*]))',
    not: { pattern: '(?:^|[\\s|~^<>=])v?\\d+\\.\\d+\\.\\d+\\.' }
  }
  return {
    type: 'object',
    properties: { engines: { type: 'object', properties: { sdk: operand, cherry: operand } } }
  }
}

export function authoringSchema(channel: 'official' | 'community') {
  const community = channel === 'community'
  const sample = {
    $schema: rootSchema.$id,
    name: community ? 'alice.notes' : 'cherry.sample',
    version: '1.0.0',
    extensions: {
      [namespace]: {
        $schema: extensionId,
        engines: { sdk: '^1.0.0', cherry: community ? '>=2.3.0 <3' : '>=2.2.12 <3' },
        native: { server: nativeEntries.server },
        hostAccess: []
      }
    }
  }
  // Inline both contracts so the editor can validate a manifest without fetching nested schema URLs.
  const syntax = engineRangeSyntax()
  const generatedExtension = { ...extensionSchema, allOf: [syntax] }
  const embedded = { ...generatedExtension }
  const fields = { ...(community ? communityFieldsSchema : officialFieldsSchema) }
  delete fields.$schema
  delete embedded.$schema
  delete embedded.$id
  const plugin = {
    ...rootSchema,
    $id: community ? 'urn:cherrystudio:community:plugin:2' : `${schemaBase}/plugin.schema.json`,
    title: community ? 'Cherry Studio community plugin' : 'Cherry Studio official plugin',
    allOf: [
      fields,
      { type: 'object', properties: { extensions: { type: 'object', properties: { [namespace]: embedded } } } }
    ]
  }
  return { sample, plugin, generatedExtension, syntax }
}
