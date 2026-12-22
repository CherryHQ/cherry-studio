import { ImageUp, Link, LoaderCircle, UploadCloud } from 'lucide-react'
import React, { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  Dropzone,
  Input,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger
} from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { toastAppError } from '@renderer/services/AppErrorDetailService'
import { toast, toastInlineError } from '@renderer/services/toast'

const logger = loggerService.withContext('RichEditorImageUploader')

interface ImageUploaderProps {
  /** Callback when image is selected/uploaded */
  onImageSelect: (imageUrl: string) => void
  /** Whether the uploader is visible */
  visible: boolean
  /** Callback when uploader should be closed */
  onClose: () => void
}

const MAX_IMAGE_SIZE = 10 * 1024 * 1024

// Function to convert file to base64 URL
const convertFileToBase64 = (file: File): Promise<string> => {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result)
      } else {
        reject(new Error('Failed to convert file to base64'))
      }
    }
    reader.onerror = () => reject(new Error('Failed to read file'))
    reader.readAsDataURL(file)
  })
}

export const ImageUploader: React.FC<ImageUploaderProps> = ({ onImageSelect, visible, onClose }) => {
  const { t } = useTranslation()
  const [urlInput, setUrlInput] = useState('')
  const [loading, setLoading] = useState(false)
  const activeRead = useRef<Promise<string> | null>(null)

  // The toolbar keeps the uploader mounted between dialogs. Retire pending reads on close or unmount.
  useLayoutEffect(() => {
    if (!visible) setLoading(false)
    return () => {
      activeRead.current = null
    }
  }, [visible])

  const validateFile = (file: File) => {
    const isImage = file.type.startsWith('image/')
    if (!isImage) {
      return t('richEditor.imageUploader.invalidType')
    }

    const isLt10M = file.size < MAX_IMAGE_SIZE
    if (!isLt10M) {
      return t('richEditor.imageUploader.tooLarge')
    }

    return null
  }

  const handleFileSelect = async (file: File) => {
    const validationError = validateFile(file)
    if (validationError) {
      toast.error(validationError)
      return
    }

    setLoading(true)
    const read = convertFileToBase64(file)
    activeRead.current = read
    try {
      const base64Url = await read
      if (activeRead.current !== read) return
      onImageSelect(base64Url)
      toast.success(t('richEditor.imageUploader.uploadSuccess'))
      onClose()
    } catch (error) {
      if (activeRead.current !== read) return
      logger.error('Image upload failed:', error as Error)
      toast.error(t('richEditor.imageUploader.uploadError'))
    } finally {
      if (activeRead.current === read) {
        activeRead.current = null
        setLoading(false)
      }
    }
  }

  /** Dropzone rejections are user input; only an unknown code is treated as a fault. */
  const rejectionMessage = (err: Error) => {
    const code = 'code' in err ? err.code : undefined
    switch (code) {
      case 'image-validation-error':
        return err.message
      case 'file-invalid-type':
        return t('richEditor.imageUploader.invalidType')
      case 'file-too-large':
        return t('richEditor.imageUploader.tooLarge')
      case 'too-many-files':
        return t('richEditor.imageUploader.tooManyFiles')
      default:
        return undefined
    }
  }

  const handleUrlSubmit = () => {
    if (!urlInput.trim()) {
      toast.error(t('richEditor.imageUploader.urlRequired'))
      return
    }

    // Basic URL validation
    try {
      new URL(urlInput.trim())
      onImageSelect(urlInput.trim())
      toast.success(t('richEditor.imageUploader.embedSuccess'))
      setUrlInput('')
      onClose()
    } catch {
      toast.error(t('richEditor.imageUploader.invalidUrl'))
    }
  }

  const handleCancel = () => {
    setUrlInput('')
    onClose()
  }

  return (
    <Dialog open={visible} onOpenChange={(open) => !open && handleCancel()}>
      <DialogContent closeOnOverlayClick={false} className="sm:max-w-[600px]">
        <DialogHeader>
          <DialogTitle>{t('richEditor.imageUploader.title')}</DialogTitle>
        </DialogHeader>

        <Tabs defaultValue="upload" className="gap-4">
          <TabsList>
            <TabsTrigger value="upload">
              <UploadCloud className="size-4" />
              {t('richEditor.imageUploader.upload')}
            </TabsTrigger>
            <TabsTrigger value="url">
              <Link className="size-4" />
              {t('richEditor.imageUploader.embedLink')}
            </TabsTrigger>
          </TabsList>

          <TabsContent value="upload" className="pt-2">
            <Dropzone
              accept={{ 'image/*': [] }}
              disabled={loading}
              maxFiles={1}
              validator={(file) => {
                const validationError = validateFile(file)
                return validationError ? { code: 'image-validation-error', message: validationError } : null
              }}
              onDrop={(files) => {
                const file = files[0]
                if (file) {
                  void handleFileSelect(file)
                }
              }}
              onError={(err) => {
                logger.error('Dropzone validation failed:', err)
                const rejection = rejectionMessage(err)
                if (rejection) {
                  toastInlineError(rejection)
                  return
                }
                toastAppError(t('richEditor.imageUploader.uploadError'), err, {
                  source: 'richEditor.image',
                  operation: 'richEditor.image.validate'
                })
              }}
              className="min-h-44 border-dashed bg-muted/20 hover:bg-accent/40">
              <div className="flex flex-col items-center justify-center gap-2 text-center">
                <div className="flex size-10 items-center justify-center rounded-md bg-muted text-muted-foreground">
                  {loading ? <LoaderCircle className="size-5 animate-spin" /> : <ImageUp className="size-5" />}
                </div>
                <div className="text-sm font-medium">
                  {loading ? t('richEditor.imageUploader.uploading') : t('richEditor.imageUploader.uploadText')}
                </div>
                <div className="text-xs text-muted-foreground">
                  {loading ? t('richEditor.imageUploader.processing') : t('richEditor.imageUploader.uploadHint')}
                </div>
              </div>
            </Dropzone>
          </TabsContent>

          <TabsContent value="url" className="pt-2">
            <div className="flex items-center justify-center gap-3">
              <div className="relative flex-1">
                <Link className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  placeholder={t('richEditor.imageUploader.urlPlaceholder')}
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      handleUrlSubmit()
                    }
                  }}
                  className="pl-9"
                />
              </div>
              <Button variant="outline" onClick={() => setUrlInput('')}>
                {t('common.clear')}
              </Button>
              <Button onClick={handleUrlSubmit} disabled={!urlInput.trim()}>
                {t('richEditor.imageUploader.embedImage')}
              </Button>
            </div>
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  )
}
