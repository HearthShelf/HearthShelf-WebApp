/**
 * The caller's finished books, against the connected server's HearthShelf
 * backend (/hs/completions on the server's own origin, not ABS's /api/*).
 *
 * The same books the Stats numbers count, plus HearthShelf's own re-read
 * counter. ABS keeps a single finishedAt per (user, book) that a re-finish
 * overwrites, so it cannot say how many times.
 */
import { getAbsToken } from '@/lib/absTokens'
import type { AbsTarget } from './absLibrary'
import {
  completionsQuery,
  finishFixBody,
  type CompletionsQuery,
  type FinishFixId,
  type HSCompletion,
  type HSCompletionsResponse,
} from '@hearthshelf/core'

const PAGE_SIZE = 50

async function request(t: AbsTarget, query: string, init?: RequestInit): Promise<Response> {
  const token = getAbsToken(t.serverId)
  if (!token) throw new Error('no token')
  const origin = t.serverUrl.replace(/\/$/, '')
  const res = await fetch(`${origin}/hs/completions${query}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
    },
  })
  if (!res.ok) throw new Error(`Completions ${res.status}`)
  return res
}

export async function getCompletions(
  t: AbsTarget,
  query: CompletionsQuery = {},
): Promise<HSCompletionsResponse> {
  const res = await request(t, completionsQuery({ limit: PAGE_SIZE, ...query }))
  return res.json() as Promise<HSCompletionsResponse>
}

/** Finishes left out of the numbers, for totals worked out in the browser.
 *  Empty when the server cannot say. */
export async function getUncounted(t: AbsTarget): Promise<HSCompletion[]> {
  try {
    const res = await getCompletions(t, { view: 'uncounted', limit: 100 })
    return res.counts ? res.rows : []
  } catch {
    return []
  }
}

export async function fixCompletion(
  t: AbsTarget,
  row: HSCompletion,
  fix: FinishFixId,
  finishedAt?: number,
): Promise<void> {
  await request(t, '', {
    method: 'PATCH',
    body: JSON.stringify(finishFixBody(row, fix, finishedAt)),
  })
}
