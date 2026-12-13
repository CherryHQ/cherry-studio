import type { AppEdition } from '@shared/types/appEdition'

declare global {
  const __APP_EDITION__: AppEdition

  interface ImportMetaEnv {
    readonly MAIN_VITE_CHERRYAI_CLIENT_SECRET: string
    readonly MAIN_VITE_CHERRY_CLOUD_CLIENT_SECRET?: string
    readonly MAIN_VITE_CHERRY_CLOUD_API_ORIGIN?: string
    /** config-service that picks the Cherry Cloud region; the official one when unset. */
    readonly MAIN_VITE_CHERRY_CONFIG_ORIGIN?: string
    /** Cloud API origins per region, `cn=<origin>,global=<origin>`; the official ones when unset. */
    readonly MAIN_VITE_CHERRY_CLOUD_REGION_ORIGINS?: string
  }
}
