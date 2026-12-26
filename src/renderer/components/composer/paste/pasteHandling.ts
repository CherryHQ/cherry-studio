import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { COMPOSER_FILE_KIND, type PastedTextFileMetadata } from '@renderer/types/file'
import { getFileExtension, getFileMetadataByPath, isSupportedExtension, isSupportedFile } from '@renderer/utils/file'
import { type ComposerAttachment, toComposerAttachment } from '@renderer/utils/message/composerAttachment'
import { FILE_IPC_MAX_BYTES_PER_ENTRY, toMiB } from '@shared/ipc/limits'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { createFilePathHandle } from '@shared/utils/file'

import { LONG_TEXT_PASTE_THRESHOLD, PASTED_TEXT_FILE_EXTENSION } from '../composerPaste'

const logger = loggerService.withContext('pasteHandling')

/**
 * Returns true when the UTF-8 encoding of `text` exceeds `limitBytes`.
 *
 * Renderer-only preflight for the composer long-text paste path: counts bytes
 * without materializing the full encoded buffer (`TextEncoder.encode` on a
 * 100 MB paste would allocate a second 100 MB buffer just to reject it).
 * Walks UTF-16 code units (handling surrogate pairs and lone surrogates like
 * `TextEncoder` does) with an early exit once the cap is exceeded, using only
 * O(1) scratch space. Lives here — not in `@shared` — because only this
 * renderer flow calls it (main uses `Buffer.byteLength`); the shared cap
 * itself stays in `@shared/ipc/limits`.
 */
export function exceedsUtf8ByteLimit(text: string, limitBytes: number): boolean {
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x80) {
      bytes += 1
    } else if (code < 0x800) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i++
      } else {
        // Lone high surrogate: TextEncoder emits U+FFFD (3 bytes).
        bytes += 3
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      // Lone low surrogate: TextEncoder emits U+FFFD (3 bytes).
      bytes += 3
    } else {
      bytes += 3
    }
    if (bytes > limitBytes) return true
  }
  return false
}

/** Files copied from disk take precedence over their filename text; rich-text preview images do not. */
export function shouldHandleClipboardFiles(
  clipboardData: DataTransfer | null,
  supportExts: readonly string[]
): boolean {
  const text = clipboardData?.getData('text/plain') || clipboardData?.getData('text') || ''
  const hasRichText = Boolean(text && clipboardData?.getData('text/html'))
  return Array.from(clipboardData?.files ?? []).some((file) => {
    const filePath = window.api.file.getPathForFile(file)
    if (!isSupportedExtension(getFileExtension(filePath || file.name), supportExts)) return false
    return Boolean(filePath) || !file.type.startsWith('image/') || !hasRichText
  })
}

type ClipboardPathEntry = { kind: 'file'; attachment: ComposerAttachment } | { kind: 'directory'; path: string }

async function readPathBackedClipboardEntry(
  filePath: string,
  extensionSet: Set<string>
): Promise<ClipboardPathEntry | null> {
  const metadata = await ipcApi.request(
    'file.get_metadata',
    createFilePathHandle(AbsoluteFilePathSchema.parse(filePath))
  )
  if (!metadata) return null
  if (metadata.kind === 'directory') return { kind: 'directory', path: filePath }
  if (!(await isSupportedFile(filePath, extensionSet))) return null
  const selectedFile = await getFileMetadataByPath(filePath)
  return selectedFile ? { kind: 'file', attachment: toComposerAttachment(selectedFile) } : null
}

// Track last focused component
type ComponentType = 'inputbar' | 'messageEditor' | 'TranslatePage' | null
let lastFocusedComponent: ComponentType = 'inputbar' // Default to inputbar

// 处理函数类型
type PasteHandler = (event: ClipboardEvent) => Promise<boolean>

// 处理函数存储
const handlers: {
  inputbar?: PasteHandler
  messageEditor?: PasteHandler
} = {}

// 初始化标志
let isInitialized = false

/**
 * 处理粘贴事件的通用服务
 * 处理各种粘贴场景，包括文本和文件
 */
