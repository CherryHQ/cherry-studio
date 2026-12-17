/** Host interaction commands. The host owns navigation, confirmation and cleanup. */
export interface UiApi {
  pickDirectory(): Promise<string | null>
  openSession(sessionId: string): void
  confirmSessionDeletion(sessionId: string): Promise<boolean>
}
