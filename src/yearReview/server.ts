import { withoutUncounted, type ABSListeningStats, type ABSMeResponse } from '@hearthshelf/core'
import { getUncounted } from '@/api/absCompletions'
import { absGet } from '@/api/absClient'
import { itemCoverUrl, type AbsTarget } from '@/api/absLibrary'
import { getStatsHistory } from '@/api/absStats'
import { getRatings } from '@/api/absRatings'
import { getProfile } from '@/api/absSocial'
import { useActiveServer } from '@/hooks/useActiveServer'
import { buildYears } from './model'

export function useReviewTarget() {
  return useActiveServer().target
}
export async function loadYears(t: AbsTarget) {
  const [me, stats, history, ratings, uncounted] = await Promise.all([
    absGet<ABSMeResponse>(t, '/api/me'),
    absGet<ABSListeningStats>(t, '/api/me/listening-stats'),
    getStatsHistory(t, 'all'),
    getRatings(t).catch(() => ({})),
    getUncounted(t),
  ])
  const profile = await getProfile(t, me.id)
  const days = {
    ...Object.fromEntries(history.days.map((d) => [d.date, d.secondsListened])),
    ...stats.days,
  }
  return buildYears(
    { ...stats, days },
    withoutUncounted(me.mediaProgress, uncounted),
    ratings,
    profile.status === 'ok' ? profile.profile : undefined,
  )
}
export function cover(t: AbsTarget, id: string) {
  const url = itemCoverUrl(t, id, 400)
  if (!url) throw Error('Missing cover')
  return fetch(url)
}