export const handlePaste = async (
  event: ClipboardEvent,
  supportExts: string[],
  setFiles: (updater: (prevFiles: ComposerAttachment[]) => ComposerAttachment[]) => void,
  pasteLongTextAsFile?: boolean,
  pasteLongTextThreshold?: number,
  resizeTextArea?: () => void,
  t?: (key: string, options?: Record<string, unknown>) => string,
  onFolderPathPasted?: (path: string) => void
): Promise<boolean> => {
  try {
    const clipboardFiles = Array.from(event.clipboardData?.files ?? [])
    const extensionSet = new Set(supportExts)
    const clipboardText = event.clipboardData?.getData('text/plain') || event.clipboardData?.getData('text') || ''
    if (clipboardText && !shouldHandleClipboardFiles(event.clipboardData, supportExts)) {
      // 1. 文本粘贴（仅在用户开启“长文本转文件”时生效）
      if (pasteLongTextAsFile && clipboardText.length > (pasteLongTextThreshold ?? LONG_TEXT_PASTE_THRESHOLD)) {
        if (!supportExts.includes(PASTED_TEXT_FILE_EXTENSION)) return false

        // 长文本直接转文件，阻止默认粘贴
        event.preventDefault()

        // Pre-check UTF-8 bytes before IPC: the whole string crosses via
        // `File_Write` (structured clone). Over-cap text stays in the editor
        // path with an explicit toast instead of failing post-transfer.
        // Counts without allocating: `TextEncoder.encode` on a 100 MB paste
        // would double peak memory just to reject it.
        if (exceedsUtf8ByteLimit(clipboardText, FILE_IPC_MAX_BYTES_PER_ENTRY)) {
          logger.warn('Skipping oversized pasted text', { chars: clipboardText.length })
          if (t) {
            toast.info(t('chat.input.file_too_large', { limit: toMiB(FILE_IPC_MAX_BYTES_PER_ENTRY) }))
          }
          return true
        }
        const tempFilePath = await window.api.file.createTempFile('pasted_text.txt')
        await window.api.file.write(tempFilePath, clipboardText)
        const selectedFile = await getFileMetadataByPath(tempFilePath)
        if (selectedFile) {
          const pastedTextFile: PastedTextFileMetadata = {
            ...selectedFile,
            origin_name: t?.('chat.input.pasted_text_file_name') ?? selectedFile.origin_name,
            composerFileKind: COMPOSER_FILE_KIND.PASTED_TEXT
          }
          setFiles((prevFiles) => [...prevFiles, toComposerAttachment(pastedTextFile)])
          if (resizeTextArea) setTimeout(() => resizeTextArea(), 50)
        } else if (t) {
          toast.info(t('chat.input.file_not_supported'))
        }
        return true
      }
      // 短文本走默认粘贴行为，直接返回
      return false
    }
    // 2. 文件/图片粘贴（无文本时，或有本会话愿意接收的文件时）
    if (clipboardFiles.length > 0) {
      event.preventDefault()
      try {
        const clipboardEntries = clipboardFiles.map((file) => ({
          file,
          filePath: window.api.file.getPathForFile(file)
        }))
        const pathBackedEntries = clipboardEntries.filter((entry): entry is { file: File; filePath: string } =>
          Boolean(entry.filePath)
        )
        const hasPathlessClipboardFile = clipboardEntries.some(
          (entry) => !entry.filePath && isSupportedExtension(getFileExtension(entry.file.name), supportExts)
        )

        if (pathBackedEntries.length === clipboardEntries.length) {
          const results = await Promise.allSettled(
            pathBackedEntries.map(({ filePath }) => readPathBackedClipboardEntry(filePath, extensionSet))
          )
          const attachments: ComposerAttachment[] = []
          let hasFileError = false

          for (const result of results) {
            if (result.status === 'rejected') {
              hasFileError = true
              logger.error('onPaste:', result.reason as Error)
            } else if (result.value?.kind === 'file') {
              attachments.push(result.value.attachment)
            } else if (result.value?.kind === 'directory' && onFolderPathPasted) {
              onFolderPathPasted(result.value.path)
            } else if (t) {
              toast.info(t('chat.input.file_not_supported'))
            }
          }

          if (attachments.length > 0) {
            setFiles((prevFiles) => [...prevFiles, ...attachments])
          }
          if (hasFileError && t) {
            toast.error(t('chat.input.file_error'))
          }
          return true
        }

        let hasFileError = false
        for (const { file, filePath } of clipboardEntries) {
          try {
            if (!filePath) {
              if (isSupportedExtension(getFileExtension(file.name), supportExts)) {
                // Pre-check before `arrayBuffer()`: pathless clipboard bytes
                // cross IPC whole via `file.write`, doubling peak memory.
                // Path-backed files above never take this branch.
                if (file.size > FILE_IPC_MAX_BYTES_PER_ENTRY) {
                  logger.warn('Skipping oversized clipboard paste', { name: file.name, size: file.size })
                  if (t) {
                    toast.info(t('chat.input.file_too_large', { limit: toMiB(FILE_IPC_MAX_BYTES_PER_ENTRY) }))
                  }
                  continue
                }
                const tempFilePath = await window.api.file.createTempFile(file.name)
                const arrayBuffer = await file.arrayBuffer()
                const uint8Array = new Uint8Array(arrayBuffer)
                await window.api.file.write(tempFilePath, uint8Array)
                const selectedFile = await getFileMetadataByPath(tempFilePath)
                if (selectedFile) {
                  setFiles((prevFiles) => [
                    ...prevFiles,
                    toComposerAttachment({
                      ...selectedFile,
                      origin_name: file.name
                    })
                  ])
                } else if (t) {
                  toast.info(t('chat.input.file_not_supported'))
                }
              } else {
                if (t) {
                  toast.info(t('chat.input.file_not_supported'))
                }
              }
              continue
            }

            const result = await readPathBackedClipboardEntry(filePath, extensionSet)
            if (result?.kind === 'directory') {
              if (onFolderPathPasted) {
                onFolderPathPasted(result.path)
              } else if (t) {
                toast.info(t('chat.input.file_not_supported'))
              }
            } else if (result?.kind === 'file') {
              setFiles((prevFiles) => [...prevFiles, result.attachment])
            } else if (t && !hasPathlessClipboardFile) {
              toast.info(t('chat.input.file_not_supported'))
            }
          } catch (error) {
            hasFileError = true
            logger.error('onPaste:', error as Error)
          }
        }
        if (hasFileError && t) {
          toast.error(t('chat.input.file_error'))
        }
      } catch (error) {
        logger.error('onPaste:', error as Error)
        if (t) {
          toast.error(t('chat.input.file_error'))
        }
      }
      return true
    }
    // 其他情况默认粘贴
    return false
  } catch (error) {
    logger.error('handlePaste error:', error as Error)
    return false
  }
}

