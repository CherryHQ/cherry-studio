import { type CSSProperties, useEffect, useState } from 'react'

import { Progress } from '@cherrystudio/ui'

import { DigitalPercentage } from './DigitalPercentage'

const PACING_BYTES_PER_SECOND = 8 * 1024 * 1024
const MAX_ESTIMATED_FILL = 0.9

interface DatabaseUpgradeAppProps {
  message: string
  usedDatabaseBytes: number
  complete: boolean
}

export default function DatabaseUpgradeApp({ message, usedDatabaseBytes, complete }: DatabaseUpgradeAppProps) {
  const [estimate, setEstimate] = useState(0)
  const percent = complete ? 100 : estimate

  useEffect(() => {
    if (complete) return
    const startedAt = performance.now()
    // Size only sets the animation pace. SQLite work varies even for equally sized databases.
    const halfFillTimeMs = 1000 * (1 + usedDatabaseBytes / PACING_BYTES_PER_SECOND)
    const timer = window.setInterval(() => {
      const elapsed = performance.now() - startedAt
      setEstimate(Math.floor((100 * MAX_ESTIMATED_FILL * elapsed) / (elapsed + halfFillTimeMs)))
    }, 200)
    return () => window.clearInterval(timer)
  }, [usedDatabaseBytes, complete])

  return (
    <main className="upgrade-panel">
      <div
        className="upgrade-scene"
        role="progressbar"
        aria-labelledby="database-upgrade-message"
        aria-valuenow={percent}
        style={{ '--charge-x': `${percent}vw` } as CSSProperties}>
        <DigitalPercentage value={percent} />
        <div className="upgrade-cherries" aria-hidden="true" />
        <Progress aria-hidden="true" max={100} value={percent} className="upgrade-charge" />
      </div>
      <div className="grid place-items-center px-6">
        <span id="database-upgrade-message" role="status">
          {message}
        </span>
      </div>
    </main>
  )
}
