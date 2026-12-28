import manifest from '../plugin.json' with { type: 'json' }

export const pluginIdentity = { id: manifest.name, version: manifest.version }
