import { ArrowRight, Check, Copy } from 'lucide-react'
import { QRCodeSVG } from 'qrcode.react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import { Button, Spinner, Tabs, TabsList, TabsTrigger, Tooltip } from '@cherrystudio/ui'
import googlePlayLogo from '@renderer/assets/images/deviceConnections/google-play.png'
import { useAppEdition } from '@renderer/hooks/useAppEdition'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'

const IOS_APP_STORE_URL = 'https://apps.apple.com/app/id6809783714'
const GOOGLE_PLAY_URL = 'https://play.google.com/store/apps/details?id=com.cherryai.cherrystudio_app'

interface DeviceDownloadStepProps {
  onContinue: () => void
}

export function DeviceDownloadStep({ onContinue }: DeviceDownloadStepProps) {
  const { t } = useTranslation()
  const edition = useAppEdition()
  const [platform, setPlatform] = useState<'ios' | 'android'>('ios')
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const {
    data: androidUrl,
    error,
    isValidating,
    mutate
  } = useSWR(
    platform === 'android' ? 'app.mobile.get_android_download_url' : null,
    () => ipcApi.request('app.mobile.get_android_download_url'),
    { shouldRetryOnError: false }
  )

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const currentUrl = platform === 'ios' ? IOS_APP_STORE_URL : androidUrl
  const qrTitle = platform === 'ios' ? t('deviceConnections.download.ios') : t('deviceConnections.download.android')

  const handlePlatformChange = (value: string) => {
    if (value === 'ios' || value === 'android') {
      setPlatform(value)
      setCopied(false)
    }
  }

  const handleOpenDownload = () => {
    if (!currentUrl) return
    void ipcApi.request('system.shell.open_external_website', currentUrl)
  }

  const handleCopyLink = async () => {
    if (!currentUrl) return
    try {
      await navigator.clipboard.writeText(currentUrl)
      setCopied(true)
      toast.success(t('deviceConnections.download.linkCopied'))
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => setCopied(false), 2000)
    } catch {
      toast.error(t('common.copy_failed'))
    }
  }

  return (
    <div className="min-w-0 px-4">
      <div className="flex flex-col gap-6 @md:flex-row @md:items-start @md:justify-between">
        <div className="flex min-w-0 flex-1 flex-col items-start">
          <h2 className="m-0 max-w-full wrap-break-word text-[28px] leading-[1.25] font-bold tracking-tight text-foreground">
            {t('deviceConnections.download.heading')}
          </h2>
          <p className="mt-3 w-full max-w-[304px] wrap-break-word text-[13.5px] leading-[1.65] text-muted-foreground">
            {t('deviceConnections.download.onboardingDescription')}
          </p>

          <Tabs value={platform} onValueChange={handlePlatformChange} className="mt-5 max-w-full">
            <TabsList className="h-10 max-w-full rounded-xl bg-foreground/[0.06] p-1 dark:bg-foreground/[0.08]">
              <TabsTrigger
                value="ios"
                className="min-w-0 rounded-[9px] px-3 @xs:min-w-[76px] @xs:px-4 text-sm font-medium text-muted-foreground data-[state=active]:bg-background data-[state=active]:font-semibold data-[state=active]:text-foreground data-[state=active]:shadow-xs">
                {t('deviceConnections.download.platform.ios')}
              </TabsTrigger>
              <TabsTrigger
                value="android"
                className="min-w-0 rounded-[9px] px-3 @xs:min-w-[92px] @xs:px-4 text-sm font-medium text-muted-foreground data-[state=active]:bg-background data-[state=active]:font-semibold data-[state=active]:text-foreground data-[state=active]:shadow-xs">
                {t('deviceConnections.download.platform.android')}
              </TabsTrigger>
            </TabsList>
          </Tabs>

          <div className="mt-5 flex max-w-full flex-wrap items-center gap-3">
            <Button
              type="button"
              variant="outline"
              size="lg"
              className="h-auto max-w-full shrink py-1.5 text-center whitespace-normal"
              disabled={!currentUrl}
              onClick={handleOpenDownload}>
              {platform === 'ios'
                ? t('deviceConnections.download.openAppStore')
                : t('deviceConnections.download.downloadApk')}
            </Button>

            {platform === 'android' && edition === 'global' && (
              <Tooltip content={t('deviceConnections.download.googlePlay')} asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  aria-label={t('deviceConnections.download.googlePlay')}
                  onClick={() => void ipcApi.request('system.shell.open_external_website', GOOGLE_PLAY_URL)}>
                  <img src={googlePlayLogo} alt="" className="size-4" />
                </Button>
              </Tooltip>
            )}

            <Button
              type="button"
              variant="ghost"
              size="lg"
              disabled={!currentUrl}
              onClick={() => void handleCopyLink()}
              className={cn(
                'h-auto max-w-full shrink py-1.5 text-start whitespace-normal gap-1.5 px-2 font-normal text-muted-foreground hover:bg-transparent hover:text-foreground',
                copied && 'text-foreground'
              )}>
              {copied ? (
                <Check className="size-4 text-emerald-600 dark:text-emerald-400" />
              ) : (
                <Copy className="size-4" />
              )}
              <span className="min-w-0 wrap-break-word">{t('deviceConnections.download.copyLink')}</span>
            </Button>
          </div>
        </div>

        <div
          className={cn(
            'flex max-w-full shrink-0 justify-center bg-[#efefef] dark:bg-muted',
            currentUrl
              ? 'aspect-square w-[min(200px,calc(100cqh-8px))] rounded-[clamp(10px,10cqh,20px)] p-[clamp(6px,7cqh,14px)]'
              : 'min-h-[min(200px,calc(100cqh-8px))] w-[200px] rounded-[20px] p-3.5'
          )}>
          <div
            className={cn(
              'flex flex-col items-center justify-center bg-white text-center',
              currentUrl
                ? 'size-full rounded-[clamp(7px,6.5cqh,13px)] p-[clamp(5px,5cqh,10px)]'
                : 'w-full rounded-[13px] p-2.5'
            )}>
            {currentUrl ? (
              <QRCodeSVG value={currentUrl} size={152} className="size-full min-h-0 min-w-0" title={qrTitle} />
            ) : error && !isValidating ? (
              <div className="flex flex-col items-center justify-center gap-2.5 text-xs text-neutral-600">
                <p role="alert" className="m-0">
                  {t('deviceConnections.download.loadFailed')}
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="text-neutral-900"
                  onClick={() => void mutate()}>
                  {t('common.retry')}
                </Button>
              </div>
            ) : (
              <div role="status" className="text-neutral-600">
                <Spinner text={t('common.loading')} />
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="mt-9 flex min-w-0 justify-end-safe">
        <Button
          type="button"
          size="lg"
          className="h-auto max-w-full shrink py-1.5 text-center whitespace-normal"
          onClick={onContinue}>
          <span className="min-w-0 wrap-break-word">{t('deviceConnections.guide.continue')}</span>
          <ArrowRight className="size-4 shrink-0 rtl:rotate-180" />
        </Button>
      </div>
    </div>
  )
}
