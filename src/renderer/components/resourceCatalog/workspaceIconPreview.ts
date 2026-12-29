import { imageInputToPreviewUrl } from '@renderer/utils/image'
import {
  iconFormat,
  WORKSPACE_ICON_EDGE,
  WORKSPACE_ICON_MAX_IMAGE_BYTES,
  WORKSPACE_ICON_MAX_PIXELS
} from '@shared/utils/workspaceIcon'

/** Only a file explicitly picked by the user can supply a draft. Never reopen a path from the project. */
export async function createWorkspaceIconPreview(file: File): Promise<string> {
  const format = iconFormat(file.name, 'bitmap')
  if (!format || !file.size || file.size > WORKSPACE_ICON_MAX_IMAGE_BYTES) throw new Error('Invalid icon file')

  // Inspect the encoded image before requesting pixels. The file extension alone is not trustworthy.
  const type = `image/${format}`
  const data = await file.arrayBuffer()
  const decoder = new ImageDecoder({ type, data, preferAnimation: true })
  try {
    await decoder.tracks.ready
    const track = decoder.tracks.selectedTrack
    if (!track || track.animated || track.frameCount !== 1) throw new Error('Expected a still image')
  } finally {
    decoder.close()
  }

  const url = await imageInputToPreviewUrl(new Blob([data], { type }))
  try {
    const image = new Image()
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve()
      image.onerror = () => reject(new Error('Invalid image'))
      image.src = url
    })
    const { naturalWidth: width, naturalHeight: height } = image
    if (!width || !height || width * height > WORKSPACE_ICON_MAX_PIXELS) throw new Error('Invalid icon dimensions')
    await image.decode()
    const scale = Math.min(1, WORKSPACE_ICON_EDGE / Math.max(width, height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(width * scale))
    canvas.height = Math.max(1, Math.round(height * scale))
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Canvas unavailable')
    context.imageSmoothingQuality = 'high'
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    return canvas.toDataURL('image/webp', 1)
  } finally {
    URL.revokeObjectURL(url)
  }
}
