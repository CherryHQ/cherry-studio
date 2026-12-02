import { ipcApi } from '@renderer/ipc'
import { appEditionService } from '@renderer/services/AppEditionService'
import type { InputFor } from '@shared/ipc/types'

import { openExternalWebsite } from './website'

export async function openCherryCloudAccountPortal({
  scopeId
}: Partial<InputFor<'cherry_cloud.account_portal.open'>> = {}): Promise<{ outcome: 'opened' | 'superseded' }> {
  return ipcApi.request('cherry_cloud.account_portal.open', {
    scopeId: scopeId ?? (await ipcApi.request('cherry_cloud.status.get')).scopeId
  })
}

// The official website has no test deployment, so every China-edition build links the production FAQ.
const CN_SUBSCRIPTION_FAQ_URL = 'https://cherryai.com.cn/subscription/faq'

/** The global path is a placeholder until the web team provides that edition's subscription FAQ page. */
export async function openCherryCloudFaq(): Promise<void> {
  if (appEditionService.getEdition() === 'cn') return openExternalWebsite(CN_SUBSCRIPTION_FAQ_URL)
  const origin = await ipcApi.request('cherry_cloud.account_origin.get')
  return openExternalWebsite(new URL('/account/faq', origin).toString())
}
