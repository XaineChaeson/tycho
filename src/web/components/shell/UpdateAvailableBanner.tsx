import { RefreshCw } from 'lucide-react'
import { useLocale } from '../../lib/i18n-react.ts'
import { sessionStore, useSession } from '../../lib/store.ts'
import { Button } from '../ui/index.ts'

export function UpdateAvailableBanner() {
  const { tr } = useLocale()
  const session = useSession()

  if (!session.webUpdateAvailable || session.webUpdateDismissed) return null

  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      data-testid="web-update-banner"
      data-host-build={session.hostWebBuildId || undefined}
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-status-info-stroke bg-status-info-bg px-4 py-2 text-caption text-status-info-fg transition-[opacity,translate] duration-[var(--duration-normal)] ease-enter starting:-translate-y-2 starting:opacity-0 motion-reduce:starting:translate-y-0"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2 font-medium">
        <RefreshCw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 break-words">
          {tr('控制台已发布新版本，刷新页面即可使用最新界面')}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button size="sm" variant="primary" onClick={() => window.location.reload()}>
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{tr('立即刷新')}</span>
        </Button>
        <Button size="sm" variant="ghost" onClick={() => sessionStore.dismissWebUpdate()}>
          {tr('稍后')}
        </Button>
      </div>
    </div>
  )
}
