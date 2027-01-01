import i18next from 'i18next'

import type { PluginNotificationInput } from '@cherrystudio/plugin-sdk/api'
import type { PluginPage } from '@cherrystudio/plugin-sdk/page'
import { definePage } from '@cherrystudio/plugin-sdk/page/react'
import { getToastUtilities } from '@cherrystudio/ui'

import { avatarBatchSize, avatarUrlLimit, isPageRead } from '../pageCalls'
import type { GitHubPageContract, GitHubModel } from '../server/pageContract'

// Collect visible portraits into one page read per batch, including repeated authors.
function avatarLoader(read: (urls: string[]) => Promise<(string | null)[]>) {
  const pending = new Map<string, Array<(image: string | null) => void>>()
  async function flush() {
    while (pending.size) {
      const urls = Array.from(pending.keys()).slice(0, avatarBatchSize)
      const images = await read(urls).catch(() => [])
      urls.forEach((url, index) => {
        for (const resolve of pending.get(url)!) resolve(images[index] ?? null)
        pending.delete(url)
      })
    }
  }
  return (url: string) =>
    new Promise<string | null>((resolve) => {
      if (url.length > avatarUrlLimit) return resolve(null)
      if (!pending.size) queueMicrotask(() => void flush())
      const batch = pending.get(url)
      if (batch) batch.push(resolve)
      else pending.set(url, [resolve])
    })
}

async function setup(page: PluginPage<GitHubModel>) {
  const github = page.client<GitHubPageContract>(isPageRead)
  const toast = getToastUtilities()
  const i18n = i18next.createInstance()
  const [lng] = Intl.getCanonicalLocales(page.locale)
  await i18n.init({
    lng,
    fallbackLng: false,
    keySeparator: false,
    interpolation: { escapeValue: false },
    resources: { [lng]: { translation: page.data.labels } }
  })
  return {
    github,
    avatar: avatarLoader((urls) => github.avatar.read({ urls })),
    translation: { t: (key: string, vars?: Record<string, unknown>): string => i18n.t(key, vars) },
    windowApi: {
      notify({ level, title, description }: PluginNotificationInput) {
        toast[level === 'warn' ? 'warning' : level]({ title, description })
      },
      async openExternalUrl(url: string) {
        await github.window.openUrl({ url })
      }
    }
  }
}

export const { Page: GitHubPage, usePage: useGitHubPage, usePageInvalidation } = definePage(setup)

export function usePluginTranslation() {
  return useGitHubPage().translation
}
export function useGitHubClient() {
  return useGitHubPage().github
}
export function useWindow() {
  return useGitHubPage().windowApi
}
