import { DeviceConnectionsPanel } from '@renderer/components/DeviceConnectionsPanel'

export default function PhoneRemotePage() {
  return (
    <div data-ui="phone-remote.view" className="flex h-full min-h-0 flex-col bg-background">
      <DeviceConnectionsPanel resetScrollOnPairing />
    </div>
  )
}
