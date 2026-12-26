import type { Activation } from '../activation'

export interface FilesApi {
  /** Returns null when the user cancels. Selecting a folder does not register a workspace. */
  pickDirectory(): Promise<string | null>
}

export function createFilesApi(host: FilesApi, { bind }: Activation): FilesApi {
  return { pickDirectory: bind(() => host.pickDirectory()) }
}
