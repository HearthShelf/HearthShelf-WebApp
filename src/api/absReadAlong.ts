/**
 * Read with audio sentence timings (GET /hs/readalong/:itemId on the HearthShelf
 * backend). Null when the book has none, or the server predates the feature, so
 * the reader simply behaves as a plain reader.
 */
import { getAbsToken } from '@/lib/absTokens'
import { parseReadAlongTimings } from '@hearthshelf/core'
import type { HSReadAlongBooks, HSReadAlongResponse, ReadAlongTimings } from '@hearthshelf/core'
import type { AbsTarget } from './absLibrary'

export const readAlongKey = (serverId: string, itemId: string) =>
  ['read-along', serverId, itemId] as const

export async function getReadAlong(t: AbsTarget, itemId: string): Promise<ReadAlongTimings | null> {
  const token = getAbsToken(t.serverId)
  const res = await fetch(
    `${t.serverUrl.replace(/\/$/, '')}/hs/readalong/${encodeURIComponent(itemId)}`,
    { headers: token ? { Authorization: `Bearer ${token}` } : {} },
  )
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`read-along ${res.status}`)
  const body = (await res.json().catch(() => null)) as HSReadAlongResponse | null
  return body?.available ? parseReadAlongTimings(body.timings) : null
}

export const readAlongBooksKey = (serverId: string) => ['read-along-books', serverId] as const

/** Ids of the books that can follow their audio. None on a server without this. */
export async function getReadAlongBooks(t: AbsTarget): Promise<string[]> {
  const token = getAbsToken(t.serverId)
  const res = await fetch(`${t.serverUrl.replace(/\/$/, '')}/hs/readalong`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  })
  if (!res.ok) return []
  return ((await res.json().catch(() => null)) as HSReadAlongBooks | null)?.items ?? []
}