/**
 * 设置最后聚焦的组件
 */
export const setLastFocusedComponent = (component: ComponentType) => {
  lastFocusedComponent = component
}

/**
 * 获取最后聚焦的组件
 */
export const getLastFocusedComponent = (): ComponentType => {
  return lastFocusedComponent
}

/**
 * 初始化全局粘贴事件监听
 * 应用启动时只调用一次
 */
export const init = () => {
  if (isInitialized) return

  // 添加全局粘贴事件监听
  document.addEventListener('paste', async (event) => {
    await handleGlobalPaste(event)
  })

  isInitialized = true
  logger.verbose('Global paste handler initialized')
}

/**
 * 注册组件的粘贴处理函数
 */
export const registerHandler = (component: ComponentType, handler: PasteHandler) => {
  if (!component) return () => undefined

  // Only log and update if the handler actually changes
  if (!handlers[component] || handlers[component] !== handler) {
    handlers[component] = handler
  }

  return () => {
    if (handlers[component] === handler) {
      delete handlers[component]
    }
  }
}

/**
 * 移除组件的粘贴处理函数
 */
export const unregisterHandler = (component: ComponentType, handler?: PasteHandler) => {
  if (!component || !handlers[component]) return

  if (handler && handlers[component] !== handler) {
    return
  }

  delete handlers[component]
}

/**
 * 全局粘贴处理函数，根据最后聚焦的组件路由粘贴事件
 */
const handleGlobalPaste = async (event: ClipboardEvent): Promise<boolean> => {
  // 如果当前有活动元素且是输入区域，不执行全局处理
  const activeElement = document.activeElement
  if (
    activeElement &&
    (activeElement.tagName === 'INPUT' ||
      activeElement.tagName === 'TEXTAREA' ||
      activeElement.getAttribute('contenteditable') === 'true')
  ) {
    return false
  }

  // 根据最后聚焦的组件调用相应处理程序
  if (lastFocusedComponent && handlers[lastFocusedComponent]) {
    const handler = handlers[lastFocusedComponent]
    if (handler) {
      return await handler(event)
    }
  }

  // 如果没有匹配的处理程序，默认使用inputbar处理
  if (handlers.inputbar) {
    const handler = handlers.inputbar
    if (handler) {
      return await handler(event)
    }
  }

  return false
}

export default {
  handlePaste,
  setLastFocusedComponent,
  getLastFocusedComponent,
  init,
  registerHandler,
  unregisterHandler
}
