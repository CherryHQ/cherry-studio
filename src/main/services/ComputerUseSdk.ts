import * as sdk from '@cherrystudio/computer-use'
import type { ComputerUseClient } from '@cherrystudio/computer-use'

// Temporary structural boundary until the window SDK and matching native packages ship together.
type Options = { signal: AbortSignal; timeoutMs?: number }
export type Target = { appSessionId: string; windowId: string }
export type Selector = Record<string, unknown>
export type Page = {
  incomplete?: string[]
  nextCursor?: { snapshotId: string; token: string }
  reason?: string
  revision?: string
}
type WindowInfo = { id: string; title: string; pointerActivity?: unknown }
type Result = Awaited<ReturnType<ComputerUseClient['act']>> & { delivery?: string }
export interface WindowClient extends Pick<ComputerUseClient, 'getAppState' | 'act'> {
  queryControls(input: Target & { selector: Selector }, options: Options): Promise<Page>
  getWindowInventory(
    input: { appSessionId: string },
    options: Options
  ): Promise<{ appSessionId: string; windows: WindowInfo[]; complete: boolean }>
}
export interface WindowSDK {
  createDesktopCoordinator(): {
    attach(client: ComputerUseClient, options: Options): Promise<ComputerUseClient & WindowClient>
  }
  createAXObserver(
    client: WindowClient,
    target: Target & { maxTreeNodes: number; textLimit: number }
  ): { read(options: Options & { since?: string }): Promise<Omit<Page, 'nextCursor'> & { appSessionId?: string }> }
  createLocator(
    client: WindowClient,
    target: Target,
    selector: Selector
  ): {
    find(options: Options & { limit?: number; cursor?: Page['nextCursor'] }): Promise<Page>
    act(
      input: { type: 'click' | 'setValue' | 'performSecondaryAction' | 'selectText' },
      options: Options
    ): Promise<Result & { assessment: { outcome: string; commit: string } }>
  }
  verifyWindow(
    client: WindowClient,
    target: Target,
    conditions: unknown[],
    options: Options
  ): Promise<Record<string, unknown>>
  waitForWindow(
    client: WindowClient,
    target: Target,
    conditions: unknown[],
    options: Options & { stableSamples?: number }
  ): Promise<Record<string, unknown>>
}

export const windowSDK = [
  'createDesktopCoordinator',
  'createAXObserver',
  'createLocator',
  'verifyWindow',
  'waitForWindow'
].every((key) => key in sdk && typeof Reflect.get(sdk, key) === 'function')
  ? (sdk as unknown as WindowSDK)
  : undefined
