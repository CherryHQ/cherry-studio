import { extensionId, namespace, schemaBase } from '@cherrystudio/agent-plugin-format/extension'
import { parseOfficialManifest } from '@cherrystudio/agent-plugin-format/manifest'
import { authoringSchema } from '@cherrystudio/agent-plugin-format/schema'

import { catalogSchema } from '../../src/main/features/plugins/package/official/contracts'
import github from './github.example.json'

export function generateSchemas(community = false): Map<string, string> {
  const { sample, plugin, generatedExtension, syntax } = authoringSchema(community ? 'community' : 'official')
  if (community) {
    const example = JSON.stringify(sample, null, 2) + '\n'
    return new Map([
      ['community.schema.json', JSON.stringify(plugin, null, 2) + '\n'],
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
    'examples/minimal.json': sample,
    // Immutable schema tags include this server-only example, independent of GitHub plugin releases.
    'examples/github.json': {
      ...github,
      extensions: { [namespace]: { ...github.extensions[namespace], $schema: extensionId } }
    }
  }
  const contents = Object.entries(files).map(([path, value]) => [path, JSON.stringify(value, null, 2) + '\n'] as const)
  const artifacts = new Map<string, string>(contents)
  parseOfficialManifest(artifacts.get('examples/minimal.json')!)
  parseOfficialManifest(artifacts.get('examples/github.json')!)
  return artifacts
}
