import { RefreshCw } from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Input,
  Label,
  NormalTooltip,
  RadioGroup,
  RadioGroupItem,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@cherrystudio/ui'
import { useSharedCacheSelector } from '@renderer/data/hooks/useCache'
import { ipcApi } from '@renderer/ipc'
import { IpcError } from '@shared/ipc/errors/IpcError'

import { ChannelPermissionMode } from './ChannelPermissionMode'
import type { ChannelData, ChannelFormProps } from './channelTypes'

type MatrixRoom = { roomId: string; label: string; encrypted: boolean; canSend: boolean }

export function MatrixForm(props: ChannelFormProps) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-col gap-3">
      {props.draft ? (
        <p className="text-muted-foreground text-xs">{t('agent.channels.matrix.draftHint')}</p>
      ) : (
        <MatrixConnectionFields channel={props.channel} />
      )}
      <ChannelPermissionMode {...props} />
    </div>
  )
}

function MatrixConnectionFields({ channel }: { channel: ChannelData }) {
  const { t } = useTranslation()
  const id = useId()
  const { id: channelId, config } = channel
  const [homeserverUrl, setHomeserverUrl] = useState(String(config.homeserver_url ?? ''))
  const [login, setLogin] = useState(() => ({ userId: String(config.user_id ?? '') }))
  const [mode, setMode] = useState('password')
  const [username, setUsername] = useState('')
  const [secret, setSecret] = useState('')
  const [rooms, setRooms] = useState<MatrixRoom[] | null>(null)
  const [roomName, setRoomName] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(Boolean(login.userId))
  const statusError = useSharedCacheSelector([`channel.status.${channelId}`] as const, ([status]) => status?.error)
  const errorMessage = (cause: unknown) =>
    cause instanceof IpcError ? cause.message : t('agent.channels.matrix.setupFailed')

  useEffect(() => {
    if (!login.userId) return
    let current = true
    void ipcApi
      .request('channel.matrix.list_rooms', { channelId })
      .then(
        (joined) => {
          if (current) setRooms(joined)
        },
        (cause: unknown) => {
          if (current) setError(cause instanceof IpcError ? cause.message : t('agent.channels.matrix.setupFailed'))
        }
      )
      .finally(() => {
        if (current) setBusy(false)
      })
    return () => {
      current = false
    }
  }, [channelId, login, t])

  async function signIn() {
    setBusy(true)
    setError('')
    const request = ipcApi.request('channel.matrix.login', {
      channelId,
      homeserverUrl: homeserverUrl.trim(),
      auth: mode === 'password' ? { mode, username, password: secret } : { mode: 'token', accessToken: secret }
    })
    setSecret('')
    try {
      const result = await request
      setHomeserverUrl(result.homeserverUrl)
      setRooms(null)
      setLogin(result)
    } catch (cause) {
      setError(errorMessage(cause))
      setBusy(false)
    }
  }

  async function roomAction(action: () => Promise<void>) {
    setBusy(true)
    setError('')
    try {
      await action()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const refreshRooms = async () => setRooms(await ipcApi.request('channel.matrix.list_rooms', { channelId }))
  const bindRoom = async (roomId: string) => {
    await ipcApi.request('channel.update', { channelId, updates: { configPatch: { room_id: roomId } } })
  }

  const secretLabel = mode === 'password' ? t('agent.channels.matrix.password') : t('agent.channels.matrix.accessToken')
  const roomLabel = t('agent.channels.matrix.room')
  const refreshLabel = t('common.refresh')

  return (
    <>
      <div className="grid grid-cols-2 gap-3">
        <div className="col-span-2">
          <Label htmlFor={`${id}-url`} className="mb-1 block font-normal text-xs">
            {t('agent.channels.matrix.homeserverUrl')}
          </Label>
          <Input
            id={`${id}-url`}
            className="h-8 text-sm"
            value={homeserverUrl}
            disabled={busy}
            type="url"
            onChange={(event) => setHomeserverUrl(event.target.value)}
          />
        </div>
        <div>
          <Label htmlFor={`${id}-auth`} className="mb-1 block font-normal text-xs">
            {t('agent.channels.matrix.authMode')}
          </Label>
          <Select
            value={mode}
            disabled={busy}
            onValueChange={(value) => {
              setMode(value)
              setSecret('')
            }}>
            <SelectTrigger id={`${id}-auth`} size="sm" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="password">{t('agent.channels.matrix.password')}</SelectItem>
              <SelectItem value="token">{t('agent.channels.matrix.accessToken')}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        {mode === 'password' && (
          <div>
            <Label htmlFor={`${id}-user`} className="mb-1 block font-normal text-xs">
              {t('agent.channels.matrix.username')}
            </Label>
            <Input
              id={`${id}-user`}
              className="h-8 text-sm"
              value={username}
              disabled={busy}
              autoComplete="username"
              onChange={(event) => setUsername(event.target.value)}
            />
          </div>
        )}
        <div className="col-span-2">
          <Label htmlFor={`${id}-secret`} className="mb-1 block font-normal text-xs">
            {secretLabel}
          </Label>
          <div className="flex flex-wrap gap-2">
            <Input
              id={`${id}-secret`}
              aria-describedby={mode === 'token' ? `${id}-token-hint` : undefined}
              className="h-8 min-w-32 flex-1 text-sm"
              value={secret}
              disabled={busy}
              type="password"
              autoComplete="off"
              onChange={(event) => setSecret(event.target.value)}
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void signIn()}
              disabled={
                busy || !homeserverUrl.trim() || (mode === 'password' ? !username.trim() || !secret : !secret.trim())
              }>
              {login.userId ? t('agent.channels.matrix.signInAgain') : t('agent.channels.matrix.signIn')}
            </Button>
          </div>
          {mode === 'token' && (
            <p id={`${id}-token-hint`} className="mt-1 text-muted-foreground text-xs">
              {t('agent.channels.matrix.tokenDedicatedHint')}
            </p>
          )}
        </div>
      </div>
      {login.userId && (
        <div className="flex flex-col gap-2">
          <p className="break-all text-muted-foreground text-xs">
            {t('agent.channels.matrix.signedInAs', { userId: login.userId })}
          </p>
          <div className="flex items-center gap-1">
            <Label id={`${id}-rooms`} className="font-normal text-xs">
              {roomLabel}
            </Label>
            <NormalTooltip content={refreshLabel}>
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={refreshLabel}
                disabled={busy}
                onClick={() => void roomAction(refreshRooms)}>
                <RefreshCw className="size-3.5" />
              </Button>
            </NormalTooltip>
          </div>
          {rooms?.length === 0 && <p className="text-muted-foreground text-xs">{t('agent.channels.matrix.noRooms')}</p>}
          <RadioGroup
            aria-labelledby={`${id}-rooms`}
            value={String(config.room_id ?? '')}
            disabled={busy}
            onValueChange={(roomId) => {
              if (rooms?.some((room) => room.roomId === roomId && !room.encrypted)) {
                void roomAction(() => bindRoom(roomId))
              }
            }}>
            {rooms?.map((room, index) => {
              const roomInputId = `${id}-room-${index}`
              return (
                <Label
                  key={room.roomId}
                  htmlFor={roomInputId}
                  className="flex items-center gap-2 break-all font-normal text-sm">
                  <RadioGroupItem id={roomInputId} value={room.roomId} disabled={room.encrypted} />
                  {room.encrypted
                    ? t('agent.channels.matrix.encryptedRoom', { room: room.label })
                    : room.canSend
                      ? room.label
                      : t('agent.channels.matrix.readOnlyRoom', { room: room.label })}
                </Label>
              )
            })}
          </RadioGroup>
          <div>
            <Label htmlFor={`${id}-new-room`} className="mb-1 block font-normal text-xs">
              {t('agent.channels.matrix.roomName')}
            </Label>
            <div className="flex flex-wrap gap-2">
              <Input
                id={`${id}-new-room`}
                className="h-8 min-w-32 flex-1 text-sm"
                value={roomName}
                disabled={busy || !rooms}
                maxLength={255}
                onChange={(event) => setRoomName(event.target.value)}
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy || !rooms || !roomName.trim()}
                onClick={() =>
                  void roomAction(async () => {
                    const { roomId } = await ipcApi.request('channel.matrix.create_room', {
                      channelId,
                      name: roomName.trim()
                    })
                    setRoomName('')
                    await refreshRooms()
                    await bindRoom(roomId)
                  })
                }>
                {t('agent.channels.matrix.createRoom')}
              </Button>
            </div>
          </div>
        </div>
      )}
      {busy && (
        <p role="status" className="text-muted-foreground text-xs">
          {t('common.loading')}
        </p>
      )}
      {error && (
        <p role="alert" className="text-destructive text-xs">
          {error}
        </p>
      )}
      {statusError && statusError !== error && (
        <p role="alert" className="text-destructive text-xs">
          {statusError}
        </p>
      )}
    </>
  )
}
