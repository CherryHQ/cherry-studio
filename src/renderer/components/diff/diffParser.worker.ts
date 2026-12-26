import { buildFileDiffItems, type StyledDiffSource } from './diffParser'
self.onmessage = ({ data }: MessageEvent<StyledDiffSource>) => {
  try {
    self.postMessage({ value: buildFileDiffItems(data) })
  } catch (error) {
    self.postMessage({ error: String(error) })
  }
}
