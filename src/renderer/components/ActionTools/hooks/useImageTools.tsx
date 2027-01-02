import type { RefObject } from 'react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { loggerService } from '@logger'
import { useTheme } from '@renderer/hooks/useTheme'
import { ImagePreviewService } from '@renderer/services/ImagePreviewService'
import { toast } from '@renderer/services/toast'
import { download as downloadFile } from '@renderer/utils/download'
import { resolveElementSurfaceBackground, svgToPngBlob, svgToSvgBlob } from '@renderer/utils/image'

const logger = loggerService.withContext('usePreviewToolHandlers')

interface ImageToolsActionDeps {
  containerRef: RefObject<HTMLDivElement | null>
  imgSelector: string
  prefix: string
  t: (key: string) => string
  transformRef: RefObject<{ scale: number; x: number; y: number }>
}

function createImageToolsActions(depsRef: { current: ImageToolsActionDeps }) {
  const getImgElement = (): SVGElement | null => {
    const { containerRef, imgSelector } = depsRef.current
    if (!containerRef.current) return null

    // 优先尝试从 Shadow DOM 中查找
    const shadowRoot = containerRef.current.shadowRoot
    if (shadowRoot) {
      return shadowRoot.querySelector<SVGElement>(imgSelector)
    }

    // 降级到常规 DOM 查找
    return containerRef.current.querySelector<SVGElement>(imgSelector)
  }

  const getCleanImgElement = (): SVGElement | null => {
    const imgElement = getImgElement()
    if (!imgElement) return null

    const clonedElement = imgElement.cloneNode(true) as SVGElement
    clonedElement.style.transform = ''
    clonedElement.style.transformOrigin = ''
    return clonedElement
  }

  const getCurrentPosition = () => {
    const { transformRef } = depsRef.current
    const imgElement = getImgElement()
    if (!imgElement) return transformRef.current

    const transform = imgElement.style.transform
    if (!transform || transform === 'none') return transformRef.current

    // 使用CSS矩阵解析
    const matrix = new DOMMatrix(transform)
    return { x: matrix.m41, y: matrix.m42 }
  }

  const applyTransform = (element: SVGElement | null, x: number, y: number, scale: number) => {
    if (!element) return
    element.style.transformOrigin = 'top left'
    element.style.transform = `translate(${x}px, ${y}px) scale(${scale})`
  }

  const pan = (dx: number, dy: number, absolute = false) => {
    const { transformRef } = depsRef.current
    const currentPos = getCurrentPosition()
    const newX = absolute ? dx : currentPos.x + dx
    const newY = absolute ? dy : currentPos.y + dy

    transformRef.current.x = newX
    transformRef.current.y = newY

    const imgElement = getImgElement()
    applyTransform(imgElement, newX, newY, transformRef.current.scale)
  }

  const zoom = (delta: number, absolute = false) => {
    const { transformRef } = depsRef.current
    const newScale = absolute
      ? Math.max(0.1, Math.min(3, delta))
      : Math.max(0.1, Math.min(3, transformRef.current.scale + delta))

    transformRef.current.scale = newScale

    const imgElement = getImgElement()
    applyTransform(imgElement, transformRef.current.x, transformRef.current.y, newScale)
  }

  const copy = async () => {
    const { t } = depsRef.current
    try {
      const imgElement = getCleanImgElement()
      if (!imgElement) return false

      const blob = await svgToPngBlob(imgElement)
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
      toast.success(t('message.copy.success'))
      return true
    } catch (error) {
      logger.error('Copy failed:', error as Error)
      toast.error(t('message.copy.failed'))
      return false
    }
  }

  const download = async (format: 'svg' | 'png') => {
    const { prefix, t } = depsRef.current
    try {
      const imgElement = getCleanImgElement()
      if (!imgElement) return

      const timestamp = Date.now()

      if (format === 'svg') {
        const blob = svgToSvgBlob(imgElement)
        const url = URL.createObjectURL(blob)
        await downloadFile(url, `${prefix}-${timestamp}.svg`)
        URL.revokeObjectURL(url)
      } else {
        const blob = await svgToPngBlob(imgElement)
        const pngUrl = URL.createObjectURL(blob)
        await downloadFile(pngUrl, `${prefix}-${timestamp}.png`)
        URL.revokeObjectURL(pngUrl)
      }
    } catch (error) {
      logger.error('Download failed:', error as Error)
      toast.error(t('message.download.failed'))
    }
  }

  const dialog = async () => {
    const { t } = depsRef.current
    try {
      const liveElement = getImgElement()
      const imgElement = getCleanImgElement()
      if (!liveElement || !imgElement) return

      const backgroundColor = resolveElementSurfaceBackground(liveElement)
      await ImagePreviewService.show(imgElement, { format: 'svg', backgroundColor })
    } catch (error) {
      logger.error('Dialog preview failed:', error as Error)
      toast.error(t('message.dialog.failed'))
    }
  }

  const getCurrentTransform = () => {
    const { transformRef } = depsRef.current
    return {
      scale: transformRef.current.scale,
      x: transformRef.current.x,
      y: transformRef.current.y
    }
  }

  return {
    applyTransform,
    copy,
    dialog,
    download,
    getCurrentPosition,
    getCurrentTransform,
    getImgElement,
    pan,
    zoom
  }
}

