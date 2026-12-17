export interface FilesApi {
  /** Returns null when the user cancels. Selecting a folder does not register a workspace. */
  pickDirectory(): Promise<string | null>
}
