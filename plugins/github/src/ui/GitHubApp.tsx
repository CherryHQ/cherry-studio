import '@cherrystudio/ui/styles/typography.css'
import './page.css'
import { RefreshCw } from 'lucide-react'

import { Button, Center, Skeleton, ToastViewport } from '@cherrystudio/ui'

import { CreatePullRequest } from './CreatePullRequest'
import { GitHubIssuesPage } from './GitHubIssuesPage'
import { GitHubPrInboxPage } from './GitHubPrInboxPage'
import { GitHubPrRightPanel } from './GitHubPrRightPanel'
import { GitHubPage } from './pageApi'

export default function GitHubApp() {
  return (
    <GitHubPage
      pending={<Skeleton role="status" className="m-4 h-16 rounded-lg" />}
      failed={(retry) => (
        <Center className="h-full">
          <Button variant="outline" onClick={() => void retry()}>
            <RefreshCw className="size-4" />
            GitHub
          </Button>
        </Center>
      )}>
      {({ route, data }, refresh, loading) => (
        <>
          {route === 'inbox' && <GitHubPrInboxPage />}
          {route === 'issues' && <GitHubIssuesPage />}
          {route === 'create' && 'ready' in data && (
            <CreatePullRequest model={data} onRefresh={refresh} loading={loading} />
          )}
          {route === 'detail' && 'pullRequest' in data && (
            <GitHubPrRightPanel model={data} loadData={refresh} loading={loading} />
          )}
          <ToastViewport />
        </>
      )}
    </GitHubPage>
  )
}