/**
 * 使用图像处理工具的自定义Hook
 * 提供图像缩放、复制和下载功能
 */
export const useImageTools = (
  containerRef: RefObject<HTMLDivElement | null>,
  options: {
    prefix: string
    imgSelector: string
    enableDrag?: boolean
    enableWheelZoom?: boolean
  }
) => {
  const transformRef = useRef({ scale: 1, x: 0, y: 0 }) // 管理变换状态
  const { imgSelector, prefix, enableDrag, enableWheelZoom } = options
  const { t } = useTranslation()
  const { theme } = useTheme()

  const [depsRef] = useState<{ current: ImageToolsActionDeps }>(() => ({
    current: { containerRef, imgSelector, prefix, t, transformRef }
  }))
  useLayoutEffect(() => {
    depsRef.current = { containerRef, imgSelector, prefix, t, transformRef }
  }, [depsRef, containerRef, imgSelector, prefix, t])
  const [actions] = useState(() => createImageToolsActions(depsRef))

  // 拖拽平移支持
  useEffect(() => {
    if (!enableDrag || !containerRef.current) return

    const container = containerRef.current
    const startPos = { x: 0, y: 0 }

    const handleMouseMove = (e: MouseEvent) => {
      const dx = e.clientX - startPos.x
      const dy = e.clientY - startPos.y

      // 直接使用 transformRef 中的初始偏移量进行计算
      const newX = transformRef.current.x + dx
      const newY = transformRef.current.y + dy

      const imgElement = actions.getImgElement()
      // 实时应用变换，但不更新 ref，避免累积误差
      actions.applyTransform(imgElement, newX, newY, transformRef.current.scale)
      e.preventDefault()
    }

    const handleMouseUp = (e: MouseEvent) => {
      document.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('mouseup', handleMouseUp)

      container.style.cursor = 'default'

      // 拖拽结束后，计算最终位置并更新 ref
      const dx = e.clientX - startPos.x
      const dy = e.clientY - startPos.y
      transformRef.current.x += dx
      transformRef.current.y += dy
    }

    const handleMouseDown = (e: MouseEvent) => {
      if (e.button !== 0) return // 只响应左键

      // 每次拖拽开始时，都以 ref 中当前的位置为基准
      const currentPos = actions.getCurrentPosition()
      transformRef.current.x = currentPos.x
      transformRef.current.y = currentPos.y

      startPos.x = e.clientX
      startPos.y = e.clientY

      container.style.cursor = 'grabbing'
      e.preventDefault()

      document.addEventListener('mousemove', handleMouseMove)
      document.addEventListener('mouseup', handleMouseUp)
    }

    container.addEventListener('mousedown', handleMouseDown)

    return () => {
      container.removeEventListener('mousedown', handleMouseDown)
      // 清理以防万一，例如组件在拖拽过程中被卸载
      document.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('mouseup', handleMouseUp)
    }
  }, [actions, containerRef, enableDrag])

  // 滚轮缩放支持
  useEffect(() => {
    if (!enableWheelZoom || !containerRef.current) return

    const container = containerRef.current

    const handleWheel = (e: WheelEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.target) {
        // 确认事件发生在容器内部
        if (container.contains(e.target as Node)) {
          e.preventDefault()
          e.stopPropagation()
          const delta = e.deltaY < 0 ? 0.1 : -0.1
          actions.zoom(delta)
        }
      }
    }

    container.addEventListener('wheel', handleWheel, { passive: false })
    return () => container.removeEventListener('wheel', handleWheel)
  }, [actions, containerRef, enableWheelZoom])

  // 切换主题时重置变换
  useEffect(() => {
    actions.pan(0, 0, true)
    actions.zoom(1, true)
  }, [actions, containerRef, imgSelector, theme])

  return {
    zoom: actions.zoom,
    pan: actions.pan,
    copy: actions.copy,
    download: actions.download,
    dialog: actions.dialog,
    getCurrentTransform: actions.getCurrentTransform
  }
}
