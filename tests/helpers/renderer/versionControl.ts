import { surfaces } from '../../../plugins/vcs/src/server/surfaces'

export const versionControlPlugin = {
  id: 'test.version-control',
  version: '1.0.0',
  builtin: false,
  installState: 'installed-enabled',
  runtimeState: 'active',
  generation: 7
} as const

// Give the real package declaration a different owner to catch any dependency on Git's identity.
export const versionControlPublication = {
  kind: 'surfaces',
  pluginId: versionControlPlugin.id,
  generation: versionControlPlugin.generation,
  declaration: surfaces,
  artwork: { 'icon.svg': 'data:image/svg+xml;base64,PHN2Zy8+' }
} as const

export { previewClone, cloneRejection } from '../../../plugins/vcs/src/server/clone'
