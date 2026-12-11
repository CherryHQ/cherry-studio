import type OpenAI from '@cherrystudio/openai'
import { FILE_TYPE, type FileType } from '@shared/types/file'

export interface FileMetadata {
  id: string
  name: string
  origin_name: string
  path: string
  size: number
  ext: string
  type: FileType
  created_at: string
  count: number
  tokens?: number
  purpose?: OpenAI.FilePurpose
}

export type ImageFileMetadata = FileMetadata & {
  type: typeof FILE_TYPE.IMAGE
}

/**
 * Type guard: is this v1 `FileMetadata` an image? Used by the OCR services
 * (which accept `ImageFileMetadata`) on both main and renderer.
 */
export const isImageFileMetadata = (file: FileMetadata): file is ImageFileMetadata => {
  return file.type === FILE_TYPE.IMAGE
}
