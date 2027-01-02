import * as React from 'react'

import type { ImagePreviewTransform } from './types'

export interface ImagePreviewTransformOptions {
  initialTransform?: Partial<ImagePreviewTransform>
  maxZoom?: number
  minZoom?: number
  zoomStep?: number
}

export type ImagePreviewTransformUpdate =
  | Partial<ImagePreviewTransform>
  | ((current: ImagePreviewTransform) => Partial<ImagePreviewTransform>)

export interface ImagePreviewTransformControls {
  canZoomIn: boolean
  canZoomOut: boolean
  flipHorizontal: () => void
  flipVertical: () => void
  maxZoom: number
  minZoom: number
  reset: () => void
  rotateLeft: () => void
  rotateRight: () => void
  transform: ImagePreviewTransform
  update: (update: ImagePreviewTransformUpdate) => void
  zoomIn: () => void
  zoomOut: () => void
}

const DEFAULT_TRANSFORM: ImagePreviewTransform = {
  flipX: false,
  flipY: false,
  offsetX: 0,
  offsetY: 0,
  rotation: 0,
  zoom: 1
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))
const normalizeRotate = (value: number) => ((value % 360) + 360) % 360
const toFiniteNumber = (value: number | undefined, fallback: number) =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback

const normalizeTransform = (
  transform: Partial<ImagePreviewTransform> | undefined,
  minZoom: number,
  maxZoom: number
): ImagePreviewTransform => ({
  flipX: transform?.flipX ?? DEFAULT_TRANSFORM.flipX,
  flipY: transform?.flipY ?? DEFAULT_TRANSFORM.flipY,
  offsetX: toFiniteNumber(transform?.offsetX, DEFAULT_TRANSFORM.offsetX),
  offsetY: toFiniteNumber(transform?.offsetY, DEFAULT_TRANSFORM.offsetY),
  rotation: normalizeRotate(toFiniteNumber(transform?.rotation, DEFAULT_TRANSFORM.rotation)),
  zoom: clamp(toFiniteNumber(transform?.zoom, DEFAULT_TRANSFORM.zoom), minZoom, maxZoom)
})

const transformsEqual = (left: ImagePreviewTransform, right: ImagePreviewTransform) =>
  left.flipX === right.flipX &&
  left.flipY === right.flipY &&
  left.offsetX === right.offsetX &&
  left.offsetY === right.offsetY &&
  left.rotation === right.rotation &&
  left.zoom === right.zoom

interface ImagePreviewTransformActionDeps {
  initialValue: ImagePreviewTransform
  maxZoom: number
  minZoom: number
  setTransform: React.Dispatch<React.SetStateAction<ImagePreviewTransform>>
  zoomStep: number
}

function createImagePreviewTransformActions(depsRef: { current: ImagePreviewTransformActionDeps }) {
  const update = (nextUpdate: ImagePreviewTransformUpdate) => {
    const { maxZoom, minZoom, setTransform } = depsRef.current
    setTransform((current) => {
      const patch = typeof nextUpdate === 'function' ? nextUpdate(current) : nextUpdate
      const next = normalizeTransform({ ...current, ...patch }, minZoom, maxZoom)
      return transformsEqual(current, next) ? current : next
    })
  }

  const reset = () => {
    const { initialValue, setTransform } = depsRef.current
    setTransform(initialValue)
  }

  const zoomIn = () => {
    const { zoomStep } = depsRef.current
    update((current) => ({ zoom: current.zoom + zoomStep }))
  }

  const zoomOut = () => {
    const { zoomStep } = depsRef.current
    update((current) => ({ zoom: current.zoom - zoomStep }))
  }

  const rotateLeft = () => {
    update((current) => ({ offsetX: 0, offsetY: 0, rotation: current.rotation - 90 }))
  }

  const rotateRight = () => {
    update((current) => ({ offsetX: 0, offsetY: 0, rotation: current.rotation + 90 }))
  }

  const flipHorizontal = () => {
    // Reflect the rotation too, so the local-axis flip acts along the screen axis.
    update((current) => ({ flipX: !current.flipX, rotation: -current.rotation }))
  }

  const flipVertical = () => {
    update((current) => ({ flipY: !current.flipY, rotation: -current.rotation }))
  }

  return {
    flipHorizontal,
    flipVertical,
    reset,
    rotateLeft,
    rotateRight,
    update,
    zoomIn,
    zoomOut
  }
}

export function useImagePreviewTransform({
  initialTransform,
  maxZoom = 5,
  minZoom = 1,
  zoomStep = 0.25
}: ImagePreviewTransformOptions = {}): ImagePreviewTransformControls {
  if (minZoom > maxZoom) {
    throw new Error('useImagePreviewTransform requires minZoom <= maxZoom')
  }

  if (zoomStep <= 0 || !Number.isFinite(zoomStep)) {
    throw new Error('useImagePreviewTransform requires zoomStep > 0')
  }

  const initialValue = React.useMemo(
    () => normalizeTransform(initialTransform, minZoom, maxZoom),
    [initialTransform, maxZoom, minZoom]
  )
  const [transform, setTransform] = React.useState<ImagePreviewTransform>(initialValue)

  const [depsRef] = React.useState<{ current: ImagePreviewTransformActionDeps }>(() => ({
    current: { initialValue, maxZoom, minZoom, setTransform, zoomStep }
  }))
  React.useLayoutEffect(() => {
    depsRef.current = { initialValue, maxZoom, minZoom, setTransform, zoomStep }
  }, [depsRef, initialValue, maxZoom, minZoom, setTransform, zoomStep])
  const [actions] = React.useState(() => createImagePreviewTransformActions(depsRef))

  return {
    canZoomIn: transform.zoom < maxZoom,
    canZoomOut: transform.zoom > minZoom,
    flipHorizontal: actions.flipHorizontal,
    flipVertical: actions.flipVertical,
    maxZoom,
    minZoom,
    reset: actions.reset,
    rotateLeft: actions.rotateLeft,
    rotateRight: actions.rotateRight,
    transform,
    update: actions.update,
    zoomIn: actions.zoomIn,
    zoomOut: actions.zoomOut
  }
}
