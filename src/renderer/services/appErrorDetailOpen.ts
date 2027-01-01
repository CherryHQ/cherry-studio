import type { AppErrorDetailRequest } from '@renderer/services/AppErrorDetailService'

import { showDetailOpenFailed } from './appErrorDetailOpenFailed'

// The fallback lives in its own module so AppErrorDetailService can use it without importing this loader back.
export { showDetailOpenFailed }

export function openLoadedErrorDetail(request: AppErrorDetailRequest): void {
  void import('@renderer/services/AppErrorDetailService')
    .then(({ appErrorDetailService }) => appErrorDetailService.openAppErrorDetail(request))
    .catch(() => showDetailOpenFailed(() => openLoadedErrorDetail(request)))
}
