import { useEffect, useRef } from 'react'

import { dataUrlToBlob } from '@renderer/utils/image'

export function ToolAudioBlock({ data, url, mimeType }: { data?: string; url?: string; mimeType: string }) {
  const ref = useRef<HTMLAudioElement>(null)
  useEffect(() => {
    if (url) {
      if (ref.current) ref.current.src = url
      return
    }
    if (!data) return
    const objectUrl = URL.createObjectURL(dataUrlToBlob(`data:${mimeType};base64,${data}`))
    if (ref.current) ref.current.src = objectUrl
    return () => URL.revokeObjectURL(objectUrl)
  }, [data, url, mimeType])
  return <audio ref={ref} controls preload="none" className="max-w-full" />
}
