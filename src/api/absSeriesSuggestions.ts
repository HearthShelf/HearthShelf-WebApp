// Series-follow suggestions on the connected server's HearthShelf backend
// (/hs/series-suggestions). Reads degrade to an empty list so an older server,
// or one without the ABS database mounted, simply shows no Recommendations.
// Following a suggestion is a normal follow (absSubscriptions.ts).

import { getAbsToken } from '@/lib/absTokens'
import type { AbsTarget } from './absLibrary'
import type { HSSeriesSuggestion, HSSeriesSuggestionsResponse } from '@hearthshelf/core'

export const seriesSuggestionKeys = {
  list: (serverId: string) => ['series-suggestions', serverId] as const,
}

function origin(t: AbsTarget): string {
  return t.serverUrl.replace(/\/$/, '')
}

export async function getSeriesSuggestions(t: AbsTarget): Promise<HSSeriesSuggestion[]> {
  const token = getAbsToken(t.serverId)
  if (!token) return []
  try {
    const res = await fetch(`${origin(t)}/hs/series-suggestions`, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
    })
    if (!res.ok) return []
    const data = (await res.json()) as HSSeriesSuggestionsResponse
    return data.suggestions ?? []
  } catch {
    return []
  }
}

/** "No thanks": never suggest this series again, here or in the tray. */
export async function dismissSeriesSuggestion(t: AbsTarget, absSeriesId: string): Promise<void> {
  const token = getAbsToken(t.serverId)
  if (!token) throw new Error('Not signed in to this server')
  const res = await fetch(`${origin(t)}/hs/series-suggestions/dismiss`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ absSeriesId }),
  })
  if (!res.ok) throw new Error(`Could not dismiss (${res.status})`)
}
