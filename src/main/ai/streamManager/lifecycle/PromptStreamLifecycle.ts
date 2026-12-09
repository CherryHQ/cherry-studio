import type { StreamLifecycle } from './StreamLifecycle'

export const promptStreamLifecycle: StreamLifecycle = {
  name: 'prompt',
  onCreated() {},
  onPromotedToStreaming() {},
  onApprovalPendingChanged() {},
  onActiveExecutionsChanged() {},
  onTerminal() {},
  cleanup(_stream, evict) {
    evict()
  }
}
