import { type ReactNode, useEffect, useRef, useState } from 'react'

import { dataApiService } from '@data/DataApiService'
import { useInvalidateCache } from '@renderer/data/hooks/useDataApi'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { InputFor } from '@shared/ipc/types'

import { AvatarPicker } from './AvatarPicker'
import { prepareAvatarImage } from './prepareAvatarImage'

type Props = {
  agentId: string
  emoji: string
  avatarSrc?: string
  fallbackIcon?: ReactNode
  ariaLabel: string
  portalContainer: HTMLElement | null
  size?: 'sm' | 'md' | 'lg'
  eyeTrackMouse?: boolean
  onChanged?: (next: { avatarSrc?: string; emoji: string }) => void
}

export function AgentAvatarPicker({
  agentId,
  emoji,
  avatarSrc,
  fallbackIcon,
  ariaLabel,
  portalContainer,
  size = 'md',
  eyeTrackMouse = false,
  onChanged
}: Props) {
  const invalidate = useInvalidateCache()
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState(false)
  const sessionRef = useRef({ active: true, pending: false })
  useEffect(() => {
    const session = { active: true, pending: false }
    sessionRef.current = session
    setPending(false)
    setOpen(false)
    return () => {
      session.active = false
    }
  }, [agentId])

  // The picker closes itself on an emoji pick, and 🎲 stays open for another roll.
  const save = async (intent: InputFor<'agent.set_avatar'>['avatar'] | File, keepOpen = false) => {
    const id = agentId
    const session = sessionRef.current
    if (session.pending) return
    session.pending = true
    setPending(true)
    try {
      let avatar: InputFor<'agent.set_avatar'>['avatar']
      if (intent instanceof File) {
        const data = await prepareAvatarImage(intent, () => session.active)
        if (!data) return
        avatar = { kind: 'image', data }
      } else {
        avatar = intent
      }
      if (!session.active) return
      await ipcApi.request('agent.set_avatar', { agentId: id, avatar })
      await invalidate([`/agents/${id}`, '/agents'])
      if (!session.active) return
      if (!keepOpen) setOpen(false)
      if (onChanged) {
        const data = await dataApiService.get(`/agents/${id}`)
        if (session.active) onChanged({ avatarSrc: data.avatarSrc, emoji: data.configuration?.avatar ?? '🤖' })
      }
    } catch (error: any) {
      if (session.active) toast.error(error.message)
    } finally {
      session.pending = false
      if (session.active) setPending(false)
    }
  }

  return (
    <AvatarPicker
      emoji={emoji}
      imageSrc={avatarSrc}
      fallbackIcon={fallbackIcon}
      open={open}
      onOpenChange={setOpen}
      onEmojiChange={(next) => void save({ kind: 'emoji', emoji: next }, true)}
      onPresetSelect={(preset, keepOpen, color) => void save({ kind: 'preset', preset, color }, keepOpen)}
      onUpload={(file) => void save(file)}
      onReset={() => void save({ kind: 'default' })}
      ariaLabel={ariaLabel}
      pending={pending}
      portalContainer={portalContainer}
      size={size}
      eyeTrackMouse={eyeTrackMouse}
    />
  )
}
