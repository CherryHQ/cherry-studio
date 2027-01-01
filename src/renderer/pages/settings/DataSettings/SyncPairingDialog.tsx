import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Textarea
} from '@cherrystudio/ui'
import CopyButton from '@renderer/components/CopyButton'
import { ipcApi } from '@renderer/ipc'
import {
  type OfficialPairingRequest,
  officialPairingFingerprintSchema,
  officialPairingRequestSchema,
  type OfficialPairingResponse,
  officialPairingResponseSchema
} from '@shared/data/preference/officialSyncPairingSchemas'
import type { PreferenceSyncStatus } from '@shared/ipc/schemas/preferenceSync'
import type { OutputFor } from '@shared/ipc/types'

import SyncTargetDetails from './SyncTargetDetails'

type PairingArtifact = { body: OfficialPairingRequest | OfficialPairingResponse; fingerprint: string }
type PairingReview = { request: OfficialPairingRequest } | { response: OfficialPairingResponse }

export default function SyncPairingDialog({
  mode,
  onClose,
  onLinked
}: {
  mode: 'join' | 'approve'
  onClose: () => void
  onLinked: (status: PreferenceSyncStatus) => void
}) {
  const { t } = useTranslation()
  const [request, setRequest] = useState<OutputFor<'preference_sync.official.pairing.begin'>>()
  const [response, setResponse] = useState<OutputFor<'preference_sync.official.pairing.approve'>>()
  const [review, setReview] = useState<PairingReview>()
  const [source, setSource] = useState('')
  const [fingerprint, setFingerprint] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState(false)

  const joining = mode === 'join'
  const receivedLabel = t(joining ? 'settings.data.sync.pairing_response' : 'settings.data.sync.pairing_request')
  const showInput = !review && (joining ? !!request : !response)

  function inspect() {
    try {
      const parsed = JSON.parse(source)
      setReview(
        joining
          ? { response: officialPairingResponseSchema.parse(parsed) }
          : { request: officialPairingRequestSchema.parse(parsed) }
      )
      setFailure(false)
    } catch {
      setFailure(true)
    }
  }

  async function submit() {
    setBusy(true)
    setFailure(false)
    try {
      if (!review) {
        setRequest(await ipcApi.request('preference_sync.official.pairing.begin'))
      } else if ('request' in review) {
        setResponse(
          await ipcApi.request('preference_sync.official.pairing.approve', {
            request: review.request,
            fingerprint,
            confirmed: true
          })
        )
        setReview(undefined)
      } else {
        onLinked(
          await ipcApi.request('preference_sync.official.pairing.finish', {
            response: review.response,
            fingerprint,
            confirmed: true
          })
        )
      }
    } catch {
      setFailure(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>
            {t(joining ? 'settings.data.sync.pairing_join' : 'settings.data.sync.pairing_approve')}
          </DialogTitle>
          <DialogDescription>{t('settings.data.sync.pairing_description')}</DialogDescription>
        </DialogHeader>
        {request && !review && <PairingOutput artifact={{ body: request.request, fingerprint: request.fingerprint }} />}
        {response && <PairingOutput artifact={{ body: response.response, fingerprint: response.fingerprint }} />}
        {showInput && (
          <div className="space-y-2">
            <Label htmlFor="sync-pairing-packet">{receivedLabel}</Label>
            <Textarea.Input
              id="sync-pairing-packet"
              dir="ltr"
              autoComplete="off"
              spellCheck={false}
              maxLength={10_000}
              placeholder={receivedLabel}
              value={source}
              onValueChange={setSource}
            />
          </div>
        )}
        {review && (
          <>
            {'response' in review ? (
              <SyncTargetDetails target={review.response.target} />
            ) : (
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
                <dt>{t('settings.data.sync.official_account')}</dt>
                <dd dir="ltr" className="m-0 font-mono text-xs wrap-anywhere">
                  {review.request.accountId}
                </dd>
                <dt>{t('settings.data.sync.device')}</dt>
                <dd dir="ltr" className="m-0 font-mono text-xs wrap-anywhere">
                  {review.request.deviceId}
                </dd>
              </dl>
            )}
            <div className="space-y-2">
              <Label htmlFor="sync-pairing-fingerprint">{t('settings.data.sync.pairing_peer_fingerprint')}</Label>
              <Input
                id="sync-pairing-fingerprint"
                dir="ltr"
                autoComplete="off"
                spellCheck={false}
                maxLength={43}
                value={fingerprint}
                onChange={(event) => setFingerprint(event.target.value)}
              />
            </div>
          </>
        )}
        {failure && (
          <p role="alert" className="text-sm text-destructive">
            {t('settings.data.sync.action_failed')}
          </p>
        )}
        <DialogFooter>
          {review && (
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setReview(undefined)
                setFingerprint('')
                setFailure(false)
              }}>
              {t('common.back')}
            </Button>
          )}
          <Button variant="outline" disabled={busy} onClick={onClose}>
            {t('common.close')}
          </Button>
          {showInput && (
            <Button disabled={!source.trim()} onClick={inspect}>
              {t('settings.data.sync.review')}
            </Button>
          )}
          {((joining && !request) || review) && (
            <Button
              disabled={busy || (!!review && !officialPairingFingerprintSchema.safeParse(fingerprint).success)}
              onClick={() => void submit()}>
              {t(
                busy
                  ? 'common.loading'
                  : !review
                    ? 'settings.data.sync.pairing_begin'
                    : joining
                      ? 'settings.data.sync.enable'
                      : 'common.confirm'
              )}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function PairingOutput({ artifact }: { artifact: PairingArtifact }) {
  const { t } = useTranslation()
  const code = JSON.stringify(artifact.body)
  const label = t(
    'recipient' in artifact.body ? 'settings.data.sync.pairing_request' : 'settings.data.sync.pairing_response'
  )
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-4">
        <span className="text-sm">{label}</span>
        <CopyButton tooltip={label} textToCopy={code} aria-label={`${t('common.copy')} ${label}`} />
      </div>
      <Label htmlFor="sync-pairing-own-fingerprint">{t('settings.data.sync.pairing_fingerprint')}</Label>
      <Input id="sync-pairing-own-fingerprint" className="font-mono" dir="ltr" readOnly value={artifact.fingerprint} />
    </div>
  )
}
