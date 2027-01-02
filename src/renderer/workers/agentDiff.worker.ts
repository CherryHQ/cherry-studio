import { getEditLineStats } from '../utils/diffStats'
self.onmessage = ({ data }: MessageEvent<Parameters<typeof getEditLineStats>[0]>) => {
  try {
    self.postMessage({ value: getEditLineStats(data) })
  } catch (error) {
    self.postMessage({ error: String(error) })
  }
}
